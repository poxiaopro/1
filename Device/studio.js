import {execute} from './terminal.js'
import {parser as jsParser} from '@lezer/javascript'
import {repositoryZip,agent,archive,importArchive,bundle,changes,validPath,validate} from './project.js'
import {editor} from './editor.js'
import {settings} from './settings.js'
const el=id=>document.getElementById(id)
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
 return {id:uid(),name,files:{'index.html':html},chat:[],versions:[],updated:Date.now()}
}
function updateStatus(){
 el('fileStatus').textContent=dirty?'● 未保存':'已保存 · '+Object.keys(proj.files).length+' 个文件'
 el('saveTop').lastChild.textContent=dirty?'保存 •':'保存'
 el('title').textContent=active==='desk'||active==='mine'?'PocketLab':proj.name
 el('config').classList.toggle('plain',!!profile?.address.startsWith('http://'))
 el('profile').textContent=profile?(profile.address.startsWith('http:')?'HTTP · ':'')+profile.model:'配置模型'
}
function storeWorkspace(nextDb){
 const value=JSON.stringify(nextDb)
 if(value.length>16000000)return Promise.reject(Error('本机项目库已满，请先导出备份并整理项目。'))
 queue=queue.catch(()=>{}).then(()=>native('storeWorkspace',{value}))
 return queue
}
function persist(){
 clearTimeout(draftTimer)
 const current=++revision
 dirty=true;updateStatus()
 return storeWorkspace(db).then(()=>{if(current===revision){dirty=false;updateStatus()}})
}
// AI and shell run with editing locked after flush(). Keep candidates out of autosave.
async function commitProject(patch,title){
 if(dirty)throw Error('项目已更改，请重新执行。')
 const next={...proj,...patch,updated:Date.now()}
 if(title)next.versions=withCheckpoint(title)
 const nextDb={...db,projects:db.projects.map(p=>p===proj?next:p)}
 await storeWorkspace(nextDb)
 db=nextDb;proj=next
 if(title)lastChange=0
 updateStatus()
}
function changed(){
 revision++;dirty=true;proj.updated=Date.now();updateStatus()
 clearTimeout(draftTimer);draftTimer=setTimeout(()=>persist().catch(report),900)
}
async function flush(){if(dirty)await persist();else await queue.catch(()=>{})}
function withCheckpoint(title){
 return [{title,time:Date.now(),files:{...proj.files}},...proj.versions].slice(0,10)
}
function checkpoint(title){
 lastChange=0
 proj.versions=withCheckpoint(title)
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
  if(m.log?.length)n.append(element('div',m.log.join('\n'),'trace'))
  feed.append(n)
 }
 if(proj.chat.length&&!task){
  const row=element('div','','actions')
  row.append(button('查看源码',()=>tab('files'),'small soft'),button('运行预览',()=>tab('preview'),'small primary'))
  feed.append(row)
 }
 feed.scrollTop=feed.scrollHeight
}
async function switchTo(target){
 await flush()
 dismiss();proj=target;db.active=proj.id;path='index.html';lastChange=0
 el('prompt').value='';el('prompt').style.height='';el('working').hidden=true;tab('desk');await persist()
}
function create(newProj){
 if(db.projects.some(p=>p.name===newProj.name))throw Error('项目名已存在，请换一个。')
 db.projects.push(newProj)
 return switchTo(newProj)
}
function newProject(){
 askName('新建项目','新项目 '+(db.projects.length+1),name=>create(project(name)))
}
function projects(){
 const body=panel('本机项目')
 const list=element('div','','list')
 for(const p of [...db.projects].sort((a,b)=>b.updated-a.updated)){
  list.append(item(p.name,Object.keys(p.files).length+' 个文件 · '+pretty(p.updated),()=>switchTo(p),p===proj))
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
 body.append(list,actions,element('p','PocketLab 0.4.0 · 本机项目　•　导出请点右上角保存'))
}
function openCode(){
 cm?.destroy();lastChange=0
 const list=el('fileSelect')
 if(!Object.hasOwn(proj.files,path))path='index.html'
 list.replaceChildren(...Object.keys(proj.files).map(k=>new Option(k,k,false,k===path)))
 fileStrip()
 cm=editor(el('editor'),path,proj.files[path],content=>{
  if(content===proj.files[path])return
  const now=Date.now()
  if(now-lastChange>30000)checkpoint('手动编辑 '+path)
  lastChange=now;proj.files[path]=content;changed()
 })
}
function tab(name){
 if(!proj||task||commandTask)return
 if(cm){cm.destroy();cm=null}
 if(frame){frame.remove();frame=null}
 for(const section of document.querySelectorAll('main>section'))section.hidden=section.id!==name
 for(const btn of document.querySelectorAll('[data-tab]'))btn.classList.toggle('on',btn.dataset.tab===({preview:'files',versions:'desk'}[name]||name))
 active=name
 if(name==='desk')dashboard()
 if(name==='shell')showTerm()
 if(name==='mine')mine()
 if(name==='chat')renderChat()
 if(name==='files')openCode()
 if(name==='preview')preview()
 if(name==='versions')versions()
 updateStatus()
}
function newFile(){
 askName('新建文件','style.css',async name=>{
  validPath(name)
  if(Object.hasOwn(proj.files,name))throw Error('文件已存在。')
  const files={...proj.files,[name]:''};validate(files)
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
 if(path!=='index.html')actions.append(button('重命名或移动当前文件',()=>{
  askName('输入新的文件路径',path,async name=>{
   if(name===path)return dismiss()
   validPath(name)
   if(Object.hasOwn(proj.files,name))throw Error('目标文件已存在。')
   const files={...proj.files,[name]:proj.files[path]}
   delete files[path];validate(files)
   checkpoint('移动 '+path);proj.files=files;path=name;changed()
   dismiss();openCode();await flush()
  })
  el('panelBody').append(element('p','原路径为 '+path+'。移动后需手动更新引用此文件的代码。'))
 }),button('删除 '+path,()=>confirmPanel('删除文件？','删除后可通过版本记录恢复。',async()=>{
  checkpoint('删除 '+path);delete proj.files[path];path='index.html';changed();dismiss();openCode();await flush()
 }),'warn'))
 body.append(list,actions,element('p','新建文件时输入 src/main.js 即可建目录。支持 HTML、CSS、JS、JSON、MD、TXT。入口为 index.html。'))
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
   const files=importArchive(new Uint8Array(await file.arrayBuffer()))
   if(current!==proj||task||commandTask)return
   askName('导入为新项目',file.name.slice(0,-4),name=>create({...project(name),files}))
   return
  }
  const entries={}
  for(const f of incoming){
   if(f.size>720000)throw Error('文件过大：'+f.name)
   const name=incoming.length===1&&/\.html$/i.test(f.name)?'index.html':f.name
   entries[validPath(name)]=await f.text()
  }
  if(current!==proj||task||commandTask)return
  validate({...proj.files,...entries})
  const names=Object.keys(entries),overlap=names.filter(k=>k in proj.files)
  confirmPanel('导入 '+names.length+' 个文件',overlap.length?'将替换 '+overlap.join('、')+'，原内容保留在版本记录。':names.join('、'),async()=>{
   checkpoint('导入文件');Object.assign(proj.files,entries);path=names[0];changed()
   dismiss();tab('files');await flush()
  })
 }catch(err){report(err)}
}
function versions(){
 const list=el('snapshots');list.replaceChildren()
 for(const v of proj.versions){
  list.append(item(v.title,pretty(v.time)+' · 修改前的版本',()=>{
   const body=panel('此版本 → 当前版本'),diff=element('div')
   diff.id='diff'
   const edits=changes(v.files,proj.files)
   if(!edits.length)diff.append(element('p','文件与当前项目一致。'))
   for(const change of edits){
    diff.append(element('h3',change.path))
    for(const piece of change.chunks.slice(0,200)){
     const sign=piece.added?'+ ':piece.removed?'− ':'  '
     diff.append(element('pre',sign+piece.value.slice(0,2500)+(piece.value.length>2500?'…':''),piece.added?'plus':piece.removed?'minus':''))
    }
   }
   body.append(diff)
   if(edits.length)body.append(button('恢复此版本',async()=>{
    checkpoint('版本恢复');proj.files={...v.files};path='index.html';changed();dismiss();versions();await flush();toast('已恢复项目文件')
   },'primary'))
  }))
 }
 if(!proj.versions.length)list.append(element('p','还没有历史版本。编辑或生成代码后会自动保留修改前的内容。'))
}
function save(){
 if(!proj||task||commandTask)return
 const body=panel('保存与导出')
 const field=element('input')
 field.setAttribute('aria-label','副本名称')
 field.value=proj.name.replace(/[\\/:]/g,'-').replace(/^\.+/,'').slice(0,32)+'-'+new Date().toISOString().slice(11,19).replaceAll(':','')
 const stack=element('div','','stack')
 async function copy(format,destination){
  const stem=field.value.trim().replace(/\.(zip|html)$/i,'')
  if(!stem||stem.length>60||/^[.]|[\\/:\x00-\x1f]/.test(stem))throw Error('请输入 1 到 60 个字符的文件名，不含斜线或冒号。')
  const html=format==='zip'?archive(proj.files):bundle(proj.files)
  const outcome=await native('saveCopy',{stem,html,destination,format})
  if(outcome!=='saved')return
  dismiss();toast(destination==='local'?'已保存到「我的 iPhone → PocketLab」':'已导出到文件')
 }
 stack.append(button('保存当前项目',async()=>{await persist();lastChange=0;dismiss();toast('已保存全部文件和对话')},'primary'),
  element('small','副本名称（自动添加扩展名）'),field,
  button('保存 HTML 到本机',()=>copy('html','local')),button('另存 HTML 到「文件」…',()=>copy('html','picker')),
  button('导出项目 ZIP 到「文件」…',()=>copy('zip','picker')),button('保存 ZIP 到本机',()=>copy('zip','local')))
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
 if(e.data.kind==='error')el('console').hidden=false
})
function preview(){
 frame?.remove();frame=null
 const root=el('view')
 root.replaceChildren();el('logs').replaceChildren();el('console').hidden=true;el('expression').value=''
 try{
  const output=bundle(proj.files)
  const preamble=`<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; connect-src 'none'; frame-src 'none'; worker-src 'none'; base-uri 'none'; form-action 'none'"><script>(${instrumentation.toString()})()<\/script>`
  frame=element('iframe')
  frame.title='运行预览';frame.sandbox='allow-scripts';frame.referrerPolicy='no-referrer'
  frame.srcdoc=output.replace(/<head[^>]*>/i,m=>m+preamble)
  root.append(frame);logLine('JavaScript · index.html')
 }catch(e){const n=element('div',text(e));n.id='previewError';root.append(n)}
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
 for(const n of document.querySelectorAll('header button,#tabs button,#config,#starters button,#prompt,#mode,#skillPick,#newThread,#threads,#feed button'))n.disabled=value
 el('stop').hidden=!value;el('run').hidden=value
 el('working').hidden=!value
}
function begin(){
 if(!proj||task||commandTask)return
 const prompt=el('prompt').value.trim()
 if(!prompt){el('prompt').focus();return}
 if(!profile){prefs.edit(true);return}
 validate(proj.files)
 const plain=profile.address.startsWith('http://')
 el('risk').hidden=!plain
 el('yes').classList.toggle('plain',plain)
 el('yes').textContent=plain?'明文发送':'继续'
 el('question').textContent=plain?'通过 HTTP 发送本次任务？':'发送给模型？'
 el('detail').textContent='将当前项目的全部文件、最近 6 条消息、选中技能和任务发送到 '+prefs.target(profile.address)+'，模型为 '+profile.model+'。最多 6 轮，可能产生费用。修改前会自动保存历史版本。'
 el('yes').onclick=()=>{el('check').close();run(prompt,profile,plain?profile.address:'').catch(report)}
 el('check').showModal()
}
async function run(prompt,{address,model,key},confirmedHTTP){
 if(task||commandTask)return
 const requestId=String(++requestSequence)
 task=new AbortController()
 task.signal.addEventListener('abort',()=>native('cancel',{requestId}).catch(report),{once:true})
 lock(true)
 const feed=el('feed')
 el('start').hidden=true
 feed.append(element('div',prompt,'msg user'))
 el('prompt').value='';el('prompt').style.height=''
 feed.scrollTop=feed.scrollHeight
 const progress=(label,log)=>el('working').textContent=label+(log.length?' · '+log.at(-1):'')
 try{
  progress('准备项目',[])
  await flush()
  const output=await agent({project:proj,mode:proj.mode,skill:db.skills.find(s=>s.id===proj.skill)?.body,prompt,model,signal:task.signal,progress,
    ask:body=>native('ask',{requestId,key,address,confirmedHTTP,body})})
  task.signal.throwIfAborted()
  let updated=JSON.stringify(output.files)!==JSON.stringify(proj.files)
  if(updated&&db.options.review){
   const approved=await reviewOutput(output)
   if(!approved){updated=false;output.summary='已放弃本次代码修改，原文件保持不变。';output.log=[]}
  }
  const chat=[...proj.chat,{role:'user',content:prompt},{role:'assistant',content:output.summary.slice(0,30000),log:output.log}].slice(-60)
  task.signal.throwIfAborted()
  el('stop').hidden=true
  await commitProject({chat,chatTime:Date.now(),files:updated?output.files:proj.files},updated?'AI 修改 · '+prompt.slice(0,32):'')
  toast(updated?'已保存修改 · 点运行预览查看':'已收到回复')
 }catch(e){
  el('prompt').value=prompt
  pending=task.signal.aborted?'已停止，本次修改未写入。':text(e)
 }finally{
  task=null;lock(false);renderChat();updateStatus()
  if(pending){el('working').textContent=pending;el('working').hidden=false;pending=''}
 }
}
const prefs=settings({el,native,begin,setProfile:p=>{profile=p;updateStatus();if(active==='mine')mine()},toast})
bind('add',newProject);bind('project',projects);bind('saveTop',save)
bind('newfile',newFile);bind('explore',fileList);bind('play',()=>tab('preview'))
bind('undo',()=>cm.undo());bind('redo',()=>cm.redo());bind('search',()=>cm.search())
bind('history',()=>tab('versions'));bind('restart',preview)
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
 const raw=await native('loadWorkspace')
 if(raw){
  db=JSON.parse(raw)
  proj=db.projects.find(p=>p.id===db.active)||db.projects[0]
  if(!proj)throw Error('项目库读取失败，原数据未改动。')
 }else{
  let old=''
  try{old=await native('read')}catch{toast('旧文件暂未导入，原文件仍在「文件」内。',true)}
  proj=project(old?'原有网页':'我的项目',old||starter)
  db={active:proj.id,projects:[proj]}
  await persist()
 }
 initUI()
 await prefs.load()
 lock(false);tab('desk')
}
// Shared by all five workspaces. The project holds files, active messages and archived threads.
const names={dark:'深色',light:'浅色',auto:'跟随系统'}
const modes={agent:'智能修改',ask:'仅问答',plan:'先规划'}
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
function openPath(k,line){
 path=k;dismiss();tab('files')
 if(line)cm.jump(line)
}
function dashboard(){
 el('heroName').textContent=proj.name
 const keys=Object.keys(proj.files)
 const entries=Array.from(new Set([...(proj.recent||[]),...keys])).filter(k=>Object.hasOwn(proj.files,k))
 el('meta').textContent=keys.length+' 个文件 · '+sizeOf(Object.values(proj.files).join(''))
 el('branch').textContent=proj.repo?.HEAD?'main · 查看状态和提交':'初始化当前项目'
 el('recent').replaceChildren(...entries.slice(0,3).map(k=>compactEntry(k,proj.files[k].split('\n').length+' 行  ·  '+sizeOf(proj.files[k]),()=>openPath(k),iconFor(k))))
 el('library').hidden=db.projects.length<2
 el('apps').replaceChildren(...[...db.projects].sort((a,b)=>b.updated-a.updated).map(p=>{
  const launch=button('',async()=>{if(p!==proj)await switchTo(p);tab('preview')},'launch')
  launch.append(element('span',Array.from(p.name)[0]),element('b',p.name),element('small','▷  运行'))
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
   if(q)for(const [i,line] of content.split('\n').entries()){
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
  proj.chat=[];changed();dismiss();renderChat()
 }),'warn'))
}
function updateAgent(){
 el('threadTitle').textContent=threadName(activeThread())
 el('mode').querySelector('span').textContent=modes[proj.mode]||modes.agent
 el('skillPick').querySelector('span').textContent=db.skills.find(s=>s.id===proj.skill)?.title||'技能'
}
function skills(selectOnly=false){
 const body=panel('技能库'),list=element('div','','list')
 const select=id=>{proj.skill=id;changed();dismiss();updateAgent();if(active==='mine')mine()}
 list.append(item('不使用技能','仅按当前任务和会话处理',()=>select(null),!proj.skill))
 for(const s of db.skills)list.append(item(s.title,s.body.slice(0,80),()=>selectOnly?select(s.id):editSkill(s),s.id===proj.skill))
 body.append(element('p','技能是可复用的指令，会随下一次任务发送给模型。'),list,button('新建技能',()=>editSkill(),'primary'))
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
  const body=panel('审阅本次更改'),diff=element('div')
  diff.id='diff'
  const rows=[]
  for(const change of changes(proj.files,output.files)){
   const detail=element('details'),label=element('summary')
   const count=key=>change.chunks.reduce((a,c)=>a+(c[key]?c.count||0:0),0)
   label.textContent=change.path+'   +'+count('added')+'   −'+count('removed')
   detail.append(label);detail.open=rows.length===0
   for(const chunk of change.chunks.slice(0,200)){
    const sign=chunk.added?'+ ':chunk.removed?'− ':'  '
    detail.append(element('pre',sign+chunk.value.slice(0,4500)+(chunk.value.length>4500?'…':''),chunk.added?'plus':chunk.removed?'minus':''))
   }
   diff.append(detail)
   rows.push(change.path)
  }
  const footer=element('nav')
  const done=approved=>{el('panel').onclose=null;dismiss();resolve(approved)}
  el('panel').onclose=()=>{el('panel').onclose=null;resolve(false)}
  footer.append(button('放弃更改',()=>done(false)),button('应用 '+rows.length+' 个文件',()=>done(true),'primary'))
  body.append(element('p',output.summary.slice(0,200)),diff,footer)
 })
}
function mine(){
 el('summary').textContent=db.projects.length+' 个项目 · '+sizeOf(JSON.stringify(db))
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
 for(const [key,desc] of [['agent','允许调用工具，写入前可审阅'],['ask','只回答问题，不修改文件'],['plan','拆解步骤和验收标准，不修改文件']]){
  list.append(item(modes[key],desc,()=>{proj.mode=key;changed();dismiss();updateAgent()},key===(proj.mode||'agent')))
 }
 body.append(list)
}
function formatted(s){
 const node=element('div','','msg assistant')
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
 const out=el('termOut')
 out.replaceChildren(element('div','PocketLab  /  本机终端','commandLine'),element('div','项目目录 /work  ·  输入 help 查看命令\n','dim'))
 for(const [value,cls] of term.lines)out.append(element('div',value,cls))
 out.scrollTop=out.scrollHeight
 el('shellBranch').textContent=proj.repo?.HEAD?'main':'本地 Git'
 el('cmd').placeholder='在 '+term.cwd+' 执行命令'
}
const helpText='本机 Bash 兼容环境 · 仅挂载当前项目\nls / tree / cat / pwd / cd / grep / sed / awk / jq / wc\n可使用管道、重定向及常用文本命令。\n\ngit init · git status · git add .\ngit commit -m "说明" · git log · git diff [--cached]\n\n项目内写入会创建可恢复版本。只保留 /work 内支持的文本文件，不保留空目录或环境变量。每次运行最长 12 秒。无网络、系统 Shell、Node 或 Python。'
function gitMenu(){
 const body=panel('本地 Git'),stack=element('div','','stack')
 const issue=cmd=>{dismiss();tab('shell');return runCommand(cmd)}
 if(proj.repo?.HEAD){
  for(const [name,cmd] of [['查看状态','git status'],['查看改动','git diff'],['暂存全部','git add .'],['暂存差异','git diff --cached'],['提交记录','git log --oneline']])
   stack.append(button(name,()=>issue(cmd)))
  stack.append(button('提交已暂存文件',()=>askName('提交说明','',msg=>issue("git commit -m '"+msg.replaceAll("'","'\\''")+"'")),'primary'))
  stack.append(button('导出含 Git 历史的 ZIP',async()=>{
   const html=repositoryZip(proj.files,proj.repo)
   if(html.length>4000000)throw Error('仓库过大，请单独导出源码。')
   const result=await native('saveCopy',{format:'zip',html,destination:'picker',stem:'PocketLab-git-'+Date.now()})
   if(result==='saved'){dismiss();toast('已导出仓库')}
  }))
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
 const disabled=Array.from(document.querySelectorAll('header button,#tabs button,#shell button:not(#abortCmd),#cmd'))
 disabled.forEach(n=>n.disabled=true)
 el('abortCmd').hidden=false;el('execCmd').hidden=true
 try{
  await flush()
  commandTask.signal.throwIfAborted()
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
    await commitProject({files:result.files,repo:result.repo},count?'终端编辑':'')
    if(count)term.lines.push(['已更新 '+count+' 个文件','dim'])
   }
   term.cwd=result.cwd
  }else term.lines.push(['退出码 '+result.code+' · 命令失败，项目改动已放弃。','warn'])
 }catch(e){term.lines.push([commandTask.signal.aborted?'已停止，文件保持不变。':text(e),'warn'])}
 finally{
  term.lines=term.lines.slice(-80)
  commandTask=null;disabled.forEach(n=>n.disabled=false)
  el('abortCmd').hidden=true;el('execCmd').hidden=false;showTerm()
 }
}
function setupUI(){
 document.addEventListener('visibilitychange',()=>{
  if(document.hidden&&dirty&&db&&!task&&!commandTask)flush().catch(report)
 })
 const viewport=window.visualViewport
 if(viewport){
  const resize=()=>{
   if(viewport.scale!==1)return
   const keyboard=innerHeight-viewport.height>110
   el('app').style.height=keyboard?viewport.height+'px':''
   el('app').style.transform=keyboard&&viewport.offsetTop?'translateY('+viewport.offsetTop+'px)':''
   document.body.classList.toggle('typing',keyboard)
  }
  viewport.addEventListener('resize',resize)
  viewport.addEventListener('scroll',resize)
 }
 for(const id of ['allProject','heroName','manageApps'])bind(id,projects)
 bind('global',globalSearch);bind('newBtn',newProject)
 bind('quickChat',()=>tab('chat'));bind('quickPreview',()=>tab('preview'))
 bind('allFiles',()=>tab('files'));bind('backEdit',()=>tab('files'))
 bind('editAI',()=>{tab('chat');el('prompt').value='请检查 '+path+'，';el('prompt').focus()})
 bind('threads',threads);bind('openThreads',threads);bind('newThread',()=>chooseThread(null))
 bind('mode',setMode);bind('skills',()=>skills());bind('skillPick',()=>skills(true))
 bind('providers',providers)
 bind('config',()=>prefs.all().length?providers():prefs.edit())
 bind('appearance',appearance)
 for(const k of ['buzz','review'])bind(k,()=>{db.options[k]=!db.options[k];changed();mine()})
 bind('about',()=>{
  const body=panel('PocketLab · 0.4.0')
  for(const line of ['所有项目和对话保存在此设备。卸载前请导出项目。','请求模型会发送当前项目文件、最近六条对话和选中技能。HTTP 会明文传输密钥和内容。仅使用可信网关。','终端使用 just-bash、isomorphic-git。只保留项目文本和本地 Git 对象。命令历史仅当前启动有效。','预览运行本地 HTML、CSS 和普通 JS。请勿运行不可信项目。每个项目最多 48 个文件。','使用 ZCode 回合及补丁模块、CodeMirror 和 Lucide。许可说明随包提供。'])body.append(element('p',line))
 })
 for(const [id,txt] of [['explain','概述这个项目的结构和运行方式。'],['mobile','为当前项目优化触屏操作，适配手机竖屏和横屏。'],['checkCode','审查当前项目，列出风险和可以复现的测试步骤。']])
 bind(id,()=>{proj.mode=id==='mobile'?'agent':'ask';updateAgent();el('prompt').value=txt;el('prompt').focus()})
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
