import test from 'node:test'
import assert from 'node:assert/strict'
import {EventEmitter,once} from 'node:events'
import {spawn} from 'node:child_process'
import {createInterface} from 'node:readline'
import {randomUUID} from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {ShellPool} from '../runtime/shell-pool.mjs'
import {installNativeModel} from '../runtime/native-model.mjs'
import {PocketLabZCodeHost} from '../zcode/host.mjs'

test('P2B official Core streams through native provider tickets, with no upstream credential in Node', {timeout:18000},async t=>{
  const original = globalThis.fetch
  const baseURL='https://model.pocketlab.invalid/v1'
  const channel=new EventEmitter()
  const ticket=randomUUID()
  const seen=[]
  channel.postMessage=message=>{
    if(message.cancel)return
    seen.push(message.ticket)
    const {id}=message
    const event=delta=>'data: '+JSON.stringify({id:'p2b',object:'chat.completion.chunk',created:1,
      model:'local',choices:[{index:0,delta,finish_reason:delta.content?null:'stop'}]})+'\n\n'
    for(const data of [event({role:'assistant',content:'native reply'}),event({}),'data: [DONE]\n\n']){
      channel.emit('message',{type:'model.reply',id,dataB64:Buffer.from(data).toString('base64')})
    }
    channel.emit('message',{type:'model.reply',id,end:true})
  }
  installNativeModel(channel,async()=>{throw Error('Unexpected external transport')})
  t.after(()=>{globalThis.fetch=original})
  const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'pl-provider-')))
  const dir=path.join(home,'project')
  fs.mkdirSync(dir)
  const pool=new ShellPool()
  const host=await PocketLabZCodeHost.open({home,pool})
  t.after(async()=>{await host.close();await pool.close();fs.rmSync(home,{recursive:true,force:true})})
  const sid=await host.create(dir,{profile:{baseURL,modelId:'local',apiKey:ticket}})
  const result=await host.turn(sid,'hello',event=>assert.ok(!JSON.stringify(event).includes(ticket)))
  assert.equal(result.response,'native reply')
  assert.deepEqual(seen,[ticket])
  await assert.rejects(fetch(baseURL+'/chat/completions',{body:'{}'}),/Invalid native request/)
})

test('P2B native timeout, cancellation and EOF free all eight pending slots',async t=>{
  const original=globalThis.fetch
  const channel=new EventEmitter()
  const sent=[]
  channel.postMessage=message=>sent.push(message)
  t.after(()=>{globalThis.fetch=original})
  installNativeModel(channel)
  const endpoint='https://model.pocketlab.invalid/v1/chat/completions'
  const ticket=randomUUID()
  const ask=signal=>fetch(endpoint,{headers:{authorization:'Bearer '+ticket},body:'{}',signal})
  t.mock.timers.enable({apis:['setTimeout']})
  const streams=await Promise.all(Array.from({length:8},()=>ask()))
  await assert.rejects(ask(),/Invalid native request/)
  const errors=streams.map(stream=>assert.rejects(stream.text(),/unavailable/))
  t.mock.timers.tick(900_000-1)
  assert.equal(sent.length,8)
  t.mock.timers.tick(1)
  await Promise.all(errors)
  assert.deepEqual(sent.filter(m=>m.cancel).map(m=>m.id),sent.slice(0,8).map(m=>m.id))

  const controller=new AbortController()
  const stream=await ask(controller.signal)
  const {id}=sent.at(-1)
  controller.abort()
  assert.deepEqual(sent.at(-1),{type:'model.request',id,cancel:true})
  await assert.rejects(stream.text(),/unavailable/)
  channel.emit('message',{type:'model.reply',id,error:true})
  const next=await ask()
  await next.body.cancel()
  assert.equal(sent.at(-1).cancel,true)
  const reopened=await Promise.all(Array.from({length:8},()=>ask()))
  for(const {id} of sent.slice(-8))channel.emit('message',{type:'model.reply',id,error:true})
  for(const response of reopened)await assert.rejects(response.text(),/unavailable/)
  const outstanding=await ask()
  channel.emit('close')
  await assert.rejects(outstanding.text(),/unavailable/)
  await assert.rejects(ask(),/unavailable/)
  const before=sent.length
  t.mock.timers.tick(900_000)
  assert.equal(sent.length,before)
})

test('P2B supervisor acknowledges cancellation and fails outstanding requests on socket EOF',{timeout:5000},async t=>{
  // fd 3 is an anonymous duplex pair. The IPC channel acts as the Worker.
  const moduleURL=new URL('../runtime/native-model.mjs',import.meta.url)
  const child=spawn(process.execPath,['--input-type=module','-e',`
    import {modelPipe} from '${moduleURL.href}'
    process.postMessage=m=>process.send(m)
    modelPipe(3).attach(process)
  `],{stdio:['ignore','ignore','inherit','pipe','ipc'],env:{}})
  const socket=child.stdio[3]
  const frames=createInterface({input:socket})
  t.after(()=>{frames.close();socket.destroy();child.kill()})
  const ticket=randomUUID()
  async function start(){
    const id=randomUUID()
    const received=once(frames,'line')
    child.send({type:'model.request',ticket,id,body:'{}'})
    assert.deepEqual(JSON.parse((await received)[0]),{id,ticket,body:'{}'})
    return id
  }
  const first=await start()
  const cancel=once(frames,'line')
  const terminal=once(child,'message')
  child.send({type:'model.request',id:first,cancel:true})
  assert.deepEqual(JSON.parse((await cancel)[0]),{id:first,cancel:true})
  assert.deepEqual((await terminal)[0],{type:'model.reply',id:first,error:true})
  const second=await start()
  const lost=once(child,'message')
  socket.end()
  assert.deepEqual((await lost)[0],{type:'model.reply',id:second,error:true})
})
