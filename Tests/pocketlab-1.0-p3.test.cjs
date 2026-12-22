const test=require('node:test')
const assert=require('node:assert/strict')
const {readFileSync}=require('node:fs')
const {resolve}=require('node:path')
const {runInNewContext}=require('node:vm')
const {buildSync,transformSync}=require('esbuild')
const {Element,templateElement,htmlTree}=require('./support/studio-dom.cjs')
const source=name=>readFileSync('Device/'+name,'utf8')
const bundle=name=>buildSync({entryPoints:['Device/'+name],bundle:true,write:false,format:'cjs',
 alias:{'@zcode/contracts':resolve('legacy/Engine/contracts.js')}}).outputFiles[0].text
const projectCode=bundle('project.js'),bridgeCode=bundle('ios-bridge.js'),settingsCode=bundle('settings.js')
const studioCode=transformSync(source('studio.js')+'\nexport {tab,openPath,persist,runCommand,nativeGit};export const current=()=>proj',{format:'cjs'}).code
const tick=()=>new Promise(resolve=>setImmediate(resolve))
Object.assign(Element.prototype,{focus(){},select(){},getBoundingClientRect(){return {x:0,y:0,width:300,height:500}}})
class Observer{observe(){} disconnect(){}}
async function ui(files={'main.ts':'const n=1'}){
 const map=new Map(),root=templateElement(htmlTree.topNode.getChild('Element'),map)
 const el=id=>map.get(id),calls=[],editors=[],mock={files,calls,el,editors}
 const app={id:'one',name:'Published',projectId:'p',entry:'index.html',publishedAt:1}
 let connection='disconnected'
 async function postMessage(m){
  calls.push(structuredClone(m))
  const emit=(type,payload)=>window.PocketLabTransport.receive({requestId:m.requestId,channel:'agent',sid:m.sid,event:{type,payload}})
  switch(m.op){
   case 'loadWorkspace':return {schema:2,projects:[{id:'p',name:'Test',updated:1}],activeProjectId:'p'}
   case 'loadProfile':return {profiles:[{profileId:'profile',address:'https://gateway.invalid/v1',model:'fixture'}]}
   case 'fs.list':if(mock.failRefresh)throw Error('refresh failed');return {files:Object.entries(files).map(([path,s])=>({path,size:Buffer.byteLength(s),type:'file'}))}
   case 'fs.read':{
    let data=Buffer.from(files[m.path])
    if(m.range){
     const [,a,b]=m.range.match(/^bytes=(\d+)-(\d+)$/)
     data=data.subarray(+a,+b+1)
    }
    return {dataB64:data.toString('base64')}
   }
   case 'fs.delete':delete files[m.path];return {}
   case 'fs.write':
    if(mock.failWrite&&mock.failWrite===m.path)throw Error('write failed')
    if(m.abort)return {ok:true}
    if(m.dataB64){
     mock.abortUpload?.()
     return {uploadId:'up',offset:(m.offset||0)+Buffer.from(m.dataB64,'base64').length}
    }
    files[m.path]=m.content;return {}
   case 'agent.create':case 'agent.resume':return {sid:'session'}
   case 'agent.turn':return mock.turn(emit)
   case 'agent.permission':if(m.decision==='allow')files['main.ts']='changed';return {}
   case 'agent.skills':return {skills:[{name:'project-skill',description:'workspace'},{name:'official-skill'}]}
   case 'agent.subagents':return {running:[{description:'Explore',status:'running'}],ended:{items:[],total:0}}
   case 'agent.mcp':
    if(m.action)connection=m.action==='connect'?'connected':'disconnected'
    return {servers:{demo:{status:connection}}}
   case 'snapshots.create':return {snapshotId:'snap'}
   case 'list':return {sessions:[]}
   case 'create':return {sid:'term'}
   case 'run':
    window.PocketLabTransport.receive({channel:'terminal',requestId:m.requestId,event:{type:'listening',port:3456}})
    return new Promise(resolve=>mock.end=()=>resolve({exitCode:0,cwd:'/'}))
   case 'git.run':if(mock.failGit)throw Error('failed git');return {stdout:m.args[0]==='remote'?'https://git.invalid/org/test.git\n':'ok',exitCode:0}
   case 'miniapps.list':return {miniapps:[app]}
   case 'miniapps.create':case 'miniapps.publish':case 'miniapps.get':return app
   case 'saveCopy':return 'saved'
   default:return {}
  }
 }
 const bridge={postMessage}
 const window={webkit:{messageHandlers:{studio:bridge,engine:bridge,terminal:bridge}},addEventListener(){},dispatchEvent(){}}
 const document={documentElement:root,body:root,hidden:false,createElement:t=>new Element(t),
  createTextNode:textContent=>Object.assign(new Element('text'),{textContent}),
  querySelectorAll:q=>root.querySelectorAll(q),querySelector:()=>null,getElementById:el,addEventListener(){},removeEventListener(){}}
 const ctx={window,document,Blob,AbortController,structuredClone,crypto,URL,TextEncoder,TextDecoder,Uint8Array,atob,btoa,
  ResizeObserver:Observer,MutationObserver:Observer,CustomEvent,Option:Element,matchMedia:()=>new Element(),
  setTimeout(){},clearTimeout(){},setInterval(){},clearInterval(){},SAMPLE:'<html>demo</html>',REACT_RUNTIME:source('templates/react.min.js')}
 const load=code=>{
  const module={exports:{}}
  runInNewContext(code,{...ctx,module},{contextCodeGeneration:{strings:false}})
  return module.exports
 }
 load(bridgeCode)
 const modules={'./settings.js':load(settingsCode),'./project.js':load(projectCode),'./terminal.js':{},
  '@lezer/javascript':require('@lezer/javascript'),'./editor.js':{editor:(_,path,doc,change)=>{
   editors.push({path,doc,change});return {destroy(){},jump(){}}
  }}}
 ctx.require=name=>modules[name]
 const studio=load(studioCode)
 await tick()
 assert.equal(el('heroName').textContent,'Test',el('toast').textContent)
 const click=async label=>{
  const button=el('panelBody').querySelectorAll('button').find(b=>b.textContent.startsWith(label))
  assert.ok(button,label+' in '+el('panelBody').textContent)
  await button.onclick()
 }
 async function send(){
  studio.tab('chat');el('prompt').value='test'
  await el('run').onclick()
  assert.ok(el('check').open,el('toast').textContent)
  el('yes').onclick();await tick()
 }
 return Object.assign(mock,studio,{ios:window.PocketLabNative,click,send,ops:op=>calls.filter(m=>m.op===op)})
}

