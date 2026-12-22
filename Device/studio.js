import {execute} from './terminal.js'
import {parser as jsParser} from '@lezer/javascript'
import {repositoryZip,agent,archive,importArchive,bundle,changes,validPath,validate,normalizeWorkspace,serializeWorkspace,createPublishedSnapshot,deletePublishedSnapshot,recordRelease,fingerprint,reviewSelection,applyReview,lineStats} from './project.js'
import {editor} from './editor.js'
import {settings} from './settings.js'
const el=id=>document.getElementById(id)
const ios=window.PocketLabNative
const native=(op,data={})=>window.webkit.messageHandlers.studio.postMessage({op,...data})
const text=e=>String(e?.message||e)
const pretty=t=>new Date(t).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',second:'2-digit'})
const uid=()=>Date.now()+'-'+Math.random().toString(36).slice(2,9)
let db,proj,active='chat',path='index.html',cm,task,toastTimer,pending,dirty=false,draftTimer,lastChange=0
let profile=null,queue=Promise.resolve(),revision=0,requestSequence=0,frame
const starter='<!doctype html>\n<html lang="zh-CN">\n<head>\n  <meta charset="utf-8">\n  <meta name="viewport" content="width=device-width,initial-scale=1">\n  <title>PocketLab</title>\n</head>\n<body>\n  <h1>Hello, PocketLab!</h1>\n</body>\n</html>\n'
function element(tag,value='',cls=''){
 const n=document.createElement(tag);n.textContent=value;n.className=cls;return n
}
function toast(msg,error=false){
 const n=el('toast');n.className=error?'err':'';n.textContent=msg;n.hidden=false
 clearTimeout(toastTimer);toastTimer=setTimeout(()=>n.hidden=true,error?5000:2400)
}
function report(e){
 if(el('panel').open)el('panelError').textContent=text(e)
 else toast(text(e),true)
}
function bind(id,fn){
 el(id).onclick=()=>Promise.resolve().then(fn).catch(report)
}
function button(label,fn,cls='soft'){
 const b=element('button',label,cls)
 b.onclick=async()=>{b.disabled=true;try{await fn()}catch(e){report(e)}finally{b.disabled=false}}
 return b
}
function panel(label){
 const body=el('panelBody')
 body.replaceChildren();el('panelTitle').textContent=label;el('panelError').textContent=''
 if(!el('panel').open)el('panel').showModal()
 return body
}
function dismiss(){el('panel').close()}
bind('closePanel',dismiss)
function askName(label,value,onOK){
 const body=panel(label),field=element('input')
 field.value=value;field.maxLength=96;field.autocapitalize='off';field.autocomplete='off';field.spellcheck=false
 field.setAttribute('aria-label',label)
 const ok=button('确定',async()=>{const s=field.value.trim();if(!s)throw Error('名称不能为空。');await onOK(s)},'primary')
 field.onkeydown=e=>{if(e.key==='Enter'&&!e.isComposing)ok.click()}
 body.append(field,ok);field.focus();field.select()
}
function confirmPanel(label,detail,fn){
 const body=panel(label),nav=element('nav')
 nav.append(button('取消',dismiss),button('确认',fn,'primary'))
 body.append(element('p',detail),nav)
}
function item(title,desc,fn,current=false){
 const b=button('',fn,current?'current':'')
 const span=element('span',title)
 span.append(element('small',desc))
 b.append(span,element('strong',current?'✓':'›'))
 return b
}
function project(name,html=starter){
 return {id:uid(),name,...(ios?{mode:'core',servers:{}}:{}),files:{'index.html':html},chat:[],versions:[],published:[],updated:Date.now()}
}
let readOnlyReason='',storeError='',pendingJump
const alerts=new Map()
function deskAlert(kind,error,retry){
 if(error)alerts.set(kind,{message:text(error),retry})
 else alerts.delete(kind)
 const bar=el('deskAlert')
 bar.hidden=!alerts.size
 bar.replaceChildren()
 for(const {message,retry} of alerts.values()){
  const row=element('div','','row')
  row.append(element('span',message))
  if(retry)row.append(button('重试',retry,'small soft'))
  bar.append(row)
 }
}
function updateStatus(){
 const state=storeError?'error':dirty?'dirty':'saved'
 el('fileStatus').setAttribute?.('data-state',state)
 el('fileStatus').textContent=readOnlyReason?'只读':storeError?'保存失败':dirty?'● 未保存':'已保存 · '+Object.keys(proj.files).length+' 个文件'
 el('saveTop').lastChild.textContent=storeError?'重试保存':dirty?'保存 •':'保存'
 el('title').textContent=active==='desk'||active==='mine'?'PocketLab':proj.name
 el('config').classList.toggle('plain',!!profile?.address.startsWith('http://'))
 el('profile').textContent=profile?(profile.address.startsWith('http:')?'HTTP · ':'')+profile.model:'配置模型'
}
function storeWorkspace(nextDb){
 if(readOnlyReason)return Promise.reject(Error(readOnlyReason))
 if(ios){
  const copy=structuredClone(nextDb)
  const histories=nextDb.projects.map(p=>p.versions.slice())
  queue=queue.catch(()=>{}).then(()=>{
   copy.projects.forEach((p,i)=>{p.versions=histories[i].filter(v=>v.snapshotId||v.files)})
   return ios.save(copy)
  })
  return queue
 }
 let value
 try{value=serializeWorkspace(nextDb)}catch(e){return Promise.reject(e)}
 queue=queue.catch(()=>{}).then(()=>native('storeWorkspace',{value}))
 return queue
}
function saved(){
 storeError=''
 deskAlert('store')
 updateStatus()
}
function saveFailed(e,retry){
 storeError=text(e)
 deskAlert('store','保存失败 · '+storeError,retry)
 updateStatus()
}
function persist(){
 if(readOnlyReason)return Promise.reject(Error(readOnlyReason))
 clearTimeout(draftTimer)
 const current=++revision
 dirty=true;updateStatus()
 return storeWorkspace(db).then(()=>{
  if(current===revision){dirty=false;saved()}
 },e=>{
  if(current===revision)saveFailed(e,persist)
  throw e
 })
}
// A failed candidate must never enter draft autosave. Retry only against its original base.
async function commitProject(patch,title,onCommit){
 if(dirty)throw Error('项目已更改，请重新执行。')
 const base=proj,current=revision
 const next={...proj,...patch,updated:Date.now()}
 if(title)next.versions=withCheckpoint(title)
 const nextDb={...db,projects:db.projects.map(p=>p===proj?next:p)}
 try{await storeWorkspace(nextDb)}catch(e){
  saveFailed(e,async()=>{
   if(base!==proj||revision!==current||dirty)return persist()
   await commitProject(patch,title,onCommit)
   tab(active)
  })
  throw e
 }
 db=nextDb;proj=next
 if(title)lastChange=0
 saved()
 onCommit?.()
}
function changed(){
 if(readOnlyReason)throw Error(readOnlyReason)
 revision++;dirty=true;proj.updated=Date.now();updateStatus()
 clearTimeout(draftTimer);draftTimer=setTimeout(()=>persist().catch(report),900)
}
async function flush(){if(dirty)await persist();else await queue.catch(()=>{})}
function withCheckpoint(title){
 if(ios){
  // Snapshot before the queued fs.write, without copying large files into meta.
  const owner=proj,entry={title,time:Date.now()}
  queue=queue.catch(()=>{}).then(async()=>{
   const {snapshotId}=await ios.snapshot(owner.id)
   entry.snapshotId=snapshotId
  }).catch(report)
  return [entry,...proj.versions].slice(0,10)
 }
 return [{title,time:Date.now(),files:{...proj.files}},...proj.versions].slice(0,10)
}
function checkpoint(title){
 lastChange=0
 proj.versions=withCheckpoint(title)
}
let followFeed=true
function followOutput(){
 const feed=el('feed')
 if(followFeed)feed.scrollTop=feed.scrollHeight
 el('feedJump').hidden=followFeed
}
el('feed').addEventListener('scroll',()=>{
 const feed=el('feed')
 followFeed=feed.scrollHeight-feed.scrollTop-feed.clientHeight<48
 el('feedJump').hidden=followFeed
})
bind('feedJump',()=>{followFeed=true;followOutput()})
function toolTarget(t){
 const n=t.exists?button(t.label,()=>openPath(t.file,t.line),'tool-target'):element('div',t.label,'tool-missing')
 if(t.exists){
  n.setAttribute?.('data-file',t.file)
  n.setAttribute?.('data-line',t.line)
 }
 if(t.severity)n.setAttribute?.('data-severity',t.severity)
 return n
}
const stateNames={queued:'等待',running:'执行中',ok:'完成',error:'失败',rolled_back:'本轮写入已回滚',aborted:'已停止',rejected:'已放弃'}
function toolCard(step){
 const card=element('details','','tool-card')
 card.setAttribute?.('data-tool-id',step.id)
 card.setAttribute?.('data-tool-name',step.tool)
 card.setAttribute?.('data-state',step.state)
 card.open=['running','error','rolled_back'].includes(step.state)
 const head=element('summary')
 head.append(element('b',step.label),element('small',(step.partial?'部分放弃':stateNames[step.state])+(step.ms?' · '+step.ms+' ms':'')))
 if(step.tool==='read_file'&&step.targets.length)head.append(toolTarget({...step.targets[0],label:step.summary}))
 else if(step.summary)head.append(element('span',step.summary))
 card.append(head)
 if(step.error&&step.state!=='rolled_back')card.append(element('p',step.error,'tool-failure'))
 if(step.tool==='read_file'&&!step.error)card.append(element('pre',step.outputPreview))
 else{
  const list=element('div','','tool-results')
  const draw=all=>{
   const limit=step.tool==='list_files'&&!all?12:step.targets.length
   list.replaceChildren(...step.targets.slice(0,limit).map(toolTarget))
   if(step.targets.length>limit)list.append(button('展开全部',()=>draw(true),'small soft show-all'))
  }
  draw(false);card.append(list)
 }
 return card
}
function traceView(feed,id){
 const article=element('article','','agent-trace'),groups=new Map()
 article.setAttribute?.('data-task-id',id)
 article.hidden=true
 feed.append(article)
 function group(round){
  if(groups.has(round))return groups.get(round)
  const section=element('div','','trace-round')
  section.setAttribute?.('data-round',round)
  section.append(element('small','第 '+round+' 轮'))
  const thought=element('details','','reasoning'),head=element('summary'),body=element('div')
  thought.hidden=true;thought.append(head,body)
  section.append(thought)
  const record={section,thought,head,body,cards:new Map()}
  groups.set(round,record)
  article.hidden=false;article.append(section)
  return record
 }
 function reason({round,text,ms,count},streaming=false){
  const {thought,head,body}=group(round)
  thought.hidden=false
  thought.setAttribute?.('data-state',streaming?'streaming':'done')
  head.textContent=streaming?'思考中… · '+count+' 字':'已思考 '+(ms/1000).toFixed(1)+' 秒'
  body.textContent=text
  thought.open=streaming
 }
 function step(s){
  const {section,cards}=group(s.round)
  const old=cards.get(s.id),card=toolCard(s)
  if(old)old.replaceWith?.(card)
  else section.append(card)
  cards.set(s.id,card)
 }
 function finish(message){
  const rounds=new Set([...(message.reasoning||[]),...(message.trace||[])].map(v=>v.round))
  for(const round of [...rounds].sort((a,b)=>a-b)){
   const r=message.reasoning?.find(r=>r.round===round)
   if(r)reason(r)
   for(const s of message.trace||[])if(s.round===round)step(s)
  }
  if(!rounds.size&&!groups.size)article.remove?.()
 }
 return {reason,step,finish}
}
function liveReply(feed,id,signal){
 const view=traceView(feed,id)
 const node=element('div','','msg assistant')
 node.hidden=true;feed.append(node)
 let frameId,round=0,tail='',count=0,answer='',done=false,started
 function paint(){
  frameId=null
  if(signal.aborted||done)return
  if(count)view.reason({round,text:tail,count},true)
  node.hidden=!answer
  node.textContent=answer
  followOutput()
 }
 function schedule(){
  if(frameId==null)frameId=window.requestAnimationFrame?.(paint)
 }
 function event(ev){
  if(done||signal.aborted&&ev.type!=='task_error')return
  switch(ev.type){
   case 'round_start':
    round=ev.round;tail='';answer='';count=0;started=Date.now();break
   case 'reasoning_delta':
    count+=Array.from(ev.delta).length
    tail=(tail+ev.delta).slice(-240).split('\n').slice(-2).join('\n');break
   case 'text_delta':answer+=ev.delta;break
   case 'round_response':
    count=0
    if(ev.reasoning)view.reason(ev.reasoning)
    break
   case 'tool_start':case 'tool_end':view.step(ev.step);break
   case 'tools_queued':case 'round_rollback':for(const step of ev.steps)view.step(step);break
   case 'task_error':
    if(count)view.reason({round,text:tail,ms:Date.now()-started})
    count=0
    view.finish(ev)
    break
  }
  schedule()
  // Yield between synchronous tools so taps, cancellation and paints can run.
  if(ev.type==='tool_start'&&window.setTimeout)return new Promise(resolve=>window.setTimeout(resolve,0))
 }
 function finish(content,message){
  done=true
  if(frameId!=null)window.cancelAnimationFrame?.(frameId)
  if(message)view.finish(message)
  node.hidden=false
  formatted(content,node)
  followOutput()
 }
 signal.addEventListener('abort',()=>{
  if(frameId!=null)window.cancelAnimationFrame?.(frameId)
  node.setAttribute?.('data-state','aborted')
 },{once:true})
 return {event,finish}
}
function chatActions(){
 const row=element('div','','actions')
 row.append(button('查看源码',()=>tab('files'),'small soft'),button('运行预览',()=>tab('preview'),'small primary'))
 el('feed').append(row)
 followOutput()
}
function renderChat(){
 updateAgent()
 const feed=el('feed'),start=el('start')
 feed.replaceChildren(start)
 start.hidden=proj.chat.length>0
 el('welcome').textContent=proj.files['index.html']===starter?'想做点什么？':'继续开发这个项目'
 el('intro').textContent=proj.files['index.html']===starter?'从一句话开始，或导入你已有的代码。':'可以直接改源码，也可以让 AI 帮你修改。'
 for(const m of proj.chat){
  const n=m.role==='assistant'?formatted(m.content):element('div',m.content,'msg user')
  if(m.trace?.length||m.reasoning?.length)traceView(feed,m.taskId).finish(m)
  else if(m.log?.length)n.append(element('div',m.log.join('\n'),'trace'))
  feed.append(n)
 }
 followFeed=true
 if(proj.chat.length&&!task)chatActions()
 else followOutput()
}
async function switchTo(target){
 await flush()
 if(ios&&!target.files)target.files=await ios.readFiles(target.id)
 dismiss();proj=target;db.active=proj.id;path='index.html';lastChange=0
 el('prompt').value='';el('prompt').style.height='';el('working').hidden=true
 deskAlert('preview');deskAlert('export');tab('desk')
 if(!readOnlyReason)await persist()
}
function create(newProj){
 if(db.projects.some(p=>p.name===newProj.name))throw Error('项目名已存在，请换一个。')
 db.projects.push(newProj)
 return switchTo(newProj)
}
function newProject(){
 const name='新项目 '+(db.projects.length+1)
 if(!ios)return askName('新建项目',name,n=>create(project(n)))
 const body=panel('选择启动模板'),list=element('div','','list')
 const add=(label,detail,make)=>list.append(item(label,detail,()=>askName('新建项目',name,n=>create({...project(n),files:make()}))))
 add('空白网页应用','从 index.html 开始',()=>({'index.html':starter}))
 add('React MiniApp 模板','内置 React 19 · 无需联网即可运行',()=>({
  'index.html':starter.replace('<h1>Hello, PocketLab!</h1>','<main id="root"></main>\n  <script src="react.min.js"></script>\n  <script src="app.js"></script>'),
  'react.min.js':REACT_RUNTIME,
  'app.js':`function Counter() {
  const [count, setCount] = React.useState(0)
  return React.createElement('button', {
    style: {padding: 20, borderRadius: 16, fontSize: 20},
    onClick: () => setCount(count + 1)
  }, '已点击 ' + count + ' 次')
}
createRoot(document.getElementById('root')).render(React.createElement(Counter))
`
 }))
 add('Node.js 脚本 / 本地服务模板','在终端运行 node server.js 后点预览',()=>({
  'server.js':`const http = require('node:http')
http.createServer((req, res) => {
  res.writeHead(200, {'Content-Type':'text/html; charset=utf-8'})
  res.end('<meta name="viewport" content="width=device-width"><h1>Hello, PocketLab!</h1>')
}).listen(0, '127.0.0.1')
`,
  'README.md':'在终端执行 node server.js，点击预览。返回终端后点停止可关闭服务。'
 }))
 add('星尘巡游示例','直接运行互动示例',()=>({'index.html':SAMPLE}))
 body.append(list)
}
function projects(){
 const body=panel('本机项目')
 const list=element('div','','list')
 for(const p of [...db.projects].sort((a,b)=>b.updated-a.updated)){
  list.append(item(p.name,(p.files?Object.keys(p.files).length+' 个文件 · ':'')+pretty(p.updated),()=>switchTo(p),p===proj))
 }
 const actions=element('div','','stack')
 actions.append(button('＋ 新建项目',newProject,'primary'),button('导入文件或项目 ZIP',()=>el('upload').click()),button('重命名当前项目',()=>askName('重命名',proj.name,async name=>{
  if(db.projects.some(p=>p!==proj&&p.name===name))throw Error('已存在同名项目。')
  proj.name=name;await persist();dismiss();dashboard()
 })),button('删除当前项目',()=>confirmPanel('删除 '+proj.name+'？','该项目的文件、对话及版本都将被删除。请先保存副本。',async()=>{
  await flush()
  const old=db
  const rest=db.projects.filter(p=>p!==proj)
  if(!rest.length)rest.push(project('我的项目'))
  db={...db,projects:rest,active:rest[0].id}
  try{await persist()}catch(e){db=old;throw e}
  await switchTo(rest[0])
 }),'warn'))
 actions.hidden=!!readOnlyReason
 body.append(list,actions,element('p',ios?'PocketLab 1.0 · 本机工作区':'PocketLab 0.4.0 · 本机项目　•　导出请点右上角保存'))
}
function openCode(){
 cm?.destroy();lastChange=0
 const list=el('fileSelect')
 if(!Object.hasOwn(proj.files,path))path=Object.keys(proj.files).find(k=>!proj.files[k]?.binary)||Object.keys(proj.files)[0]||''
 const current=proj.files[path],project=proj,selected=path
 cm=null
 if(!path){
  list.replaceChildren();el('fileStrip').replaceChildren()
  el('editor').replaceChildren(element('p','项目为空，点击「文件」新建文件。'));return
 }
 list.replaceChildren(...Object.keys(proj.files).map(k=>new Option(k+(proj.files[k]?.binary?' · 只读':''),k,false,k===path)))
 fileStrip()
 if(ios){
  const root=el('editor')
  root.replaceChildren()
  if(current?.binary){root.append(element('p','二进制或超限文件 · 只读 · '+sizeOf(current)));return}
  if(current?.lazy){
   root.append(element('p','正在按需分块读取…'))
   ios.materialize(project,selected).then(()=>{
    if(active==='files'&&proj===project&&path===selected)openCode()
   }).catch(report)
   return
  }
 }
 cm=editor(el('editor'),path,proj.files[path],content=>{
  if(content===proj.files[path])return
  const now=Date.now()
  if(now-lastChange>30000)checkpoint('手动编辑 '+path)
  lastChange=now;proj.files[path]=content;changed()
 },!!readOnlyReason)
}
function tab(name,previewOptions){
 if(!proj||task||commandTask&&!(ios&&getTerm().port&&['preview','shell'].includes(name)))return
 if(ios&&name==='preview'&&!previewOptions?.miniappId&&!previewOptions?.devPort&&!Object.hasOwn(proj.files,'index.html')){
  toast('没有 index.html，可在终端启动 Node.js 服务后预览。');name='shell'
 }
 if(ios&&active==='preview')ios.close()
 if(cm){cm.destroy();cm=null}
 if(frame){frame.remove();frame=null}
 for(const section of document.querySelectorAll('main>section'))section.hidden=section.id!==name
 for(const btn of document.querySelectorAll('[data-tab]'))btn.classList.toggle('on',btn.dataset.tab===({preview:'files',versions:'desk'}[name]||name))
 active=name
 el('app').classList.toggle('is-scrolled',false)
 if(name==='desk')dashboard()
 if(name==='shell')showTerm()
 if(name==='mine')mine()
 if(name==='chat')renderChat()
 if(name==='files')openCode()
 if(name==='preview')preview(previewOptions)
 if(name==='versions')versions()
 updateStatus()
}
function newFile(){
 askName('新建文件','style.css',async name=>{
  const checkPath=ios?.filePath||validPath
  checkPath(name)
  if(Object.hasOwn(proj.files,name))throw Error('文件已存在。')
  const files={...proj.files,[name]:''};if(!ios)validate(files)
  checkpoint('新建 '+name);proj.files=files;path=name;changed()
  dismiss();tab('files');await flush()
 })
}
function fileList(){
 const body=panel('项目文件'),list=element('div','','list')
 list.classList.add('tree')
 const folders=new Map([['',list]])
 for(const k of Object.keys(proj.files).sort()){
  const parts=k.split('/'),name=parts.pop()
  let prefix=''
  for(const folder of parts){
   const key=prefix+folder+'/'
   if(!folders.has(key)){
    const group=element('details'),summary=element('summary',folder+'/')
    group.open=path.startsWith(key)||parts.length===1
    group.append(summary);folders.get(prefix).append(group);folders.set(key,group)
   }
   prefix=key
  }
  folders.get(prefix).append(item(name,sizeOf(proj.files[k]),()=>openPath(k),path===k))
 }
 const actions=element('div','','stack')
 actions.append(button('新建文件',newFile,'primary'),button('导入文件',()=>el('upload').click()))
 if(path&&typeof proj.files[path]==='string'&&(ios||path!=='index.html'))actions.append(button('重命名或移动当前文件',()=>{
  askName('输入新的文件路径',path,async name=>{
   if(name===path)return dismiss()
   const checkPath=ios?.filePath||validPath
   checkPath(name)
   if(Object.hasOwn(proj.files,name))throw Error('目标文件已存在。')
   const files={...proj.files,[name]:proj.files[path]}
   delete files[path];if(!ios)validate(files)
   checkpoint('移动 '+path);proj.files=files;path=name;changed()
   dismiss();openCode();await flush()
  })
  el('panelBody').append(element('p','原路径为 '+path+'。移动后需手动更新引用此文件的代码。'))
 }),button('删除 '+path,()=>confirmPanel('删除文件？','删除后可通过版本记录恢复。',async()=>{
  checkpoint('删除 '+path);delete proj.files[path];path='index.html';changed();dismiss();openCode();await flush()
 }),'warn'))
 actions.hidden=!!readOnlyReason
 body.append(list,actions,element('p',ios?'输入 src/main.ts 可创建多级目录，二进制文件只读。':'新建文件时输入 src/main.js 即可建目录。支持 HTML、CSS、JS、JSON、MD、TXT。入口为 index.html。'))
}
el('upload').onchange=async e=>{
 const incoming=[...e.target.files];e.target.value=''
 if(!incoming.length)return
 try{
  const current=proj
  if(incoming.some(f=>/\.zip$/i.test(f.name))){
   if(incoming.length!==1)throw Error('请单独选择一个 ZIP 项目。')
   const file=incoming[0]
   if(file.size>2500000)throw Error('ZIP 文件过大。')
   const files=importArchive(new Uint8Array(await file.arrayBuffer()),ios?.filePath)
   if(current!==proj||task||commandTask)return
   askName('导入为新项目',file.name.slice(0,-4),name=>create({...project(name),files}))
   return
  }
  const entries={}
  for(const f of incoming){
   if(f.size>(ios?64*1024*1024:720000))throw Error('文件过大：'+f.name)
   const name=incoming.length===1&&/\.html$/i.test(f.name)?'index.html':f.name
   const key=(ios?ios.filePath:validPath)(name)
   if(proj.files[key]?.binary)throw Error('无法覆盖只读文件')
   entries[key]=ios?new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(await f.arrayBuffer()):await f.text()
   if(ios&&entries[key].includes('\0'))throw Error('仅支持导入 UTF-8 文本。')
  }
  if(current!==proj||task||commandTask)return
  if(!ios)validate({...proj.files,...entries})
  const names=Object.keys(entries),overlap=names.filter(k=>k in proj.files)
  confirmPanel('导入 '+names.length+' 个文件',overlap.length?'将替换 '+overlap.join('、')+'，原内容保留在版本记录。':names.join('、'),async()=>{
   checkpoint('导入文件');Object.assign(proj.files,entries);path=names[0];changed()
   dismiss();tab('files');await flush()
  })
 }catch(err){report(err)}
}
async function nativeCheckpoint(title){
 const {snapshotId}=await ios.snapshot(proj.id)
 proj.versions=[{title,time:Date.now(),snapshotId},...proj.versions].slice(0,10)
 await persist()
}
function versions(){
 publishedList()
 const list=el('snapshots');list.replaceChildren()
 for(const v of proj.versions){
  if(!v.files&&!v.snapshotId)continue
  list.append(item(v.title,pretty(v.time)+' · 修改前的版本',async()=>{
   const body=panel('此版本 → 当前版本'),diff=element('div')
   diff.id='diff'
   await flush()
   const edits=v.snapshotId?(await ios.history(proj.id,v.snapshotId)).changes.map(row=>({
    path:row.path,chunks:row.before===undefined?[{value:({added:'新增',modified:'修改',deleted:'删除'})[row.kind]+' · 未展开内容'}]:
     changes({file:row.before},{file:row.after})[0]?.chunks||[{value:'文件状态改变'}]
   })):changes(v.files,proj.files)
   if(!edits.length)diff.append(element('p','文件与当前项目一致。'))
   for(const change of edits){
    diff.append(element('h3',change.path))
    for(const piece of change.chunks.slice(0,200)){
     const sign=piece.added?'+ ':piece.removed?'− ':'  '
     diff.append(element('pre',sign+piece.value.slice(0,2500)+(piece.value.length>2500?'…':''),piece.added?'plus':piece.removed?'minus':''))
    }
   }
   body.append(diff)
   if(edits.length&&!readOnlyReason)body.append(button('恢复此版本',async()=>{
    if(v.snapshotId){
     await nativeCheckpoint('恢复前备份')
     try{await ios.history(proj.id,v.snapshotId,true)}finally{proj.files=await ios.readFiles(proj.id)}
    }else{checkpoint('版本恢复');proj.files={...v.files}}
    path='index.html';changed();dismiss();versions();await flush();toast('已恢复项目文件')
   },'primary'))
  }))
 }
 if(!proj.versions.length)list.append(element('p','还没有历史版本。编辑或生成代码后会自动保留修改前的内容。'))
}
async function publish(){
 askName('发布快照',proj.name,async label=>{
  await flush()
  if(ios){
   if(!Object.hasOwn(proj.files,'index.html'))throw Error('发布网页应用需要 index.html。')
   const app=await ios.publish(proj,label)
   await commitProject({miniappId:app.id,miniappTitle:app.name,miniappPublished:app.publishedAt})
   dismiss();versions();if(active==='desk')dashboard();toast('已发布 '+app.name)
   return
  }
  const {published,release}=createPublishedSnapshot(proj,label,db)
  await commitProject({published,release})
  dismiss();versions();toast('已发布 v'+release.version)
 })
}
function publishedList(){
 const list=el('published')
 list.replaceChildren()
 if(ios&&proj.miniappId){
  list.append(item(proj.miniappTitle,pretty(proj.miniappPublished)+' · 打开独立发布版',
   ()=>tab('preview',{miniappId:proj.miniappId})))
 }
 for(const s of proj.published){
  list.append(item('v'+s.version+' · '+s.label,pretty(s.at)+' · '+Object.keys(s.files).length+' 个文件',()=>{
   const body=panel(s.label)
   body.append(element('p','发布 v'+s.version+' · '+pretty(s.at)),element('pre',Object.keys(s.files).join('\n')))
   if(readOnlyReason)return
   body.append(button('恢复到开发版',()=>confirmPanel('恢复到开发版？','当前文件会保留在开发版历史中。',async()=>{
    await flush()
    await commitProject({files:{...s.files}},'恢复发布版 v'+s.version)
    path='index.html';dismiss();versions()
   }), 'primary'),button('删除快照',()=>confirmPanel('删除发布快照？','开发版文件和发布版本号将保留。',async()=>{
    const {published}=deletePublishedSnapshot(proj,s.id)
    // Deletion must also work when a dirty draft exceeds the workspace limit.
    proj.published=published
    await persist();dismiss();versions()
   }),'warn'))
  }))
 }
 if(!proj.published.length&&!(ios&&proj.miniappId))list.append(element('p','还没有发布快照。最多可保留 5 个。'))
}
function defaultStem(){
 return proj.name.replace(/[\\/:]/g,'-').replace(/^\.+/,'').slice(0,32)+'-'+new Date().toISOString().slice(11,19).replaceAll(':','')
}
async function exportCopy(format,destination,name,repo=false){
 const base=proj
 const files={...base.files}
 let outcome,stem
 try{
  stem=name.trim().replace(/\.(zip|html)$/i,'')
  if(!stem||stem.length>60||/^[.]|[\\/:\x00-\x1f]/.test(stem)){
   stem=''
   throw Error('请输入 1 到 60 个字符的文件名，不含斜线或冒号。')
  }
  if(ios){
   await flush()
   outcome=await ios.saveCopy({projectId:base.id,stem,format})
  }else{
  const html=repo?repositoryZip(files,base.repo):format==='zip'?archive(files):bundle(files)
  if(repo&&html.length>4000000)throw Error('仓库过大，请单独导出源码。')
  outcome=await native('saveCopy',{stem,html,destination,format})
  }
  if(outcome!=='saved')return
 }catch(e){
  deskAlert('export','导出失败 · '+text(e),()=>stem?exportCopy(format,destination,name,repo):save())
  throw e
 }
 deskAlert('export')
 dismiss()
 if(!ios&&format==='html'&&!readOnlyReason&&db.projects.includes(base)){
  base.release=recordRelease({...base,files}).release
  if(active==='desk')dashboard()
  await persist()
 }
 toast(!ios&&destination==='local'?'已保存到「我的 iPhone → PocketLab」':'已导出到文件')
}
function save(){
 if(!proj||task||commandTask)return
 const body=panel('保存与导出')
 const field=element('input')
 field.setAttribute('aria-label','副本名称')
 field.value=defaultStem()
 const stack=element('div','','stack')
 const copy=(format,destination)=>exportCopy(format,destination,field.value)
 const draft=button('保存开发版',async()=>{await persist();lastChange=0;dismiss();toast('已保存全部文件和对话')},'primary')
 draft.disabled=!!readOnlyReason
 stack.append(element('small','本机开发版'),draft,
  element('small','副本名称（自动添加扩展名）'),field,element('small','单文件网页 · 发布版'),
  ...(ios?[]:[button('保存 HTML 到本机',()=>copy('html','local'))]),button('另存 HTML 到「文件」…',()=>copy('html','picker')),
  element('small','项目源码 · ZIP'),
  button('导出项目 ZIP 到「文件」…',()=>copy('zip','picker')),...(ios?[]:[button('保存 ZIP 到本机',()=>copy('zip','local'))]))
 body.append(element('p','编辑会自动保存。HTML 合并本地样式和脚本，ZIP 包含项目内所有原始文件。两者均不包含模型设置和对话。'),stack)
}
// Stringified into an opaque-origin sandbox. No app globals are available to it.
function instrumentation(){
 const send=(kind,values)=>{
  let msg
  try{msg=values.map(v=>typeof v==='string'?v:JSON.stringify(v)??String(v)).join(' ')}
  catch{msg='[无法显示该对象]'}
  parent.postMessage({source:'lab.log',kind,msg:msg.slice(0,2000)},'*')
 }
 for(const kind of ['log','info','error','warn']){
  console[kind]=(...args)=>send(kind,args)
 }
 addEventListener('error',e=>send('error',[e.message||'资源加载失败',e.lineno||'']))
 addEventListener('unhandledrejection',e=>send('error',[String(e.reason)]))
 addEventListener('message',e=>{
  if(e.source!==parent||typeof e.data?.command!=='string')return
  // srcdoc inherits the host's eval restriction. Evaluate expressions only in this sandbox.
  const script=document.createElement('script')
  script.textContent=e.data.command
  document.head.append(script)
  script.remove()
 })
}
function logLine(msg,kind){
 const target=el('logs')
 target.append(element('div',msg,kind==='warn'||kind==='error'?'warn':''))
 while(target.childElementCount>150)target.firstChild.remove()
 target.scrollTop=target.scrollHeight
}
window.addEventListener('message',e=>{
 if(!frame||e.source!==frame.contentWindow||e.data?.source!=='lab.log'||typeof e.data.msg!=='string')return
 logLine(e.data.msg.slice(0,2000),e.data.kind)
 if(e.data.kind==='error'){
  el('console').hidden=false
  deskAlert('preview','运行失败 · '+e.data.msg.slice(0,260),()=>tab('preview'))
 }
})
let lastPreview
function preview(options){
 lastPreview=options
 frame?.remove();frame=null
 const root=el('view')
 root.replaceChildren();el('logs').replaceChildren();el('console').hidden=true;el('expression').value=''
 try{
  if(ios){
   el('repl').hidden=true
   el('terminal').hidden=true
   el('viewTitle').textContent=options?.devPort?'127.0.0.1:'+options.devPort:options?.miniappId?'MiniApp · 发布版':'index.html'
   el('backEdit').setAttribute('aria-label',options?.devPort?'返回终端':'返回编辑器')
   return ios.preview(proj.id,root,flush,options).catch(e=>deskAlert('preview','预览失败 · '+text(e),()=>tab('preview')))
  }
  const output=bundle(proj.files)
  const preamble=`<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; connect-src 'none'; frame-src 'none'; worker-src 'none'; base-uri 'none'; form-action 'none'"><script>(${instrumentation.toString()})()<\/script>`
  frame=element('iframe')
  frame.title='运行预览';frame.sandbox='allow-scripts';frame.referrerPolicy='no-referrer'
  frame.srcdoc=output.replace(/<head[^>]*>/i,m=>m+preamble)
  root.append(frame);deskAlert('preview');logLine('JavaScript · index.html')
 }catch(e){deskAlert('preview','预览失败 · '+text(e),()=>tab('preview'));const n=element('div',text(e));n.id='previewError';root.append(n)}
}
// Preserve statements and display the last expression without compiling it in the host.
function previewCommand(cmd){
 let last=jsParser.parse(cmd).topNode.lastChild
 while(last&&['LineComment','BlockComment',';'].includes(last.name))last=last.prevSibling
 if(last?.name!=='ExpressionStatement')return cmd
 const end=last.lastChild?.name===';'?last.lastChild.from:last.to
 return cmd.slice(0,last.from)+';Promise.resolve((\n'+cmd.slice(last.from,end)+'\n)).then(console.log,console.error)'
}
el('repl').onsubmit=e=>{
 e.preventDefault()
 const cmd=el('expression').value
 if(!frame||!cmd.trim())return
 logLine('❯ '+cmd)
 frame.contentWindow.postMessage({command:previewCommand(cmd)},'*');el('expression').value=''
}
function lock(value){
 for(const n of document.querySelectorAll('header button,#tabs button,#config,#starters button,#prompt,#mode,#skillPick,#newThread,#threads,#feed button:not(.tool-target):not(.show-all)'))n.disabled=value
 el('stop').hidden=!value;el('run').hidden=value
 el('working').hidden=!value
}
function begin(){
 if(readOnlyReason||!proj||task||commandTask)return
 const prompt=el('prompt').value.trim()
 if(!prompt){el('prompt').focus();return}
 if(!profile){prefs.edit(true);return}
 const core=ios&&['core','plan'].includes(proj.mode)
 if(!core&&!(ios&&proj.mode==='ask'))validate(proj.files)
 const plain=profile.address.startsWith('http://')
 el('risk').hidden=!plain
 el('yes').classList.toggle('plain',plain)
 el('yes').textContent=plain?'明文发送':'继续'
 el('question').textContent=plain?'通过 HTTP 发送本次任务？':'发送给模型？'
 el('detail').textContent='将当前项目的全部文件、最近 6 条消息、选中技能和任务发送到 '+prefs.target(profile.address)+'，模型为 '+profile.model+'。最多 6 轮，可能产生费用。修改前会自动保存历史版本。'
 if(ios&&proj.mode==='ask')el('detail').textContent='将已加载文本（最多 45 万字符）、最近 6 条消息和任务发送至 '+prefs.target(profile.address)+'，不调用工具。'
 if(core)el('detail').textContent='使用 ZCode Core，模型为 '+profile.model+'，发送至 '+prefs.target(profile.address)+'。'+(proj.mode==='plan'?'仅只读分析和规划。':'可读取项目。每次写入、编辑和运行命令前都需你批准。停止后已执行的写入仍会保留。')
 el('yes').onclick=()=>{el('check').close();(core?runCore:run)(prompt,profile,plain?profile.address:'').catch(report)}
 el('check').showModal()
}
function approveTool(request,signal){
 const dialog=el('permission'),input=request.input||{},tool=request.toolName
 el('permissionTitle').textContent='允许执行 '+tool+'？'
 el('permissionTarget').textContent=input.command||input.file_path||input.path||request.path||request.command||'请检查工具参数'
 el('permissionRisk').textContent=(tool==='Bash'?'此命令可能删除文件、联网或运行项目代码。':'此操作可能覆盖文件或改变项目状态。')+' 仅授权本次调用。'
 el('permissionArgs').textContent=JSON.stringify(input,null,2)
 return new Promise(resolve=>{
  let settled=false
  const finish=decision=>{
   if(settled)return
   settled=true
   signal.removeEventListener('abort',abort)
   dialog.oncancel=dialog.onclose=null
   dialog.close()
   resolve(decision)
  }
  const abort=()=>finish('deny')
  dialog.oncancel=e=>{e.preventDefault();abort()}
  dialog.onclose=()=>{if(!dialog.open)abort()}
  el('allowTool').onclick=()=>finish('allow')
  el('denyTool').onclick=abort
  el('stopTool').onclick=()=>task?.abort()
  if(signal.aborted)return abort()
  signal.addEventListener('abort',abort,{once:true})
  dialog.showModal()
 })
}
const childrenBySession=new Map()
function currentSid(){return proj.coreSessions?.[proj.threadId]}
function childStatus(){
 const state=childrenBySession.get(currentSid())
 const n=el('children')
 n.hidden=!state
 if(state)n.textContent='子代理 · '+state.active+' 运行 / '+state.ended+' 结束'
}
async function queryChildren(sid,show=false){
 if(!sid)return
 const data=await ios.subagents(sid)
 const active=data.active||data.running||[],ended=data.ended||[]
 const entries=group=>Array.isArray(group)?group:group.items||[]
 const items=[...entries(active),...entries(ended)]
 const count=group=>group.total??entries(group).length
 if(items.length||count(active)||count(ended))childrenBySession.set(sid,{active:count(active),ended:count(ended)})
 if(sid!==currentSid())return
 childStatus()
 if(show&&!el('permission').open){
  const body=panel('子代理详情')
  for(const row of items)body.append(element('h3',row.description||row.name||row.id||'子代理'),element('p',[row.status,row.summary].filter(Boolean).join(' · ')))
  if(!items.length)body.append(element('p','等待子代理更新…'))
  body.append(button('刷新',()=>queryChildren(sid,true)))
 }
}
function coreTrace(feed,taskId){
 const view=traceView(feed,taskId),steps=new Map(),reasoning=[]
 let round=1,thought
 function endThought(){
  if(!thought)return
  thought.ms=Date.now()-thought.started
  view.reason(thought);reasoning.push(thought);thought=null
 }
 function event({type,payload:p={}},sid){
  if(type==='model.streaming'&&p.kind==='reasoning_delta'){
   thought??={round,text:'',started:Date.now()}
   thought.text=(thought.text+p.delta).slice(-8000)
   view.reason({...thought,count:thought.text.length},true)
  }else if(type==='model.streaming'&&p.kind==='text_delta')endThought()
  if(type.startsWith('tool.')||type==='model.streaming'&&p.kind==='tool_call'){
   endThought()
   const id=p.toolCallId||p.id
   if(!id)return
   const prev=steps.get(id),tool=p.toolName||prev?.tool||'工具'
   const input=p.input||{},file=String(input.file_path||input.path||p.result?.display?.filePath||'').replace('/home/dsh/workspaces/'+proj.id+'/','').replace(/^\.\//,'')
   const kind=p.kind||type.split('.')[1]
   const state=p.result?.success===false||p.error||['failed','error'].includes(kind)?'error':
    p.result||['completed','result','end'].includes(kind)?'ok':['scheduled','tool_call'].includes(kind)?'queued':'running'
   const step={round:prev?.round||round,id,tool,label:tool,state,ms:p.duration,
    targets:file?[{file,line:input.offset||1,label:file,exists:true}]:prev?.targets||[],
    summary:file||input.command||input.description||prev?.summary||'',
    error:state==='error'?String(p.error?.message||p.error||p.result?.content||'工具执行失败').slice(0,1200):''}
   steps.set(id,step);view.step(step)
   el('working').textContent=tool+' · '+stateNames[state]
   if(tool==='Agent'&&state==='running'){
    childrenBySession.set(sid,{active:1,ended:0});childStatus()
   }
   if(tool==='Agent')queryChildren(sid).catch(()=>{})
  }
  if(type.startsWith('subagent')){
   queryChildren(sid).catch(()=>{})
  }
  if(type==='tool.updated'&&p.kind==='batch')round++
  followOutput()
 }
 return {event,finish(){
  endThought()
  const details={taskId,trace:[...steps.values()],reasoning}
  view.finish(details)
  return details
 }}
}
async function runCore(prompt,{profileId},confirmedHTTP){
 if(task||commandTask)return
 task=new AbortController()
 const turnController=new AbortController()
 const endTurn=()=>turnController.abort()
 task.signal.addEventListener('abort',endTurn,{once:true})
 lock(true)
 const bubble=element('div','','msg assistant'),feed=el('feed')
 el('working').textContent='正在保存回合前快照…'
 feed.querySelector(':scope > .actions')?.remove()
 feed.append(element('div',prompt,'msg user'))
 const trace=coreTrace(feed,uid())
 feed.append(bubble)
 el('start').hidden=true
 let timer
 try{
  await flush()
  activeThread()
  await nativeCheckpoint('ZCode · '+prompt.slice(0,32))
  el('working').textContent='ZCode 正在处理任务…'
  const skill=db.skills.find(s=>s.id===proj.skill)?.body
  const response=await ios.agent({project:proj,profileId,confirmedHTTP,prompt:skill?skill+'\n\n'+prompt:prompt,signal:turnController.signal,onTurnEnd:endTurn,
   approve:approveTool,onText:delta=>{bubble.append(document.createTextNode(delta));followOutput()},
   onEvent:trace.event,onSession:sid=>{
    childStatus()
    timer=setInterval(()=>queryChildren(sid).catch(()=>{}),2000)
   }})
  formatted(response,bubble)
  proj.chat=[...proj.chat,{role:'user',content:prompt},{role:'assistant',content:response,...trace.finish()}].slice(-60)
  el('prompt').value=''
  proj.chatTime=proj.updated=Date.now()
 }catch(error){
  trace.finish()
  bubble.textContent=task.signal.aborted?'已停止，已执行的写入会保留。':text(error)
 }finally{
  turnController.abort()
  task.signal.removeEventListener('abort',endTurn)
  clearInterval(timer)
  queryChildren(currentSid()).catch(()=>{})
  task=null;lock(false);updateStatus();updateAgent();chatActions()
  await persist()
  if(pendingJump){
   const {file,line}=pendingJump
   pendingJump=null;openPath(file,line)
  }
 }
}
async function run(prompt,{address,model,key,profileId},confirmedHTTP){
 if(task||commandTask)return
 const requestId=String(++requestSequence),taskId=uid()
 task=new AbortController()
 if(!ios)task.signal.addEventListener('abort',()=>native('cancel',{requestId}).catch(report),{once:true})
 lock(true)
 const feed=el('feed')
 el('start').hidden=true
 feed.querySelector?.(':scope > .actions')?.remove?.()
 feed.append(element('div',prompt,'msg user'))
 followFeed=true
 const live=liveReply(feed,taskId,task.signal)
 el('prompt').value='';el('prompt').style.height=''
 feed.scrollTop=feed.scrollHeight
 const progress=(label,log)=>el('working').textContent=label+(log.length?' · '+log.at(-1):'')
 try{
  progress('准备项目',[])
  await flush()
  const transport=window.PocketLabTransport
  const ask=ios?ios.model(taskId,profileId,confirmedHTTP,task.signal):typeof transport==='function'?transport:transport?.requestModel?.bind(transport)
  // Read-only Q&A can use non-web projects. Do not send lazy markers or
  // binary assets, and never merge this limited context back into the project.
  const questionOnly=ios&&proj.mode==='ask'
  let context=proj
  if(questionOnly){
   let left=450000
   const files=Object.create(null)
   for(const [name,value] of Object.entries(proj.files)){
    if(typeof value!=='string'||!left)continue
    files[name]=value.slice(0,left);left-=files[name].length
   }
   context={...proj,files}
  }
  const output=await agent({project:context,onEvent:live.event,stream:!!ask,mode:proj.mode,skill:db.skills.find(s=>s.id===proj.skill)?.body,prompt,model,signal:task.signal,progress,
    ask:ask||((body)=>native('ask',{requestId,key,address,confirmedHTTP,body}))})
  task.signal.throwIfAborted()
  let updated=!questionOnly&&JSON.stringify(output.files)!==JSON.stringify(proj.files)
  if(updated&&db.options.review){
   const approved=await reviewOutput(output)
   applyReview(output,approved,proj.files)
   updated=!!approved
  }
  const message={role:'assistant',taskId,content:output.summary.slice(0,30000),log:output.log,trace:output.trace,reasoning:output.reasoning}
  const chat=[...proj.chat,{role:'user',content:prompt},message].slice(-60)
  task.signal.throwIfAborted()
  el('stop').hidden=true
  await commitProject({chat,chatTime:Date.now(),files:updated?output.files:proj.files},updated?'AI 修改 · '+prompt.slice(0,32):'',()=>{
   el('working').textContent='';el('working').hidden=true
   if(el('prompt').value===prompt){el('prompt').value='';el('prompt').style.height=''}
   if(task)live.finish(message.content,message)
   toast(updated?'已保存修改 · 点运行预览查看':'已收到回复')
  })
 }catch(e){
  el('prompt').value=prompt
  pending=task.signal.aborted?'已停止，本次修改未写入。':text(e)
  live.finish(pending)
 }finally{
  task=null;lock(false);updateAgent();updateStatus();chatActions()
  if(pending){el('working').textContent=pending;el('working').hidden=false;pending=''}
  if(pendingJump){
   const {file,line}=pendingJump
   pendingJump=null;openPath(file,line)
  }
 }
}
const prefs=settings({el,native,begin,setProfile:p=>{profile=p;updateStatus();if(active==='mine')mine()},toast})
bind('add',newProject);bind('project',projects);bind('saveTop',()=>storeError?alerts.get('store').retry():save())
bind('exportCurrent',()=>exportCopy('html','picker',defaultStem()))
bind('publish',publish)
bind('newfile',newFile);bind('explore',fileList);bind('play',()=>tab('preview'))
bind('undo',()=>cm?.undo());bind('redo',()=>cm?.redo());bind('search',()=>cm?.search())
bind('history',()=>tab('versions'));bind('restart',()=>preview(lastPreview))
bind('terminal',()=>{el('console').hidden=!el('console').hidden})
bind('idea',()=>{el('prompt').value='制作一个可暂停的专注计时器，支持自定义时长和休息提醒。';el('prompt').focus()})
bind('demo',async()=>{await create(project('星尘巡游 '+(db.projects.length+1),SAMPLE));tab('preview')})
bind('import',()=>el('upload').click())
bind('no',()=>el('check').close())
bind('run',begin)
bind('stop',()=>{if(!el('stop').hidden)task?.abort()})
for(const b of document.querySelectorAll('[data-tab]'))b.onclick=()=>tab(b.dataset.tab)
el('fileSelect').onchange=()=>{path=el('fileSelect').value;openCode()}
el('prompt').oninput=e=>{e.target.style.height='auto';e.target.style.height=Math.max(52,e.target.scrollHeight)+'px'}
async function boot(){
 lock(true);el('stop').hidden=true
 el('working').textContent='打开本机项目…'
 const raw=ios?await ios.load():await native('loadWorkspace')
 let fallback
 if(!raw){
  let old=''
  try{old=await native('read')}catch{toast('旧文件暂未导入，原文件仍在「文件」内。',true)}
  fallback=project(old?'原有网页':'我的项目',old||starter)
 }
 const normalized=normalizeWorkspace(raw,fallback,!!ios)
 db=normalized.db;readOnlyReason=normalized.reason
 proj=db.projects.find(p=>p.id===db.active)
 initUI()
 if(!raw)await persist().catch(report)
 await prefs.load()
 lock(false);tab('desk')
 if(readOnlyReason){
  deskAlert('schema',readOnlyReason)
  for(const n of document.querySelectorAll('#add,#newBtn,#import,#demo,#newfile,#undo,#redo,#publish,#gitBtn,#gitVersions,#shell button,#cmd,#chat button:not(.tool-target):not(#feedJump),#prompt,#mine button,#openThreads,#latest button,#editAI'))n.disabled=true
 }
}
// Shared by all five workspaces. The project holds files, active messages and archived threads.
const names={dark:'深色',light:'浅色',auto:'跟随系统'}
const modes=ios?{core:'审批修改（ZCode Core）',plan:'只读规划（ZCode Plan）',agent:'轻量修改（网页工具循环）',ask:'仅问答'}:{agent:'智能修改',ask:'仅问答',plan:'先规划'}
const defaults=[
 {title:'移动端设计',body:'Design for iPhone first. Polish hierarchy, layout, contrast, typographic scale, loading and error states. Support touch, landscape and accessible interactions.'},
 {title:'代码审查',body:'Review the code critically. Prioritize correctness, edge cases, and regression risk. Cite the affected files and propose concrete tests.'},
 {title:'性能优化',body:'Consider CPU, memory and battery on mobile Safari. Reduce redundant work and outline how to measure the effect.'}
]
function styleApp(){
 const {theme,tone}=db.options
 document.documentElement.classList.toggle('light',theme==='light'||theme==='auto'&&matchMedia('(prefers-color-scheme: light)').matches)
 document.documentElement.dataset.tone=tone
 native('appearance',{style:document.documentElement.classList.contains('light')?'light':'dark'}).catch(()=>{})
}
matchMedia('(prefers-color-scheme: light)').addEventListener('change',()=>{if(db?.options)styleApp()})
function initUI(){
 db.options={theme:'dark',tone:'iris',buzz:true,review:true,...db.options}
 db.skills??=defaults.map(x=>({...x,id:uid()}))
 styleApp()
}
document.addEventListener('click',e=>{
 if(db?.options?.buzz&&e.isTrusted&&e.target.closest('button'))native('haptic').catch(()=>{})
},true)
function sizeOf(s){
 if(s?.binary||s?.lazy)return (s.size/1024).toFixed(1)+' KB · '+(s.binary?'只读':'按需读取')
 const n=new Blob([s]).size
 return n<1024?n+' B':(n/1024).toFixed(1)+' KB'
}
function iconFor(name){
 const ext=name.split('.').pop().toLowerCase()
 return element('span',({html:'<>',js:'JS',css:'#',json:'{}',md:'M↓',txt:'T'})[ext]||'·','fileIcon '+ext)
}
function compactEntry(label,desc,fn,tag){
 const b=button('',fn,'')
 if(tag)b.append(tag)
 const wrap=element('span',label)
 wrap.append(element('small',desc));b.append(wrap,element('small','›'))
 return b
}
function openPath(file,line=1){
 if(typeof file!=='string')return
 if(task){
  pendingJump={file,line}
  toast('任务完成后打开');return
 }
 if(!Object.hasOwn(proj.files,file)){toast('当前项目中没有此文件。');return}
 if(ios&&typeof proj.files[file]!=='string'){path=file;dismiss();tab('files');return}
 const n=Math.min(proj.files[file].split(/\r\n?|\n/).length,Math.max(1,Math.trunc(line)||1))
 path=file;dismiss();tab('files')
 cm?.jump(n)
}
function dashboard(){
 el('heroName').textContent=proj.name
 const keys=Object.keys(proj.files)
 const entries=Array.from(new Set([...(proj.recent||[]),...keys])).filter(k=>Object.hasOwn(proj.files,k))
 el('meta').textContent=keys.length+' 个文件 · '+sizeOf(Object.values(proj.files).filter(s=>typeof s==='string').join(''))+(keys.some(k=>typeof proj.files[k]!=='string')?' 已加载':'')
 if(ios){
  const web=Object.hasOwn(proj.files,'index.html')
  el('exportCurrent').textContent=web?'导出 HTML':'导出 ZIP'
  el('exportCurrent').onclick=()=>exportCopy(web?'html':'zip','picker',defaultStem()).catch(report)
 }
 el('branch').textContent=ios?'工作区 Git · 查看状态和提交':proj.repo?.HEAD?'main · 查看状态和提交':'初始化当前项目'
 el('recent').replaceChildren(...entries.slice(0,3).map(k=>compactEntry(k,(typeof proj.files[k]==='string'?proj.files[k].split('\n').length+' 行  ·  ':'')+sizeOf(proj.files[k]),()=>openPath(k),iconFor(k))))
 el('library').hidden=db.projects.length<1
 el('apps').replaceChildren(...[...db.projects].sort((a,b)=>b.updated-a.updated).map(p=>{
  const launch=button('',async()=>{
   if(ios&&p.miniappId)return tab('preview',{miniappId:p.miniappId})
   if(p!==proj)await switchTo(p)
   tab(ios&&!Object.hasOwn(p.files,'index.html')?'files':'preview')
  },'launch')
  const release=ios?(p.miniappId?'已发布 · '+pretty(p.miniappPublished):'开发中'):p.release?'发布 v'+p.release.version+' · '+(!p.files?'未加载':p.release.digest===fingerprint(p.files)?'已同步':'有改动'):'未发布'
  launch.append(element('span',Array.from(p.name)[0]),element('em',ios&&p.miniappId?'发布版':'开发版'),element('b',p.name),element('small',release))
  return launch
 }))
 const tasks=allThreads().filter(t=>t.chat.length).sort((a,b)=>b.time-a.time)
 el('latest').replaceChildren(...(tasks.length?tasks.slice(0,2).map(t=>compactEntry(t.chat.filter(x=>x.role==='user').at(-1)?.content||'继续会话',oneline(t.chat.at(-1).content),()=>chooseThread(t.id),element('span','✦','fileIcon css'))):[compactEntry('开始智能体任务','分析、规划或修改当前项目',()=>tab('chat'),element('span','✦','fileIcon css'))]))
}
const oneline=s=>s.replace(/\s+/g,' ').slice(0,80)
function globalSearch(){
 const body=panel('全局搜索'),input=element('input'),hits=element('div','','list')
 input.placeholder='搜索项目中的文件或代码';input.type='search'
 function show(){
  const q=input.value.toLowerCase().trim()
  hits.replaceChildren()
  for(const [name,content] of Object.entries(proj.files)){
   if(name.toLowerCase().includes(q))hits.append(item(name,'打开文件',()=>openPath(name)))
   if(q&&typeof content==='string')for(const [i,line] of content.split('\n').entries()){
    const pos=line.toLowerCase().indexOf(q)
    if(pos>=0)hits.append(item(name+' · 第 '+(i+1)+' 行',line.slice(Math.max(0,pos-22),pos+60),()=>openPath(name,i+1)))
    if(hits.children.length>=80)return
   }
  }
  if(!hits.children.length)hits.append(element('p','没有匹配的文件或代码。'))
 }
 input.oninput=show;body.append(input,hits);show();input.focus()
}
function fileStrip(){
 const bar=el('fileStrip')
 proj.recent=[path,...(proj.recent||[]).filter(x=>x!==path)].slice(0,8)
 bar.replaceChildren(...Array.from(new Set([...proj.recent,...Object.keys(proj.files)])).filter(k=>Object.hasOwn(proj.files,k)).map(k=>button(k,()=>openPath(k),k===path?'current':'')))
}
function activeThread(){
 proj.threadId??=uid()
 return {id:proj.threadId,chat:proj.chat,time:proj.chatTime||proj.updated}
}
function allThreads(){return [activeThread(),...(proj.threads||[])]}
function threadName(t){return oneline(t.chat[0]?.content||'新对话')}
function chooseThread(id){
 if(readOnlyReason)return tab('chat')
 if(id!==proj.threadId){
  const threads=allThreads()
  const target=threads.find(t=>t.id===id)||{id:uid(),chat:[],time:Date.now()}
  proj.threads=threads.filter(t=>t.id!==target.id&&t.chat.length)
  proj.threadId=target.id;proj.chat=target.chat;proj.chatTime=target.time
  el('prompt').value='';el('working').hidden=true;changed()
 }
 dismiss();tab('chat')
}
function threads(){
 const body=panel('项目会话'),list=element('div','','list')
 for(const t of allThreads())list.append(item(threadName(t),pretty(t.time)+' · '+t.chat.length+' 条消息',()=>chooseThread(t.id),t.id===proj.threadId))
 body.append(list,button('＋ 新建会话',()=>chooseThread(null),'primary'))
 if(proj.chat.length)body.append(button('清空当前会话',()=>confirmPanel('清空消息？','项目文件和其他会话不会改变。',()=>{
  proj.chat=[];if(ios&&proj.coreSessions)delete proj.coreSessions[proj.threadId];changed();dismiss();renderChat()
 }),'warn'))
}
function updateAgent(){
 if(ios)childStatus()
 el('threadTitle').textContent=threadName(activeThread())
 el('mode').querySelector('span').textContent=modes[proj.mode]||modes.agent
 el('skillPick').querySelector('span').textContent=db.skills.find(s=>s.id===proj.skill)?.title||'技能'
}
async function skills(selectOnly=false){
 const body=panel('技能库'),list=element('div','','list')
 const select=id=>{proj.skill=id;changed();dismiss();updateAgent();if(active==='mine')mine()}
 list.append(item('不使用技能','仅按当前任务和会话处理',()=>select(null),!proj.skill))
 for(const s of db.skills)list.append(item(s.title,s.body.slice(0,80),()=>selectOnly?select(s.id):editSkill(s),s.id===proj.skill))
 body.append(element('p','技能是可复用的指令，会随下一次任务发送给模型。'),list,button('新建技能',()=>editSkill(),'primary'))
 if(ios){
  const official=element('div','','list')
  body.append(element('h3','ZCode · 官方与工作区技能'),official)
  const found=await ios.skills(proj.id)
  for(const skill of found.skills)official.append(item(skill.name,skill.description||skill.source||'ZCode',()=>{
   dismiss();if(proj.mode!=='plan'){proj.mode='core';changed()}tab('chat');el('prompt').value='请使用 Skill 工具调用 '+skill.name+'，'+el('prompt').value
  }))
  if(!found.skills.length)official.append(element('p','当前项目未发现 ZCode 技能。'))
 }
}
function editSkill(current){
 const body=panel(current?'编辑技能':'新建技能'),name=element('input'),rules=element('textarea')
 name.value=current?.title||'';name.maxLength=18;name.placeholder='技能名称'
 rules.value=current?.body||'';rules.maxLength=5000;rules.placeholder='例如，按 WCAG 准则审查色彩与无障碍…'
 body.append(name,rules,button('保存并启用',()=>{
  if(!name.value.trim()||!rules.value.trim())throw Error('请填写名称与指令。')
  const record=current||{id:uid()}
  record.title=name.value.trim();record.body=rules.value.trim()
  if(!current)db.skills.push(record)
  proj.skill=record.id;changed();dismiss();mine();updateAgent()
 },'primary'))
 if(current)body.append(button('删除',()=>confirmPanel('删除技能？',current.title,()=>{
  db.skills=db.skills.filter(x=>x!==current)
  for(const p of db.projects)if(p.skill===current.id)delete p.skill
  changed();dismiss();mine();updateAgent()
 }),'warn'))
}
function reviewOutput(output){
 return new Promise(resolve=>{
  const body=panel('审阅本次更改'),diff=element('div'),summary=element('p')
  diff.id='diff';summary.id='reviewSummary'
  const rows=[]
  const selected=()=>rows.filter(row=>row.check.checked).map(row=>row.path)
  const footer=element('nav')
  const done=choice=>{el('panel').onclose=null;dismiss();resolve(choice)}
  el('panel').onclose=()=>{el('panel').onclose=null;resolve(null)}
  const discard=button('全部放弃',()=>done(null))
  const apply=button('',()=>done(reviewSelection(proj.files,output.files,selected())),'primary')
  discard.id='reviewDiscardAll';apply.id='reviewApply'
  function update(){
   const count=selected().length
   apply.textContent='应用 '+count+' 个文件'
   apply.disabled=count===0
   summary.textContent='已选 '+count+' / '+rows.length+' 个文件'
   el('panelError').textContent=''
  }
  for(const change of changes(proj.files,output.files)){
   const detail=element('details','','review-file'),label=element('summary'),check=element('input')
   detail.dataset.reviewPath=change.path
   check.type='checkbox';check.checked=true;check.setAttribute('aria-label','应用 '+change.path)
   check.onchange=update;check.onclick=e=>e.stopPropagation()
   label.append(check,element('span',change.path),element('b',lineStats(change.chunks)))
   detail.append(label);detail.open=rows.length===0
   const code=element('div','','review-code')
   for(const chunk of change.chunks.slice(0,200)){
    const sign=chunk.added?'+ ':chunk.removed?'− ':'  '
    code.append(element('pre',sign+chunk.value.slice(0,4500)+(chunk.value.length>4500?'…':''),chunk.added?'plus':chunk.removed?'minus':''))
   }
   if(change.chunks.length>200)code.append(element('p','后续差异已省略'))
   detail.append(code);diff.append(detail)
   rows.push({path:change.path,check})
  }
  update()
  footer.append(discard,apply)
  body.append(element('p',output.summary.slice(0,200)),summary,diff,footer)
 })
}
function mine(){
 el('summary').textContent=db.projects.length+' 个项目 · '+(ios?'本机工作区':sizeOf(JSON.stringify(db)))
 el('currentModel').textContent=profile?(profile.name||new URL(profile.address).host)+' · '+profile.model:'尚未配置'
 el('skillCount').textContent=db.skills.length+' 个可用技能'
 el('themeName').textContent=names[db.options.theme]
 for(const k of ['buzz','review']){
  el(k).classList.toggle('enabled',db.options[k])
  el(k).setAttribute('aria-pressed',String(db.options[k]))
 }
}
function appearance(){
 const body=panel('外观与主题')
 for(const [title,k,values] of [['外观','theme',names],['强调色','tone',{iris:'鸢尾紫',jade:'薄荷绿',sky:'天际蓝'}]]){
  const list=element('div','','list')
  for(const [value,label] of Object.entries(values))list.append(button(label+(db.options[k]===value?'   ✓':''),()=>{
   db.options[k]=value;styleApp();appearance();mine();changed()
  },db.options[k]===value?'current':''))
  body.append(element('p',title),list)
 }
}
function providers(){
 const body=panel('模型与供应商'),list=element('div','','list')
 for(const p of prefs.all()){
  list.append(item(p.name||p.model,p.model+' · '+new URL(p.address).origin,()=>{
   const actions=panel(p.name||p.model),stack=element('div','','stack')
   stack.append(button('切换到此模型',async()=>{await prefs.choose(p);dismiss();mine()},'primary'),
    button('编辑配置',()=>{dismiss();prefs.edit(false,p)}),
    button('删除配置',()=>confirmPanel('移除此模型？','已记住的密钥也会从应用配置中删除。',async()=>{await prefs.remove(p);mine();providers()}),'warn'))
   actions.append(stack)
  },p===profile))
 }
 body.append(list,button('＋ 添加模型',()=>{dismiss();prefs.edit(false,null)},'primary'))
}
function setMode(){
 const body=panel('智能体模式'),list=element('div','','list')
 for(const [key,desc] of [...(ios?[['core','可阅读分析，每次 Write、Edit、Bash 都需你允许后才执行'],['plan','只读分析与方案，不修改项目文件']]:[['plan','拆解步骤和验收标准，不修改文件']]),['agent','网页项目 · 允许调用工具，写入前可审阅'],['ask','只回答问题，不修改文件']]){
  list.append(item(modes[key],desc,()=>{proj.mode=key;changed();dismiss();updateAgent()},key===(proj.mode||'agent')))
 }
 body.append(list)
}
function formatted(s,node=element('div','','msg assistant')){
 node.replaceChildren()
 for(const [i,part] of s.split('```').entries()){
  if(i%2)node.append(element('pre',part.replace(/^[a-z0-9_-]*\n/i,'')))
  else for(const [j,t] of part.split('**').entries())node.append(j%2?element('strong',t):document.createTextNode(t))
 }
 return node
}
const terminals=new Map()
let commandTask
function getTerm(){
 if(!terminals.has(proj.id))terminals.set(proj.id,{lines:[],cwd:'/work',history:[]})
 return terminals.get(proj.id)
}
function showTerm(){
 const term=getTerm()
 if(ios){
  el('devPreview').hidden=!term.port
  if(term.port)el('devPreview').textContent='预览 127.0.0.1:'+term.port
 }
 const out=el('termOut')
 out.replaceChildren(element('div','PocketLab  /  本机终端','commandLine'),element('div',ios?'项目目录 /home/dsh/workspaces/'+proj.id:'项目目录 /work  ·  输入 help 查看命令\n','dim'))
 for(const [value,cls] of term.lines)out.append(element('div',value,cls))
 out.scrollTop=out.scrollHeight
 el('shellBranch').textContent=proj.repo?.HEAD?'main':'本地 Git'
 el('cmd').placeholder='在 '+term.cwd+' 执行命令'
}
const helpText=ios?'Node 24.24.0 · pnpm · just-bash 管道与重定向 · 静态 libgit2\n运行 node server.js 后，点击受管本地服务的回环端口预览。最多 6 并发，取消宽限 500 ms。命令直接修改工作区。HTTPS 凭据请用 Git 菜单单次输入。':'本机 Bash 兼容环境 · 仅挂载当前项目\nls / tree / cat / pwd / cd / grep / sed / awk / jq / wc\n可使用管道、重定向及常用文本命令。\n\ngit init · git status · git add .\ngit commit -m "说明" · git log · git diff [--cached]\n\n项目内写入会创建可恢复版本。只保留 /work 内支持的文本文件，不保留空目录或环境变量。每次运行最长 12 秒。无网络、系统 Shell、Node 或 Python。'
function entryField(label,type='text'){
 const field=element('input')
 field.type=type;field.placeholder=label;field.setAttribute('aria-label',label)
 field.autocomplete='off';field.autocapitalize='off';field.spellcheck=false
 return field
}
function serverForm(){
 const body=panel('添加 MCP 服务器'),name=entryField('服务器名称'),type=element('select'),value=entryField('HTTPS 地址或项目内 server.cjs')
 for(const key of ['http','sse','stdio'])type.append(new Option(key,key))
 type.setAttribute('aria-label','传输方式')
 body.append(name,type,value,element('p','仅连接可信服务。stdio 运行项目内 Node.js 代码。地址会保存在项目偏好中，请勿包含密钥。'),button('保存服务器',async()=>{
  const key=name.value.trim(),raw=value.value.trim()
  if(!/^[\w.-]+$/.test(key)||['.','..','__proto__','prototype','constructor','browser-use','computer-use','ios-simulator','android-emulator','node_repl'].includes(key)||Object.hasOwn(proj.servers,key))throw Error('服务器名称无效或重复。')
  let config
  if(type.value==='stdio'){
   if(!/\.[cm]?js$/.test(raw)||raw.startsWith('-')||!Object.hasOwn(proj.files,raw))throw Error('请选择项目内已有的 JS 文件。')
   config={type:'stdio',command:'node',args:[ios.filePath(raw)]}
  }else{
   const url=new URL(raw)
   if(!/^https?:$/.test(url.protocol)||url.username||url.password||url.search||url.hash)throw Error('请使用不含凭据和查询参数的 HTTP(S) 地址。')
   config={type:type.value,url:url.href}
  }
  proj.servers[key]=config
  await persist();await serversPanel()
 },'primary'))
}
async function serversPanel(){
 const body=panel('MCP 服务器'),sid=currentSid(),list=element('div','','stack')
 body.append(element('p','项目独立配置，新增或删除后下次会话自动应用。'),list,button('添加服务器',serverForm,'primary'),button('刷新状态',serversPanel))
 let status={}
 if(sid)try{status=(await ios.mcp({sid})).servers}catch{list.append(element('p','会话未打开，下次发送任务时恢复。'))}
 for(const [name,config] of Object.entries(proj.servers)){
  const state=status?.[name]?.status||status?.[name]||'待载入'
  const row=element('div','','row')
  row.append(element('b',name+' · '+state))
  if(sid){
   const connected=state==='connected'
   row.append(button(connected?'断开':'连接',async()=>{
    await ios.mcp({sid,name,action:connected?'disconnect':'connect'})
    await serversPanel()
   }))
  }
  row.append(button('删除',async()=>{
   if(state==='connected')await ios.mcp({sid,name,action:'disconnect'})
   delete proj.servers[name]
   await persist();await serversPanel()
  },'warn'))
  list.append(row,element('small',config.type+' · '+(config.url||config.args[0])))
 }
}
async function manageApps(){
 const body=panel('我的应用 · MiniApps'),list=element('div','','stack')
 body.append(button('发布当前项目',publish,'primary'),list)
 const {miniapps}=await ios.miniapps.list()
 if(!miniapps.length)list.append(element('p','还没有发布的应用。'))
 for(const app of miniapps){
  const {id,projectId,name,entry}=app
  const owner=db.projects.find(p=>p.id===projectId)
  const save=format=>ios.saveCopy({projectId,miniappId:id,entry,stem:name,format})
  const actions=element('div','','actions wrap')
  actions.append(button('打开',async()=>{
   await ios.miniapps.get(id);dismiss();tab('preview',{miniappId:id})
  },'primary'),button('发布新版本',()=>confirmPanel('发布新版本？','从「'+(owner?.name||projectId)+'」冻结当前文件。',async()=>{
   await flush()
   const fresh=await ios.publish({id:projectId},name,id,entry)
   if(owner){
    Object.assign(owner,{miniappId:id,miniappTitle:name,miniappPublished:fresh.publishedAt})
    if(!owner.files)owner.files=await ios.readFiles(projectId)
    await persist()
   }
   dashboard();await manageApps()
  })),button('导出 HTML',()=>save('html')),button('导出 ZIP',()=>save('zip')),
  button('删除',()=>confirmPanel('删除 '+name+'？','发布版本与应用数据将被删除，开发项目保留。',async()=>{
   await ios.miniapps.delete(id)
   if(owner?.miniappId===id){
    Object.assign(owner,{miniappId:null,miniappTitle:null,miniappPublished:null,release:null})
    if(!owner.files)owner.files=await ios.readFiles(projectId)
    await persist()
   }
   dashboard();await manageApps()
  }),'warn'))
  list.append(element('h3',name),element('small',(owner?.name||projectId)+' · '+pretty(app.publishedAt)),actions)
 }
}
async function nativeGit(args,credentials){
 const project=proj
 const body=panel('Git · '+args[0]),output=element('pre','正在执行…')
 body.append(output)
 try{
  await flush()
  const result=await ios.gitRun(project.id,args,'',credentials)
  output.textContent=[result.stdout,result.stderr].filter(Boolean).join('\n')||'退出码 '+result.exitCode
 }catch(error){
  output.textContent='Git 操作失败 · '+text(error)
 }finally{
  try{
   if(['init','checkout','pull','clone'].includes(args[0])){
    project.files=await ios.readFiles(project.id)
    if(project===proj){updateStatus();if(active==='desk')dashboard();if(active==='files')openCode()}
   }
  }catch(error){output.textContent+='\n文件刷新失败 · '+text(error)}
  body.append(button('返回 Git',gitMenu))
 }
}
function remoteURL(value){
 const url=new URL(value)
 if(url.protocol!=='https:'||url.username||url.password||url.search||url.hash||/[\\\s]/.test(value))throw Error('请输入不含凭据和查询参数的 HTTPS 仓库地址。')
 return url
}
async function gitRemote(op){
 const dialog=el('gitCredentials'),address=el('gitURL'),user=el('gitUser'),password=el('gitPassword'),branch=el('gitBranch')
 const clear=()=>{for(const field of [address,user,password,branch])field.value=''}
 const close=()=>{clear();dialog.close()}
 clear()
 if(op!=='clone'){
  try{
   const result=await ios.gitRun(proj.id,['remote','get-url',...(op==='push'?['--push']:[]),'origin'])
   if(!result.exitCode)address.value=remoteURL(result.stdout.trim()).href
  }catch{/* A new repository may have no origin. */}
 }
 const origin=address.value
 branch.hidden=!['push','pull'].includes(op)
 el('gitAction').textContent='git '+op+' · 单次 HTTPS 凭据'
 el('gitError').textContent=''
 dialog.onclose=clear
 dialog.oncancel=clear
 el('gitCancel').onclick=close
 el('gitSubmit').onclick=()=>{
  try{
   const url=remoteURL(address.value.trim())
   const ref=branch.value.trim()
   if(!branch.hidden&&ref&&(ref.startsWith('-')||!/^[-\w./]+$/.test(ref)))throw Error('请填写分支名称。')
   if(!!password.value!==!!user.value.trim())throw Error('请同时填写用户名与密码，或均留空。')
   const credentials=password.value?{username:user.value.trim(),password:password.value,origin:url.origin}:undefined
   const args=[op,url.href===origin?'origin':url.href,...(branch.hidden||!ref?[]:[ref])]
   close()
   nativeGit(args,credentials).catch(report)
  }catch(e){clear();el('gitError').textContent=text(e)}
 }
 dismiss();dialog.showModal()
}
function gitActions(){
 const body=panel('原生 Git · libgit2'),stack=element('div','','stack')
 for(const cmd of ['init','status','diff','add .','diff --cached','log --oneline','branch'])
  stack.append(button(cmd,()=>nativeGit(cmd.split(' '))))
 stack.append(button('commit · 提交暂存',()=>askName('提交说明','',msg=>nativeGit(['commit','-m',msg]))))
 for(const [cmd,label] of [['branch','新建分支'],['checkout','切换分支']])stack.append(button(label,()=>askName(label,'',ref=>{
  if(ref.startsWith('-'))throw Error('无效的分支名。')
  return nativeGit([cmd,ref])
 })))
 const remotes=element('div','','actions wrap')
 for(const op of ['fetch','pull','push','clone'])remotes.append(button(op,()=>gitRemote(op)))
 body.append(remotes,stack)
}
function gitMenu(){
 if(ios)return gitActions()
 const body=panel('本地 Git'),stack=element('div','','stack')
 const issue=cmd=>{dismiss();tab('shell');return runCommand(cmd)}
 if(proj.repo?.HEAD){
  for(const [name,cmd] of [['查看状态','git status'],['查看改动','git diff'],['暂存全部','git add .'],['暂存差异','git diff --cached'],['提交记录','git log --oneline']])
   stack.append(button(name,()=>issue(cmd)))
  stack.append(button('提交已暂存文件',()=>askName('提交说明','',msg=>issue("git commit -m '"+msg.replaceAll("'","'\\''")+"'")),'primary'))
  if(!ios)stack.append(button('导出含 Git 历史的 ZIP',()=>exportCopy('zip','picker','PocketLab-git-'+Date.now(),true)))
 }else stack.append(button('初始化仓库',()=>issue('git init'),'primary'))
 body.append(element('p','仅在当前项目使用 main 分支。Git 历史单独保存在本机，普通项目 ZIP 不含 .git。'),stack)
}
async function runCommand(cmd){
 if(commandTask||task||!cmd.trim())return
 cmd=cmd.trim()
 const term=getTerm()
 term.history=[cmd,...term.history.filter(x=>x!==cmd)].slice(0,30)
 el('cmd').value=''
 if(cmd==='clear'){term.lines=[];showTerm();return}
 term.lines.push([term.cwd+'  ❯ '+cmd,'commandLine'])
 if(cmd==='help'){term.lines.push([helpText]);showTerm();return}
 showTerm()
 commandTask=new AbortController()
 let warning
 const disabled=Array.from(document.querySelectorAll('header button,#tabs button,#shell button:not(#abortCmd):not(#devPreview),#cmd'))
 disabled.forEach(n=>n.disabled=true)
 el('abortCmd').hidden=false;el('execCmd').hidden=true
 try{
  await flush()
  commandTask.signal.throwIfAborted()
  if(ios){
   await ios.run(cmd,proj,term,commandTask.signal,showTerm)
   updateStatus()
   return
  }
  const result=await execute(cmd,proj,term.cwd,commandTask.signal)
  commandTask.signal.throwIfAborted()
  if(result.stdout)term.lines.push([result.stdout.trimEnd()])
  if(result.stderr)term.lines.push([result.stderr.trimEnd(),'warn'])
  if(result.code===0){
   validate(result.files)
   const count=changes(proj.files,result.files).length
   if(count||JSON.stringify(result.repo)!==JSON.stringify(proj.repo||{})){
    commandTask.signal.throwIfAborted()
    el('abortCmd').hidden=true
    await commitProject({files:result.files,repo:result.repo},count?'终端编辑':'',()=>{
     term.cwd=result.cwd
     if(warning)term.lines=term.lines.filter(line=>line!==warning)
     term.lines.push([count?'已更新 '+count+' 个文件':'已更新本地 Git','dim'])
     if(warning)showTerm()
    })
   }else term.cwd=result.cwd
  }else term.lines.push(['退出码 '+result.code+' · 命令失败，项目改动已放弃。','warn'])
 }catch(e){
  warning=[commandTask.signal.aborted?(ios?'已停止，已执行的写入会保留。':'已停止，文件保持不变。'):text(e),'warn']
  term.lines.push(warning)
 }
 finally{
  term.lines=term.lines.slice(-80)
  if(ios&&active==='preview')ios.close()
  commandTask=null;disabled.forEach(n=>n.disabled=false)
  el('abortCmd').hidden=true;el('execCmd').hidden=false;showTerm();if(ios&&active==='preview')tab('shell')
 }
}
function setupUI(){
 document.addEventListener('visibilitychange',()=>{
  if(document.hidden&&dirty&&db&&!task&&!commandTask)flush().catch(report)
 })
 const viewport=window.visualViewport
 if(viewport){
  let frameId,height,top
  const resize=()=>{
   if(frameId!=null)return
   frameId=requestAnimationFrame(()=>{
    frameId=null
    if(viewport.scale!==1)return
    const style=el('app').style
    const keyboard=innerHeight-viewport.height>110
    document.body.classList.toggle('typing',keyboard)
    if(!keyboard){
     style.removeProperty('--app-h');style.removeProperty('--vv-top')
     height=top=undefined
     return
    }
    if(height==null||Math.abs(height-viewport.height)>.5){
     height=viewport.height;style.setProperty('--app-h',height+'px')
    }
    if(top==null||Math.abs(top-viewport.offsetTop)>.5){
     top=viewport.offsetTop;style.setProperty('--vv-top',top+'px')
    }
   })
  }
  viewport.addEventListener('resize',resize)
  viewport.addEventListener('scroll',resize)
  resize()
 }
 document.addEventListener('scroll',e=>{
  if(e.target.matches?.('.scroll,.cm-scroller')&&e.target.closest('section')?.id===active)
   el('app').classList.toggle('is-scrolled',e.target.scrollTop>2)
 },true)
 for(const b of document.querySelectorAll('#editorKeys button')){
  b.onpointerdown=e=>e.preventDefault()
  b.onclick=()=>cm?.key(b.textContent)
 }
 for(const id of ['allProject','heroName','manageApps'])bind(id,projects)
 if(ios){
  el('newBtn').lastChild.textContent='启动模板'
  el('upload').accept='.html,.js,.jsx,.mjs,.cjs,.ts,.tsx,.css,.json,.md,.txt,.zip'
  el('review').querySelector('span').textContent='轻量修改前审阅更改'
  for(const id of ['mcpMine','mcpChat']){el(id).hidden=false;bind(id,serversPanel)}
  bind('children',()=>queryChildren(currentSid(),true))
  bind('devPreview',()=>tab('preview',{devPort:getTerm().port}))
  bind('manageApps',manageApps)
 }
 bind('global',globalSearch);bind('newBtn',newProject)
 bind('quickChat',()=>tab('chat'));bind('quickPreview',()=>tab('preview'))
 bind('allFiles',()=>tab('files'));bind('backEdit',()=>tab(lastPreview?.devPort?'shell':'files'))
 bind('editAI',()=>{tab('chat');el('prompt').value='请检查 '+path+'，';el('prompt').focus()})
 bind('threads',threads);bind('openThreads',threads);bind('newThread',()=>chooseThread(null))
 bind('mode',setMode);bind('skills',()=>skills());bind('skillPick',()=>skills(true))
 bind('providers',providers)
 bind('config',()=>prefs.all().length?providers():prefs.edit())
 bind('appearance',appearance)
 for(const k of ['buzz','review'])bind(k,()=>{db.options[k]=!db.options[k];changed();mine()})
 bind('about',()=>{
  const body=panel('PocketLab · 1.0.0')
  if(ios){
   for(const line of ['官方 zai-org/ZCode v4.2.0 Core。审批修改需逐次批准，规划模式只读。','Swift Keychain 通过 profileId 隔离模型凭据。任务与工具读取的内容可能发给模型或 MCP 服务。HTTP 为明文，请仅使用可信服务。','DshRoot 虚拟根 · Node 24.24.0 · just-bash · 静态 libgit2。运行本机脚本前请检查源码。','独立隔离预览，MiniApps 不含桌面小组件。项目与对话保存在本机，卸载前请导出。零遥测。'])body.append(element('p',line))
   return
  }
  for(const line of ['所有项目和对话保存在此设备。卸载前请导出项目。','请求模型会发送当前项目文件、最近六条对话和选中技能。HTTP 会明文传输密钥和内容。仅使用可信网关。','终端使用 just-bash、isomorphic-git。只保留项目文本和本地 Git 对象。命令历史仅当前启动有效。','预览运行本地 HTML、CSS 和普通 JS。请勿运行不可信项目。每个项目最多 48 个文件。','使用 ZCode 回合及补丁模块、CodeMirror 和 Lucide。许可说明随包提供。'])body.append(element('p',line))
 })
 for(const [id,txt] of [['explain','概述这个项目的结构和运行方式。'],['mobile','为当前项目优化触屏操作，适配手机竖屏和横屏。'],['checkCode','审查当前项目，列出风险和可以复现的测试步骤。']])
 bind(id,()=>{proj.mode=ios?(id==='mobile'?'core':'plan'):(id==='mobile'?'agent':'ask');updateAgent();el('prompt').value=txt;el('prompt').focus()})
 for(const id of ['gitBtn','gitVersions','shellGit'])bind(id,gitMenu)
 el('cmdForm').onsubmit=e=>{e.preventDefault();runCommand(el('cmd').value)}
 for(const b of document.querySelectorAll('#cmdStrip button'))b.onclick=()=>runCommand(b.textContent)
 bind('clearCmd',()=>runCommand('clear'));bind('shellHelp',()=>runCommand('help'))
 bind('abortCmd',()=>{if(!el('abortCmd').hidden)commandTask?.abort()})
 bind('cmdHistory',()=>{
  const body=panel('历史命令'),list=element('div','','list')
  for(const cmd of getTerm().history)list.append(button(cmd,()=>{dismiss();el('cmd').value=cmd;el('cmd').focus()}))
  body.append(list,element('p','选择一条命令填入输入框。记录仅保留在当前会话内。'))
 })
}

setupUI()
boot().catch(error=>{toast('启动失败 · '+text(error),true)})
