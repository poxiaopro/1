import {validPath} from './paths.js'

// Only loaded by the iOS bundle. Keep the desktop and legacy hosts independent.
const handlers=window.webkit?.messageHandlers
if(handlers?.engine&&handlers?.studio&&handlers?.terminal){
 const send=name=>(op,body={})=>handlers[name].postMessage({...body,op})
 const studio=send('studio'),engine=send('engine'),terminal=send('terminal')
 const requests=new Map(),commands=new Map(),known=new Map(),turns=new Map()
 const decode=raw=>Uint8Array.from(atob(raw),c=>c.charCodeAt(0))
 function receive(event){
  if(event.channel){
   if(event.channel==='agent'&&turns.has(event.requestId))return turns.get(event.requestId)(event)
   if(event.channel==='terminal')commands.get(event.requestId)?.(event.event)
   window.dispatchEvent(new CustomEvent('pocketlab:'+event.channel,{detail:event}))
   return
  }
  const call=requests.get(event.requestId)
  if(!call||event.version!==1||call.taskId!==event.taskId||event.attempt!==call.attempt)return
  if(event.seq!==call.seq++)return call.fail(Error('模型分片顺序异常'))
  try{
   if(event.type==='chunk')call.push(decode(event.dataB64))
   else if(event.type==='end')call.done('@pocket:streaming')
   else call.fail(Error(event.message||'模型连接中断'))
  }catch(error){call.fail(error)}
 }
 function model(taskId,profileId,confirmedHTTP,signal){
  return (raw,push)=>new Promise((resolve,reject)=>{
   const requestId=crypto.randomUUID()
   const cleanup=()=>{requests.delete(requestId);signal.removeEventListener('abort',abort)}
   const abort=()=>{
    studio('cancel',{taskId,requestId,attempt:call.attempt}).catch(()=>{})
    cleanup();reject(signal.reason)
   }
   const call={taskId,attempt:0,seq:0,push,done:v=>{cleanup();resolve(v)},fail:e=>{cleanup();reject(e)}}
   requests.set(requestId,call)
   signal.addEventListener('abort',abort,{once:true})
   async function run(){
    for(let attempt=0;attempt<=1;attempt++){
     signal.throwIfAborted()
     const stream=attempt===0
     call.attempt=attempt
     const result=await studio('ask',{taskId,requestId,attempt,profileId,confirmedHTTP,stream,
       body:stream?raw:JSON.stringify({...JSON.parse(raw),stream:false})})
     if(result==='@pocket:streaming')return
     if(stream&&!call.seq&&result==='@pocket:stream_unsupported')continue
     return call.done(result)
    }
   }
   run().catch(call.fail)
  })
 }
 async function readFiles(projectId){
  const files=Object.create(null),folders=['']
  let total=0
  while(folders.length){
   const listing=await engine('fs.list',{projectId,path:folders.pop()})
   for(const {type,path,size} of listing.files){
    if(path.split('/').some(p=>p.startsWith('.')||p==='node_modules'))continue
    if(type==='directory'){if(path.length<128)folders.push(path);continue}
    try{validPath(path)}catch{continue}
    if(size>720000||total+size>1800000||Object.keys(files).length>=48)continue
    const {dataB64}=await engine('fs.read',{projectId,path})
    try{files[path]=new TextDecoder('utf-8',{fatal:true}).decode(decode(dataB64));total+=size}catch{}
   }
  }
  if(!Object.hasOwn(files,'index.html'))throw Error('项目缺少可编辑的 index.html，原文件已保留。')
  known.set(projectId,{...files})
  return files
 }
 async function load(){
  const index=await studio('loadWorkspace')
  if(!index.projects.length)return ''
  const active=index.activeProjectId||index.projects[0].id
  const current=index.projects.find(p=>p.id===active)
  for(const p of index.projects)known.set(p.id,null)
  current.files=await readFiles(active)
  return {...index,...current.preferences,active}
 }
 async function save(db){
  for(const project of db.projects){
   const {files,id,active,preferences,...meta}=project
   const selected=db.active===id
   if(!known.has(id)){
    await studio('workspaces.create',{meta:{id,name:meta.name}})
    known.set(id,{})
   }
   const before=known.get(id)
   if(files&&before){
    for(const [path,content] of Object.entries(files)){
     if(before[path]===content)continue
     await engine('fs.write',{projectId:id,path,content,createParents:true})
     before[path]=content
    }
    for(const path of Object.keys(before)){
     if(Object.hasOwn(files,path))continue
     await engine('fs.delete',{projectId:id,path})
     delete before[path]
    }
   }
   if(selected||files)await studio('storeWorkspace',{projectId:id,meta:{...meta,active:selected,
    ...(selected?{preferences:{options:db.options,skills:db.skills}}:{})}})
  }
  for(const id of known.keys())if(!db.projects.some(p=>p.id===id)){
   await studio('workspaces.delete',{projectId:id})
   known.delete(id)
  }
 }
 let previewVersion=0,stopObserving
 function close(){
  previewVersion++
  stopObserving?.()
  stopObserving=null
  studio('previewClose').catch(()=>{})
 }
 async function preview(projectId,root,flush,options={}){
  close()
  const version=previewVersion
  await flush()
  if(version!==previewVersion)return
  const layout=()=>{
   const {x,y,width,height}=root.getBoundingClientRect()
   return {rect:{x,y,width,height},hidden:document.hidden||!!document.querySelector('dialog[open]')||!width||!height}
  }
  const update=()=>studio('previewLayout',layout()).catch(()=>{})
  const size=new ResizeObserver(update),dialogs=new MutationObserver(update)
  size.observe(root)
  dialogs.observe(document.body,{subtree:true,attributes:true,attributeFilter:['open','hidden']})
  document.addEventListener('visibilitychange',update)
  document.addEventListener('scroll',update,true)
  stopObserving=()=>{
   size.disconnect();dialogs.disconnect()
   document.removeEventListener('visibilitychange',update)
   document.removeEventListener('scroll',update,true)
  }
  return studio('previewOpen',{...options,projectId,mode:'dev',...layout()})
 }
 async function run(command,project,term,signal,draw){
  const projectId=project.id,requestId=crypto.randomUUID()
  const {sessions}=await terminal('list')
  const session=sessions.find(s=>s.projectId===projectId&&!s.busy)||await terminal('create',{projectId})
  const sid=session.sid
  const abort=()=>terminal('cancel',{sid}).catch(()=>{})
  signal.throwIfAborted()
  signal.addEventListener('abort',abort,{once:true})
  commands.set(requestId,event=>{
   if(event.type==='stdout'||event.type==='stderr'){
    term.lines.push([event.text.trimEnd(),event.type==='stderr'?'warn':''])
    term.lines=term.lines.slice(-80);draw()
   }
   if(event.type==='listening'){term.lines.push(['127.0.0.1:'+event.port,'dim']);draw()}
  })
  try{
   const result=await terminal('run',{sid,command,requestId})
   term.cwd=result.cwd
   if(result.exitCode!==0)term.lines.push(['退出码 '+result.exitCode,'warn'])
  }finally{
   commands.delete(requestId)
   signal.removeEventListener('abort',abort)
   project.files=await readFiles(projectId)
  }
 }
 async function publish(project,label){
  const projectId=project.id
  const {snapshotId}=await engine('snapshots.create',{projectId})
  const options={projectId,name:label,entry:'index.html',snapshotId}
  const id=project.miniappId
  return id?engine('miniapps.publish',{...options,id}):engine('miniapps.create',options)
 }
 async function agent({project,profileId,confirmedHTTP,prompt,signal,approve,onText}){
  const projectId=project.id,thread=project.threadId
  const sessions=project.coreSessions??={}
  const previous=Object.hasOwn(sessions,thread)?sessions[thread]:null
  const requestId=crypto.randomUUID()
  const {sid}=await engine(previous?'agent.resume':'agent.create',{
   projectId,mode:'guarded',profileId,confirmedHTTP,...(previous?{sid:previous}:{})
  })
  sessions[thread]=sid
  let response
  const cancel=()=>engine('agent.cancel',{sid}).catch(()=>{})
  signal.throwIfAborted()
  signal.addEventListener('abort',cancel,{once:true})
  turns.set(requestId,async packet=>{
   if(packet.sid!==sid||signal.aborted)return
   const {type,payload}=packet.event
   if(type==='permission.request'){
    const decision=await approve(payload,signal)
    if(!signal.aborted)await engine('agent.permission',{sid,requestId:payload.requestId,decision})
   }
   if(type==='model.streaming'&&payload.kind==='text_delta')onText(payload.delta)
   if(type==='turn.completed')response=payload.response
  })
  try{
   await engine('agent.turn',{sid,prompt,requestId})
   signal.throwIfAborted()
   if(typeof response!=='string')throw Error('ZCode 回合未完成。')
   return response
  }finally{
   turns.delete(requestId)
   signal.removeEventListener('abort',cancel)
   project.files=await readFiles(projectId)
  }
 }
 window.PocketLabTransport={receive}
 window.PocketLabNative={load,save,agent,publish,model,preview,close,readFiles,run}
}
