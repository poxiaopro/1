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
 const inline=512*1024,block=1024*1024
 const binary=/\.(?:png|jpe?g|gif|webp|avif|ico|pdf|zip|gz|tar|woff2?|ttf|mp[34]|mov|wav|wasm|bin|sqlite|db)$/i
 function filePath(name){
  if(!name||/[\\\x00-\x1f]/.test(name)||name.split('/').some(p=>!p||p.startsWith('.')||p==='node_modules'||p==='__proto__'))throw Error('请选择项目内的普通文件路径。')
  return name
 }
 async function readText(projectId,path,size){
  const decoder=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true})
  const parts=[]
  for(let offset=0;offset<size;offset+=block){
   const end=Math.min(offset+block,size)
   const {dataB64}=await engine('fs.read',{projectId,path,...(size>inline?{range:'bytes='+offset+'-'+(end-1)}:{})})
   const bytes=decode(dataB64)
   if(bytes.length!==end-offset)throw Error('文件大小已改变，请重新加载。')
   if(bytes.includes(0))return {size,binary:true}
   try{parts.push(decoder.decode(bytes,{stream:end<size}))}catch{return {size,binary:true}}
  }
  return parts.join('')
 }
 async function materialize(project,path){
  const prior=project.files[path]
  if(!prior?.lazy)return
  const value=await readText(project.id,path,prior.size)
  if(project.files[path]!==prior)return
  project.files[path]=value
  const cache=known.get(project.id)
  if(cache?.[path]===prior)cache[path]=value
 }
 async function readFiles(projectId){
  const files=Object.create(null),folders=['']
  let total=0
  while(folders.length){
   const listing=await engine('fs.list',{projectId,path:folders.pop()})
   for(const {type,path,size} of listing.files){
    try{filePath(path)}catch{continue}
    if(type==='directory'){folders.push(path);continue}
    if(binary.test(path)||size>64*block)files[path]={size,binary:true}
    else if(size>inline||total+size>1800000)files[path]={size,lazy:true}
    else{files[path]=await readText(projectId,path,size);total+=size}
   }
  }
  known.set(projectId,Object.assign(Object.create(null),files))
  return files
 }
 function encode(bytes){
  let raw=''
  for(let i=0;i<bytes.length;i+=8192)raw+=String.fromCharCode(...bytes.subarray(i,i+8192))
  return btoa(raw)
 }
 async function fsWriteChunked(projectId,path,content,signal){
  signal?.throwIfAborted()
  const first={projectId,path:filePath(path),createParents:true}
  if(typeof content==='string'&&content.length<=inline/3)return engine('fs.write',{...first,content})
  const data=new Blob([content])
  if(data.size>64*block)throw Error('文件超过 64 MiB。')
  if(data.size<=inline&&typeof content==='string')return engine('fs.write',{...first,content})
  let uploadId,offset=0
  try{
   do{
    signal?.throwIfAborted()
    const end=Math.min(data.size,offset+(data.size<=block?inline:block))
    const final=end===data.size
    const bytes=new Uint8Array(await data.slice(offset,end).arrayBuffer())
    signal?.throwIfAborted()
    const reply=await engine('fs.write',{...(uploadId?{uploadId,offset}:first),dataB64:encode(bytes),final})
    if(final)return reply
    uploadId??=reply.uploadId
    if(!uploadId||uploadId!==reply.uploadId||reply.offset!==end)throw Error('分块上传偏移异常。')
    offset=end
   }while(offset<data.size)
  }catch(error){
   if(uploadId)await engine('fs.write',{uploadId,abort:true}).catch(()=>{})
   throw error
  }
 }
 async function load(){
  const index=await studio('loadWorkspace')
  if(!index.projects.length)return ''
  const active=index.activeProjectId||index.projects[0].id
  const current=index.projects.find(p=>p.id===active)
  for(const p of index.projects){
   known.set(p.id,null)
   p.mode??='core'
   p.servers=p.preferences?.servers||{}
  }
  current.files=await readFiles(active)
  return {...index,...current.preferences,active}
 }
 async function save(db){
  for(const project of db.projects){
   const {files,id,active,preferences,servers,...meta}=project
   const selected=db.active===id
   if(!known.has(id)){
    await studio('workspaces.create',{meta:{id,name:meta.name}})
    known.set(id,Object.create(null))
   }
   // Only a load exposes disk paths to the editor. A retry must never
   // acquire deletion rights over files created by a terminal in between.
   const before=known.get(id)??Object.create(null)
   const next=files&&Object.assign(Object.create(null),files)
   if(next){
    const removed=Object.keys(before).filter(path=>!Object.hasOwn(next,path))
    for(const [path,content] of Object.entries(next)){
     if(typeof content!=='string'||before[path]===content)continue
     await fsWriteChunked(id,path,content)
     // A partial save must retry this path even if the edit is reverted.
     before[path]=undefined
    }
    for(const path of removed){
     await engine('fs.delete',{projectId:id,path})
     delete before[path]
    }
   }
   if(selected||files)await studio('storeWorkspace',{projectId:id,meta:{...meta,active:selected,
    ...(selected?{preferences:{options:db.options,skills:db.skills,servers:servers||{}}}:{})}})
   if(next)known.set(id,next)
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
   if(event.type==='listening'&&Number.isInteger(event.port)){term.port=event.port;term.lines.push(['127.0.0.1:'+event.port,'dim']);draw()}
  })
  try{
   const result=await terminal('run',{sid,command,requestId})
   term.cwd=result.cwd
   if(result.exitCode!==0)term.lines.push(['退出码 '+result.exitCode,'warn'])
  }finally{
   delete term.port;commands.delete(requestId)
   signal.removeEventListener('abort',abort)
   project.files=await readFiles(projectId)
  }
 }
 const connections=new Map(),sessionServers=new Map()
 const structuredCloneServers=servers=>JSON.parse(JSON.stringify(servers||{}))
 const skills=projectId=>engine('agent.skills',{projectId})
 const subagents=sid=>engine('agent.subagents',{sid})
 async function mcp(params){
  const result=await engine('agent.mcp',params)
  if(params.action){
   if(!connections.has(params.sid))connections.set(params.sid,new Map())
   connections.get(params.sid).set(params.name,{action:params.action,config:JSON.stringify(sessionServers.get(params.sid)?.[params.name])})
  }
  return result
 }
 const gitRun=(projectId,args,stdin='',credentials)=>engine('git.run',{projectId,args,stdin,...(credentials?{credentials}:{})})
 const snapshot=projectId=>engine('snapshots.create',{projectId})
 const history=(projectId,snapshotId,restore=false)=>engine(restore?'snapshots.restore':'snapshots.diff',{projectId,snapshotId})
 const saveCopy=options=>studio('saveCopy',options)
 const miniapps={
  list:()=>engine('miniapps.list'),get:id=>engine('miniapps.get',{id}),
  create:options=>engine('miniapps.create',options),publish:options=>engine('miniapps.publish',options),
  delete:id=>engine('miniapps.delete',{id})
 }
 async function publish(project,label,id=project.miniappId,entry='index.html'){
  const projectId=project.id
  const {snapshotId}=await snapshot(projectId)
  const options={projectId,name:label,entry,snapshotId}
  const result=await (id?miniapps.publish({...options,id}):miniapps.create(options))
  return {...result,snapshotId}
 }
 async function agent({project,profileId,confirmedHTTP='',prompt,signal,approve,onText,onEvent,onSession,onTurnEnd}){
  const projectId=project.id,thread=project.threadId
  const sessions=project.coreSessions??={}
  const previous=Object.hasOwn(sessions,thread)?sessions[thread]:null
  const requestId=crypto.randomUUID(),mode=project.mode==='plan'?'plan':'guarded'
  signal.throwIfAborted()
  const {sid}=await engine(previous?'agent.resume':'agent.create',{
   projectId,mode,servers:project.servers||{},profileId,confirmedHTTP,...(previous?{sid:previous}:{})
  })
  sessions[thread]=sid
  sessionServers.set(sid,structuredCloneServers(project.servers))
  signal.throwIfAborted()
  // A resume creates a fresh upstream MCP client. Reapply explicit choices
  // only to the same session and unchanged endpoint.
  for(const [name,entry] of connections.get(sid)||[]){
   if(!project.servers?.[name]||entry.config!==JSON.stringify(project.servers[name]))continue
   await engine('agent.mcp',{sid,name,action:entry.action})
   signal.throwIfAborted()
  }
  onSession?.(sid)
  const mutations=new Set()
  let response,stop,permissions=Promise.resolve()
  const stopped=new Promise((_,reject)=>{stop=reject})
  const cancel=()=>{
   engine('agent.cancel',{sid}).catch(()=>{})
   stop(signal.reason)
  }
  signal.addEventListener('abort',cancel,{once:true})
  turns.set(requestId,packet=>{
   if(packet.sid!==sid||signal.aborted)return
   const {type,payload}=packet.event
   onEvent?.(packet.event,sid)
   if(type==='tool.updated'&&payload.toolCallId){
    if(['Write','Edit','Bash'].includes(payload.toolName))mutations.add(payload.toolCallId)
    if(payload.result?.success&&mutations.delete(payload.toolCallId)){
     return readFiles(projectId).then(files=>{if(!signal.aborted)project.files=files}).catch(()=>{})
    }
   }
   if(type==='permission.request'){
    // Serialise parallel tool requests. WebKit awaits each receive callback.
    permissions=permissions.then(async()=>{
     if(signal.aborted)return
     const allowed=mode!=='plan'&&await approve(payload,signal)==='allow'
     if(!signal.aborted&&turns.has(requestId))await engine('agent.permission',{sid,requestId:payload.requestId,decision:allowed?'allow':'deny'})
    }).catch(error=>{stop(error);engine('agent.cancel',{sid}).catch(()=>{})})
    return permissions
   }
   if(type==='model.streaming'&&payload.kind==='text_delta')onText?.(payload.delta)
   if(type==='turn.completed')response=payload.response
  })
  try{
   await Promise.race([engine('agent.turn',{sid,prompt,requestId}).then(()=>permissions),stopped])
   signal.throwIfAborted()
   if(typeof response!=='string')throw Error('ZCode 回合未完成。')
   return response
  }finally{
   turns.delete(requestId)
   signal.removeEventListener('abort',cancel)
   onTurnEnd?.()
   try{project.files=await readFiles(projectId)}catch{}
  }
 }
 window.PocketLabTransport={receive}
 window.PocketLabNative={load,save,agent,publish,model,preview,close,readFiles,run,materialize,filePath,
  skills,subagents,mcp,gitRun,snapshot,history,saveCopy,miniapps,fsWriteChunked}
}