test('P3 guarded approval, rejection, refresh and stop while waiting for permission',async()=>{
 const u=await ui(),{el,ops}=u
 u.openPath('main.ts')
 assert.equal(u.current().mode,'core')
 u.turn=async emit=>{
  await emit('permission.request',{toolName:'Edit',input:{file_path:'main.ts'},requestId:'edit'})
  await emit('turn.completed',{response:'done'})
 }
 for(const [id,decision] of [['allowTool','allow'],['denyTool','deny'],['stopTool',null]]){
  if(!decision){
   const ask=u.turn
   u.turn=async emit=>{await ask(emit);return new Promise(()=>{})}
  }
  await u.send()
  assert.equal(el('permission').open,true)
  assert.match(el('permissionTarget').textContent,/main.ts/)
  el(id).onclick();await tick()
  assert.equal(el('permission').open,false)
  assert.equal(el('run').hidden,false)
  if(decision)assert.equal(ops('agent.permission').at(-1).decision,decision)
 }
 assert.equal(ops('agent.permission').length,2)
 assert.equal(ops('agent.cancel').length,1)
 assert.equal(ops('agent.create')[0].mode,'guarded')
 assert.equal(ops('snapshots.create').length,3)
 assert.ok(u.calls.indexOf(ops('snapshots.create')[0])<u.calls.indexOf(ops('agent.turn')[0]))
 u.tab('files');assert.equal(u.editors.at(-1).doc,'changed')
})
test('C10 rejected turn closes pending permission and never sends stale allow',async()=>{
 const u=await ui()
 let stale
 u.turn=async emit=>{
  void emit('permission.request',{toolName:'Write',input:{},requestId:'orphan'})
  await Promise.resolve()
  assert.equal(u.el('permission').open,true)
  stale=u.el('allowTool').onclick
  throw Error('turn rejected')
 }
 await u.send();await tick()
 assert.equal(u.el('permission').open,false)
 stale();await tick()
 assert.equal(u.ops('agent.permission').length,0)
})
test('C10 refresh failure preserves SSE and successful result',async()=>{
 const u=await ui()
 u.turn=async emit=>{
  u.failRefresh=true
  await emit('tool.updated',{toolName:'Write',toolCallId:'w',result:{success:true}})
  await emit('turn.completed',{response:'after refresh'})
 }
 await u.send();await tick()
 assert.equal(u.current().chat.at(-1).content,'after refresh')
})
test('C10 Git and refresh errors leave an interactive return button',async()=>{
 const u=await ui()
 u.failGit=u.failRefresh=true
 await u.nativeGit(['checkout','test'])
 assert.match(u.el('panelBody').textContent,/Git 操作失败/)
 assert.match(u.el('panelBody').textContent,/文件刷新失败/)
 assert.ok(u.el('panelBody').querySelectorAll('button').some(b=>b.textContent==='返回 Git'))
})

