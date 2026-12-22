import { Socket } from 'node:net'
import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'

// No listener. The supervisor owns the other end of Swift's anonymous pair.
// A Worker replacement cannot inherit a request or its response.
export function modelPipe(fd) {
  const socket = new Socket({fd, readable:true, writable:true})
  const lines = createInterface({input:socket, crlfDelay:Infinity})
  lines.on('error',()=>socket.destroy())
  socket.on('error',()=>socket.destroy())
  return {
    attach(worker) {
      const active = new Set()
      const send = value => socket.write(JSON.stringify(value)+'\n')
      const failure = id => worker.postMessage({type:'model.reply',id,error:true})
      function receive(line) {
        let message
        try { message=JSON.parse(line) } catch { return }
        if(!active.has(message.id))return
        if(message.end||message.error)active.delete(message.id)
        worker.postMessage({...message,type:'model.reply'})
      }
      function lost(){
        for(const id of active)failure(id)
        active.clear()
      }
      lines.on('line',receive)
      socket.on('close',lost)
      worker.on('message',message=>{
        if(message?.type!=='model.request')return
        const {id,cancel,ticket,body}=message
        if(cancel){
          if(active.delete(id)&&socket.writable)send({id,cancel:true})
          failure(id)
          return
        }
        if(!socket.writable||active.size>=8||typeof body!=='string'||Buffer.byteLength(body)>3<<20)return failure(id)
        active.add(id)
        send({id,ticket,body})
      })
      worker.once('exit',()=>{
        lines.off('line',receive)
        socket.off('close',lost)
        for(const id of active)if(socket.writable)send({id,cancel:true})
        active.clear()
      })
    },
    close(){ lines.close();socket.destroy() },
  }
}

export function installNativeModel(channel, fallback=globalThis.fetch) {
  const pending = new Map()
  let closed=false
  channel.once('close',()=>{
    closed=true
    for(const reply of pending.values())reply({error:true})
  })
  channel.on('message',message=>{
    if(message?.type==='model.reply')pending.get(message.id)?.(message)
  })
  const origin = 'https://model.pocketlab.invalid'
  globalThis.fetch = async (url,options={})=>{
    if(!String(url).startsWith(origin+'/'))return fallback(url,options)
    if(closed)throw Error('Native model unavailable')
    const authorization = new Headers(options.headers).get('authorization')||''
    const ticket = /^Bearer ([\da-f-]{36})$/i.exec(authorization)?.[1]
    if(String(url)!==origin+'/v1/chat/completions'||!ticket||typeof options.body!=='string'||
       Buffer.byteLength(options.body)>3<<20||pending.size>=8)throw Error('Invalid native request')
    const {signal}=options
    signal?.throwIfAborted()
    const id=randomUUID()
    const post=value=>channel.postMessage({type:'model.request',id,...value})
    let timer
    function clear(){
      clearTimeout(timer)
      signal?.removeEventListener('abort',abort)
      pending.delete(id)
    }
    function abort(){
      if(pending.has(id)){
        pending.get(id)({error:true})
        post({cancel:true})
      }
    }
    const body=new ReadableStream({
      start(controller){
        pending.set(id,message=>{
          if(message.error){ clear();controller.error(Error('Native model unavailable'));return }
          if(message.dataB64)controller.enqueue(Buffer.from(message.dataB64,'base64'))
          if(message.end){clear();controller.close()}
        })
        signal?.addEventListener('abort',abort,{once:true})
        timer=setTimeout(abort,15*60*1000)
        timer.unref()
        try { post({ticket,body:options.body}) }
        catch(error){clear();controller.error(error)}
      },
      cancel(){clear();post({cancel:true})},
    })
    return new Response(body,{headers:{'Content-Type':'text/event-stream'}})
  }
}
