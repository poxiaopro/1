const MB=1_000_000

// Validate the entire batch at EOF, before the agent queues even its first tool.
function checkedChoice(choice){
 const calls=choice.message.tool_calls??[],ids=new Set()
 if(!Array.isArray(calls))throw Error('工具调用不完整。')
 if(calls.length>12)throw Error('单轮操作过多，请拆分任务。')
 const inputs=calls.map(call=>{
  const fn=call?.function
  if(typeof call?.id!=='string'||!call.id.trim()||ids.has(call.id)||
     typeof fn?.name!=='string'||!fn.name.trim())throw Error('工具调用不完整。')
  ids.add(call.id)
  if(typeof fn.arguments!=='string')throw Error('工具参数不完整。')
  let input
  try{input=JSON.parse(fn.arguments)}catch{throw Error('工具参数不完整。')}
  if(!input||typeof input!=='object'||Array.isArray(input))throw Error('工具参数必须是 JSON 对象。')
  return input
 })
 return {...choice,inputs}
}

// A transport resolves once, at EOF. It may deliver parsed deltas or raw SSE chunks
// before resolving, or return a complete Chat Completions response (legacy bridge).
export async function requestModel(ask,body,signal,onDelta=()=>{}){
 signal.throwIfAborted()
 let active=true,abort,buffer='',ended=false,finish,seen=false,framed=false
 let rawBytes=0,eventBytes=0,responseBytes=0
 const decoder=new TextDecoder(),encoder=new TextEncoder(),calls=new Map()
 const bytes=text=>encoder.encode(text).length
 const message={role:'assistant',content:'',reasoning_content:''}
 function append(previous,part,metadata=false){
  if(part==null||metadata&&part===previous)return previous
  if(typeof part!=='string')throw Error('工具调用不完整。')
  responseBytes+=bytes(part)
  if(responseBytes>2*MB)throw Error('拼装响应超过 2 MB。')
  return previous+part
 }
 function consume(packet){
  if(ended)return
  if(packet==='[DONE]'){ended=true;return}
  if(packet?.error)throw Error(packet.error.message||'模型响应失败。')
  const choice=packet?.choices?.[0]??packet
  if(choice.finish_reason)finish=choice.finish_reason
  const delta=choice.delta??choice
  const reasoning=delta.reasoning_content??delta.reasoning
  if(typeof reasoning==='string'||typeof delta.content==='string'||delta.tool_calls)seen=true
  if(typeof reasoning==='string'&&reasoning){
   message.reasoning_content=append(message.reasoning_content,reasoning)
   onDelta({reasoning_content:reasoning})
  }
  if(typeof delta.content==='string'&&delta.content){
   message.content=append(message.content,delta.content)
   onDelta({content:delta.content})
  }
  if(delta.tool_calls!=null&&!Array.isArray(delta.tool_calls))throw Error('工具调用不完整。')
  for(const [i,part] of (delta.tool_calls??[]).entries()){
   if(!part)throw Error('工具调用不完整。')
   const index=part.index??i
   if(!Number.isInteger(index)||index<0||index>=12)throw Error('无效的工具序号。')
   const call=calls.get(index)??{id:'',type:'function',function:{name:'',arguments:''}}
   call.id=append(call.id,part.id,true)
   call.function.name=append(call.function.name,part.function?.name,true)
   call.function.arguments=append(call.function.arguments,part.function?.arguments)
   calls.set(index,call)
  }
 }
 function drain(chunk){
  const boundary=/\r?\n\r?\n/g
  boundary.lastIndex=Math.max(0,buffer.length-3)
  buffer+=chunk
  eventBytes+=bytes(chunk)
  let match,start=0
  while((match=boundary.exec(buffer))){
   const event=buffer.slice(start,match.index),size=bytes(event)
   if(size>MB)throw Error('SSE 单事件超过 1 MB。')
   eventBytes-=size+match[0].length
   start=boundary.lastIndex
   const data=event.split(/\r?\n/).filter(line=>line.startsWith('data:')).map(line=>line.slice(5).trimStart()).join('\n')
   if(data)consume(data.trim()==='[DONE]'?'[DONE]':JSON.parse(data))
  }
  buffer=buffer.slice(start)
  // A CRLF separator may straddle two chunks even at the exact event limit.
  if(eventBytes>MB){
   const suffix=buffer.slice(-3).match(/\r?\n\r?$|\r$/)?.[0]??''
   if(eventBytes-suffix.length>MB)throw Error('SSE 单事件超过 1 MB。')
  }
 }
 function receive(chunk){
  if(!active||signal.aborted||ended)return
  if(typeof chunk!=='string'&&!ArrayBuffer.isView(chunk))return consume(chunk)
  rawBytes+=typeof chunk==='string'?bytes(chunk):chunk.byteLength
  if(rawBytes>4*MB)throw Error('SSE 原始流超过 4 MB。')
  framed=true
  drain(typeof chunk==='string'?chunk:decoder.decode(chunk,{stream:true}))
 }
 try{
  const response=await new Promise((resolve,reject)=>{
   abort=()=>reject(signal.reason)
   signal.addEventListener('abort',abort,{once:true})
   // A callback may run outside ask's promise, including while it is still pending.
   const push=chunk=>{
    try{receive(chunk)}catch(error){active=false;reject(error)}
   }
   Object.assign(push,{onDelta:push,signal})
   Promise.resolve(ask(body,push)).then(resolve,reject)
  })
  signal.throwIfAborted()
  const status=(framed||seen)&&typeof response==='string'&&/^(?:@pocket:streaming|ok)$/.test(response.trim())
  if(typeof response==='string'&&/^\s*(?:data:|:|event:|id:|retry:)/.test(response))receive(response)
  else if(response&&!status){
   const data=typeof response==='string'?JSON.parse(response):response
   if(data.choices?.[0]?.message){
    const full=data.choices[0].message
    const reasoning=full.reasoning_content??full.reasoning??message.reasoning_content
    if(!seen)consume(full)
    else if(bytes(JSON.stringify(full))>2*MB)throw Error('拼装响应超过 2 MB。')
    return checkedChoice({...data.choices[0],message:{...full,reasoning_content:reasoning}})
   }
   consume(data)
  }
  drain(decoder.decode()+'\n\n')
  // Raw SSE must explicitly finish. A parsed-delta transport signals EOF by resolving.
  if(!seen||(framed&&!ended&&!finish))throw Error('响应不完整。')
  if(calls.size){
   message.tool_calls=[...calls].sort(([a],[b])=>a-b).map(([,call])=>call)
  }
  return checkedChoice({message,finish_reason:finish})
 }finally{
  active=false
  signal.removeEventListener('abort',abort)
 }
}