test('C10 partial save retries writes without deleting new terminal files',async()=>{
 const u=await ui({'main.ts':'old','removed.ts':'known'})
 const db={active:'p',projects:[{id:'p',files:{'main.ts':'new','bad.ts':'bad'}}]}
 u.failWrite='bad.ts'
 await assert.rejects(u.ios.save(db),/write failed/)
 u.files['main.ts']='changed on disk'
 u.files['terminal.ts']='external'
 u.failWrite=null
 await u.ios.save(db)
 assert.equal(u.files['main.ts'],'new')
 assert.equal(u.files['terminal.ts'],'external')
 assert.deepEqual(u.ops('fs.delete').map(m=>m.path),['removed.ts'])
 assert.equal(u.ops('workspaces.create').length,0)
})

test('P3 plan, official event sequence, collapsed thought, tool jumps, failure and child progress',async()=>{
 const u=await ui(),{el}=u
 u.tab('chat');await el('mode').onclick();await u.click('只读规划')
 u.turn=async emit=>{
  await emit('model.streaming',{kind:'reasoning_delta',delta:'inspect'})
  await emit('tool.updated',{kind:'scheduled',toolCallId:'r',toolName:'Read',input:{file_path:'/home/dsh/workspaces/p/main.ts'}})
  await emit('tool.updated',{kind:'started',toolCallId:'r',toolName:'Read'})
  await emit('tool.updated',{kind:'result',toolCallId:'r',result:{success:true}})
  await emit('tool.updated',{kind:'result',toolName:'Grep',toolCallId:'g',result:{success:false,content:'failed'}})
  await emit('subagent.started',{})
  await emit('model.streaming',{kind:'text_delta',delta:'ok'})
  await emit('turn.completed',{response:'ok'})
 }
 await u.send()
 assert.equal(u.ops('agent.create')[0].mode,'plan')
 const feed=el('feed')
 assert.equal(feed.querySelector('.reasoning').open,false)
 assert.match(feed.textContent,/inspect/)
 assert.equal(feed.byClass('tool-card').length,2)
 assert.match(feed.textContent,/failed/)
 assert.match(el('children').textContent,/1 运行/)
 await el('children').onclick();assert.match(el('panelBody').textContent,/Explore/)
 await feed.querySelector('.tool-target').onclick()
 assert.equal(u.editors.at(-1).path,'main.ts')
})
test('P3 project MCP preferences, create/resume, connection state and discovered skills',async()=>{
 const u=await ui(),{el,click,ops}=u
 await el('mcpMine').onclick();await click('添加服务器')
 const [name,address]=el('panelBody').querySelectorAll('input')
 name.value='demo';address.value='https://mcp.invalid/api'
 el('panelBody').querySelector('select').value='sse'
 await click('保存服务器')
 assert.equal(ops('storeWorkspace').at(-1).meta.preferences.servers.demo.type,'sse')
 u.turn=emit=>emit('turn.completed',{response:'done'})
 await u.send();await u.send()
 for(const op of ['agent.create','agent.resume'])assert.equal(ops(op)[0].servers.demo.url,address.value)
 await el('mcpChat').onclick();await click('连接');await click('断开');await click('删除')
 assert.deepEqual(ops('agent.mcp').map(m=>m.action).filter(Boolean),['connect','disconnect'])
 await el('skillPick').onclick()
 assert.match(el('panelBody').textContent,/official-skill/)
 assert.match(el('panelBody').textContent,/project-skill/)
})
test('P3 non-HTML edit, lazy range UTF-8, binary read-only, chunk offsets and abort cleanup',async()=>{
 const large='中'.repeat(400000)
 const u=await ui({'main.ts':'ok','large.js':large,'photo.png':'binary'})
 assert.deepEqual(u.ops('fs.read').map(m=>m.path),['main.ts'])
 u.tab('files');u.editors.at(-1).change('updated');await u.persist()
 assert.equal(u.files['main.ts'],'updated')
 u.openPath('photo.png');assert.match(u.el('editor').textContent,/只读/)
 u.openPath('large.js');await tick()
 assert.equal(u.editors.at(-1).doc===large,true)
 u.editors.at(-1).change(large+'!');await u.persist()
 const blocks=u.ops('fs.write').filter(m=>m.dataB64)
 assert.deepEqual(blocks.map(m=>m.final),[false,true])
 assert.equal(blocks[1].uploadId,'up');assert.equal(blocks[1].offset,1048576)
 assert.equal(Buffer.concat(blocks.map(m=>Buffer.from(m.dataB64,'base64'))).toString()===large+'!',true)
 const controller=new AbortController()
 u.abortUpload=()=>controller.abort()
 await assert.rejects(u.ios.fsWriteChunked('p','big.js',large,controller.signal),{name:'AbortError'})
 assert.equal(u.ops('fs.write').at(-1).abort,true)
})
test('P3 terminal preview is usable before the server exits',async()=>{
 const u=await ui()
 u.tab('shell')
 const pending=u.runCommand('node server.js');await tick()
 assert.equal(u.el('devPreview').hidden,false)
 await u.el('devPreview').onclick();await tick()
 assert.equal(u.ops('previewOpen')[0].devPort,3456)
 await u.el('backEdit').onclick()
 u.end();await pending
 assert.equal(u.el('devPreview').hidden,true)
})
test('P3 HTTPS origin credentials used once, cleared on submit and cancel',async()=>{
 const u=await ui(),{el}=u
 for(const button of ['gitSubmit','gitCancel']){
  await el('gitBtn').onclick();await u.click('push')
  el('gitBranch').value='main';el('gitUser').value='fixture';el('gitPassword').value='mock-only'
  el(button).onclick()
  for(const id of ['gitURL','gitBranch','gitUser','gitPassword'])assert.equal(el(id).value,'')
  await tick()
 }
 const sent=u.calls.filter(m=>JSON.stringify(m).includes('mock-only'))
 assert.equal(sent.length,1)
 assert.equal(sent[0].op,'git.run')
 assert.deepEqual(sent[0].credentials,{username:'fixture',password:'mock-only',origin:'https://git.invalid'})
 assert.deepEqual(sent[0].args,['push','origin','main'])
})
test('P3 MiniApp manager opens, publishes, exports frozen HTML and ZIP, deletes',async()=>{
 const u=await ui({'index.html':'<html></html>'}),{el,click,ops}=u
 await el('manageApps').onclick();await click('打开');await tick()
 assert.equal(ops('previewOpen')[0].miniappId,'one')
 u.tab('desk');await el('manageApps').onclick()
 await click('发布新版本');await click('确认')
 assert.equal(ops('miniapps.publish')[0].snapshotId,'snap')
 await click('导出 HTML');await click('导出 ZIP')
 assert.deepEqual(ops('saveCopy').map(m=>[m.format,m.miniappId]),[['html','one'],['zip','one']])
 await click('删除');await click('确认')
 assert.equal(ops('miniapps.delete')[0].id,'one')
})
test('P3 synchronized 1.0 WebUI has complete offline CSP and CI stages',async()=>{
 const {buildStudioHtml}=await import('../Device/ui-build.mjs')
 const {html:page,notices}=await buildStudioHtml({ios:true})
 for(const dir of ['dist/device','ios/PocketLab/Resources/WebUI']){
  for(const [name,content] of [['studio.html',page],['Components.txt',notices]]){
   assert.ok(Buffer.from(content).equals(readFileSync(resolve(dir,name))),dir+'/'+name+' is stale')
  }
 }
 assert.ok(page.includes('v1.0.0')&&!page.includes('unsafe-eval'))
 const csp=page.match(/Content-Security-Policy" content="([^"]+)"/)[1]
 for(const rule of ["default-src 'none'","script-src 'unsafe-inline'","style-src 'unsafe-inline'","connect-src 'none'","img-src data: blob:","frame-src 'self' about:","worker-src blob:","base-uri 'none'","form-action 'none'"])assert.ok(csp.includes(rule))
 const ci=readFileSync('.github/workflows/build-ipa.yml','utf8')
 for(const cmd of ['npm test','node --test engine/test/*.test.mjs','node scripts/sync-webui.mjs','bash scripts/build-engine.sh --installed','xcodegen generate','xcodebuild -project','bash scripts/package-ipa.sh'])assert.ok(ci.includes(cmd))
})

test('P3 empty project and all four launch templates start in Core with local files',async()=>{
 const u=await ui({})
 u.tab('files')
 assert.match(u.el('editor').textContent,/项目为空/)
 for(const [label,entry] of [['空白网页','index.html'],['React MiniApp','react.min.js'],['Node.js','server.js'],['星尘巡游','index.html']]){
  await u.el('newBtn').onclick()
  await u.click(label);await u.click('确定')
  assert.equal(u.current().mode,'core')
  assert.ok(u.current().files[entry],label)
  if(label==='Node.js')assert.equal(u.current().files['index.html'],undefined)
  if(label==='React MiniApp'){
   const window={}
   runInNewContext(u.current().files[entry],{window},{contextCodeGeneration:{strings:false}})
   assert.equal(typeof window.createRoot,'function')
   assert.equal(typeof window.React.useState,'function')
  }
 }
})
