const {test}=require('node:test')
const assert=require('node:assert/strict')
const {readFileSync}=require('node:fs')
const {resolve}=require('node:path')
const {createContext,runInContext,runInNewContext,runInThisContext}=require('node:vm')
const {buildSync,transformSync}=require('esbuild')

const source=name=>readFileSync('Device/'+name,'utf8')
function bundle(entry){
 const {outputFiles}=buildSync({
  entryPoints:['Device/'+entry],bundle:true,write:false,format:'cjs',platform:'browser',
  alias:{'@zcode/contracts':resolve('legacy/Engine/contracts.js'),'node:zlib':resolve('Device/zlib.js')}
 })
 // Isolate the shell bundle's global Buffer assignment.
 const mod={exports:{}}
 runInThisContext('(function(module,globalThis){'+outputFiles[0].text+'\n})')(mod,Object.create(globalThis))
 return mod.exports
}
const project=bundle('project.js')
const {agent,listProjectFiles,grepProjectFiles,diagnoseProject}=project
const {execute:shell}=bundle('shell.js')
const files=Object.freeze({'src/A.JS':'// 你好\r\nlet A=1','index.html':'<html>A</html>'})
function reply(calls,round=0){
 const message=calls?{tool_calls:calls.map(([name,args={}],i)=>({
  id:round+'-'+i,type:'function',function:{name,arguments:JSON.stringify(args)}
 }))}:{content:'done'}
 return JSON.stringify({choices:[{message}]})
}
function run(rounds,requests=[]){
 return agent({project:{id:'test',files,chat:[]},model:'mock',prompt:'测试',progress(){},
  signal:new AbortController().signal,ask:body=>{
   const n=requests.length
   requests.push(JSON.parse(body))
   return reply(rounds[n],n)
  }})
}
const write=(path,content)=>['write_file',{path,content}]

test('list_files sorts, counts UTF-8 bytes separately from characters and preserves inputs',()=>{
 assert.deepEqual(listProjectFiles(files),{totalFiles:2,totalChars:files['src/A.JS'].length+14,files:[
  {path:'index.html',lines:1,bytes:14,ext:'html'},
  {path:'src/A.JS',lines:2,bytes:Buffer.byteLength(files['src/A.JS']),ext:'js'}
 ]})
 assert.deepEqual(listProjectFiles({}),{totalFiles:0,totalChars:0,files:[]})
})
test('grep_files is literal and case insensitive, filters paths and bounds rows and excerpts',()=>{
 const line='ABC[.*'+'x'.repeat(300)
 const input=Object.freeze({'a.txt':'abc[.*','src/b.js':'zero\r\n'+Array(61).fill(line).join('\n')})
 const report=grepProjectFiles(input,'aBc[.*','src/')
 assert.equal(report.totalMatches,61)
 assert.equal(report.matches.length,60)
 assert.equal(report.truncated,true)
 assert.deepEqual(report.matches[0],{file:'src/b.js',line:2,text:line.slice(0,200)})
 assert.equal(report.matches.at(-1).line,61)
 assert.equal(grepProjectFiles(input,'[.*').totalMatches,62)
 assert.deepEqual(grepProjectFiles(files,'?'),{pattern:'?',pathPrefix:'',matches:[],totalMatches:0,truncated:false})
 assert.throws(()=>grepProjectFiles(files,''),/搜索/)
 assert.throws(()=>grepProjectFiles(files,'a'.repeat(1025)),/搜索/)
})
test('Agent exposes seven schemas and returns read-only JSON and logs',async()=>{
 const requests=[]
 const result=await run([[['list_files'],['grep_files',{pattern:'LET',path_prefix:'src/'}],['grep_files',{pattern:'a'}]]],requests)
 const tools=requests[0].tools.map(t=>t.function)
 assert.deepEqual(tools.map(t=>t.name),['write_html','write_file','apply_patch','read_file','diagnose_project','list_files','grep_files'])
 assert.deepEqual(tools[5].parameters.required,[])
 assert.deepEqual(tools[6].parameters.required,['pattern'])
 assert.equal(tools[6].parameters.properties.path_prefix.type,'string')
 for(const {name} of tools)assert.ok(requests[0].messages[0].content.includes(name))
 assert.deepEqual(requests[1].messages.slice(-3).map(m=>JSON.parse(m.content)),[
  listProjectFiles(files),grepProjectFiles(files,'LET','src/'),grepProjectFiles(files,'a')
 ])
 assert.deepEqual(result.log,['列出文件（2 个）','搜索代码（命中 1 处）','搜索代码（命中 2 处）'])
 assert.deepEqual(result.files,files)
 await assert.rejects(run([[['grep_files',{}]]]),/搜索/)
})

test('classic scripts and JSON are checked on diagnosis and writes regardless of extension case',async()=>{
 for(const [path,contents] of [
  ['APP.JS',['return 42','if(true){return 1}','class C { static { return 0 } }','import x from "./x.js"','export default 1','const x=;']],
  ['DATA.JSON',['{"x":}', '{"x":1,}']]
 ]){
  for(const content of contents){
   const report=diagnoseProject({...files,[path]:'\n'+content})
   assert.equal(report.issues[0]?.line,2,content)
   await assert.rejects(run([[write(path,content)]]),/语法错误/,content)
  }
 }
 const good='function f(){if(1)return 1} const g=()=>{return f()}; class A{m(){return g()}}; const o={get x(){return 2}}'
 assert.equal((await run([[write('APP.JS',good),write('DATA.JSON','{}')]])).files['APP.JS'],good)
 await assert.rejects(run([[['apply_patch',{patch:'*** Begin Patch\n*** Add File: BAD.JS\n+return 0\n*** End Patch'}]]]),/语法错误/)
})
test('host CSP contains no unsafe-eval, preview remains sandboxed',()=>{
 assert.doesNotMatch(source('project.js'),/new\s+Function\s*\(|\beval\s*\(/)
 assert.match(source('studio.template.html'),/Content-Security-Policy/)
 assert.doesNotMatch(source('studio.template.html'),/unsafe-eval/)
 assert.match(source('studio.js'),/frame.sandbox='allow-scripts'/)
})
test('failed tool round rolls back all staged writes, later reads see only committed files',async()=>{
 const requests=[]
 const result=await run([
  [write('prior.txt','ok')],
  [write('index.html','<html>temporary</html>'),['read_file',{path:'index.html'}],write('x.js','return 1'),write('leak.txt','lost')],
  [['read_file',{path:'index.html'}],['list_files']],
  [write('x.js','const ok=1')]
 ],requests)
 const staged=requests[2].messages.slice(-4)
 assert.match(staged[0].content,/回滚/)
 assert.match(staged[1].content,/temporary/)
 assert.match(staged[3].content,/回滚/)
 assert.equal(requests[3].messages.at(-2).content,files['index.html'])
 assert.equal(JSON.parse(requests[3].messages.at(-1).content).totalFiles,3)
 assert.deepEqual(result.files,{...files,'prior.txt':'ok','x.js':'const ok=1'})
})
test('read-only success and net-zero writes cannot clear an unresolved failure',async()=>{
 const failed=[write('x.js','return 1'),write('lost.txt','lost')]
 for(const calls of [
  [['list_files']],[['read_file',{path:'index.html'}]],[['grep_files',{pattern:'A'}]],[['diagnose_project']],
  [write('index.html',files['index.html'])],
  [write('index.html','<html>temporary</html>'),write('index.html',files['index.html'])]
 ])await assert.rejects(run([failed,calls]),/x\.js.*语法错误/)
})

test('Worker is never started after abort, and every error path cleans up synchronously',async()=>{
 const mod={exports:{}}
 let started=0,terminated=0,timers=0,action
 class Worker{
  constructor(){started++}
  postMessage(){action(this)}
  terminate(){terminated++}
 }
 runInNewContext(transformSync(source('terminal.js'),{format:'cjs'}).code,{
  module:mod,URL,Blob,Worker,SHELL_CODE:'',setTimeout(){timers++;return 1},clearTimeout(){timers--}
 })
 const execute=signal=>mod.exports.execute('pwd',{files},'/work',signal)
 await assert.rejects(execute(AbortSignal.abort()),/已停止/)
 assert.equal(started,0)
 for(const [post,pattern] of [
  [()=>{throw Error('clone failed')},/clone failed/],
  [w=>w.onmessageerror(),/终端消息/],
  [w=>w.onmessage({data:null}),/数据无效/],
  [w=>w.onmessage({data:{}}),/数据无效/],
  [w=>w.onerror({message:'broken'}),/broken/],
  [()=>{},/已停止/]
 ]){
  action=post
  const ctrl=new AbortController()
  const pending=execute(ctrl.signal)
  if(pattern.source==='已停止')ctrl.abort()
  assert.equal(timers,0)
  assert.equal(terminated,started)
  await assert.rejects(pending,pattern)
  ctrl.abort()
  assert.equal(terminated,started)
 }
})

test('Git checks every relative path and caps the combined decoded repository',async()=>{
 for(const key of ['','../x','x/../y','x/./y','/refs','a\\b','bad\0x','//','a//b','refs/']){
  const result=await shell({cmd:'git init',files,repo:{[key]:'YQ=='}})
  assert.notEqual(result.code,0,key)
  assert.match(result.stderr,/仓库路径/)
 }
 const big=Buffer.alloc(2000001).toString('base64')
 const result=await shell({cmd:'git init',files,repo:{a:big,b:big}})
 assert.notEqual(result.code,0)
 assert.match(result.stderr,/仓库过大/)
})
test('shell constrains cwd, omits .git and validates snapshot paths',async()=>{
 for(const cwd of ['/', '/work2','/work/../etc','/work/src/..','/tmp','/work/..hidden',null]){
  const result=await shell({cmd:'pwd',files,cwd})
  assert.equal(result.stdout.trim(),'/work')
 }
 assert.equal((await shell({cmd:'cd /',files})).cwd,'/work')
 assert.equal((await shell({cmd:'pwd',files,cwd:'/work/src'})).cwd,'/work/src')
 const r=await shell({cmd:'mkdir -p .git src/.git && echo hidden > .git/a.txt && echo hidden > src/.git/b.js',files})
 assert.equal(r.code,0)
 assert.deepEqual(r.files,files)
 for(const name of ['.hidden.txt','bad..name.txt','bad?.txt','x.exe','bad\\file.txt']){
  await assert.rejects(shell({cmd:"echo hi > '"+name+"'",files}),/有效/)
 }
 const failed=await shell({cmd:'echo bad > invalid.exe; echo original >&2; exit 5',files})
 assert.equal(failed.code,5)
 assert.match(failed.stderr,/original/)
})

// Run the real UI handlers with an in-memory DOM and a controllable native bridge.
async function studio({store,ask,execute}={}){
 const controls=new Map(),listeners={},calls=[]
 const node=()=>({style:{},lastChild:{},classList:{toggle(){}},querySelector:()=>({}),
  append(){},replaceChildren(){},addEventListener(){},close(){}})
 const el=id=>{
  if(!controls.has(id))controls.set(id,node())
  return controls.get(id)
 }
 const document={hidden:true,documentElement:{...node(),dataset:{}},createElement:node,createTextNode:node,
  getElementById:el,querySelectorAll:()=>[],addEventListener(type,fn){(listeners[type]??=[]).push(fn)}}
 const saved={active:'p',projects:[{id:'p',name:'P',files,versions:[],chat:[],threadId:'t',updated:1}],options:{review:false}}
 const bridge={async postMessage(m){
  calls.push(m)
  if(m.op==='loadWorkspace')return JSON.stringify(saved)
  if(m.op==='storeWorkspace')return store(m.value)
  if(m.op==='ask')return ask?ask(m):reply(JSON.parse(m.body).messages.at(-1).role==='tool'?null:[write('new.txt','hi')])
  return 'ok'
 }}
 const imports={'@lezer/javascript':require('@lezer/javascript'),'./project.js':project,'./terminal.js':{execute},'./editor.js':{},'./settings.js':{settings:()=>({load(){}})}}
 const ctx={module:{exports:{}},require:name=>imports[name],Blob,AbortController,document,
  window:{addEventListener(){},webkit:{messageHandlers:{studio:bridge}}},matchMedia:node,setTimeout(){},clearTimeout(){}}
 const code=source('studio.js')+`
 export {run,runCommand,flush,changed,el,getTerm,instrumentation,previewCommand}
 export const state=()=>({db,proj,lastChange,dirty})
 export const markEdit=()=>lastChange=123
 `
 runInNewContext(transformSync(code,{format:'cjs'}).code,ctx,{contextCodeGeneration:{strings:false}})
 await new Promise(resolve=>setImmediate(resolve))
 assert.equal(listeners.visibilitychange.length,1)
 const api=ctx.module.exports
 api.markEdit()
 return {...api,calls,hide:listeners.visibilitychange[0],start:()=>api.run('test',{model:'mock'},'')}
}

for(const kind of ['AI','terminal'])test(kind+' commits only after native success, including visibility changes and retry',{timeout:3000},async()=>{
 let notify
 const app=await studio({
  store:value=>new Promise((resolve,reject)=>notify({value,resolve,reject})),
  execute:async()=>({files:{...files,'new.txt':'hi'},repo:{HEAD:'aGk='},code:0,cwd:'/work'})
 })
 const before=app.state(),initial=JSON.stringify(before)
 assert.equal(before.dirty,false)
 for(const succeed of [false,true]){
  const stored=new Promise(resolve=>notify=resolve)
  const pending=kind==='AI'?app.start():app.runCommand('echo hi > new.txt')
  const {value,resolve,reject}=await stored
  assert.equal(app.el(kind==='AI'?'stop':'abortCmd').hidden,true)
  const next=JSON.parse(value).projects[0]
  assert.equal(next.files['new.txt'],'hi')
  assert.equal(next.versions.length,1)
  assert.deepEqual(next.versions[0].files,files)
  if(kind==='AI')assert.equal(next.chat.length,2)
  else assert.equal(next.repo.HEAD,'aGk=')
  app.hide()
  assert.equal(JSON.stringify(app.state()),initial)
  if(succeed)resolve('saved')
  else reject(Error('store failed'))
  await pending
  app.hide()
  await app.flush()
  assert.equal(app.calls.filter(m=>m.op==='storeWorkspace').length,succeed?2:1)
  if(succeed){
   const {db,proj,lastChange}=app.state()
   assert.equal(JSON.stringify(db),value)
   assert.equal(db.projects[0],proj)
   assert.equal(lastChange,0)
  }else{
   assert.equal(app.state().proj,before.proj)
   assert.equal(JSON.stringify(app.state()),initial)
  }
 }
})
test('AI cancellation carries the current ID and the next run gets a larger ID',async()=>{
 const app=await studio({ask:()=>new Promise(()=>{})})
 for(let i=0;i<2;i++){
  const running=app.start()
  await new Promise(resolve=>setImmediate(resolve))
  await app.el('stop').onclick()
  await running
 }
 const messages=app.calls.filter(m=>['ask','cancel'].includes(m.op))
 assert.deepEqual(messages.map(m=>m.op),['ask','cancel','ask','cancel'])
 assert.ok(+messages[0].requestId<+messages[2].requestId)
 for(const i of [0,2])assert.equal(messages[i].requestId,messages[i+1].requestId)
 assert.equal(app.calls.some(m=>m.op==='storeWorkspace'),false)
})
test('terminal stops during flush or immediately after execute, and failed exits retain stderr',{timeout:3000},async()=>{
 for(const phase of ['flush','execute','failure']){
  let finish,invocations=0
  const app=await studio({
   store:()=>new Promise(resolve=>finish=resolve),
   execute:async()=>{
    invocations++
    if(phase==='execute')await app.el('abortCmd').onclick()
    return {files:{},code:phase==='failure'?9:0,stderr:'original stderr'}
   }
  })
  if(phase==='flush')app.changed()
  const command=app.runCommand('test')
  if(phase==='flush'){
   app.hide()
   await app.el('abortCmd').onclick()
   finish('saved')
  }
  await command
  assert.equal(invocations,phase==='flush'?0:1)
  const log=app.getTerm().lines.flat().join(' ')
  assert.match(log,phase==='failure'?/original stderr.*退出码 9/:/已停止/)
  assert.doesNotMatch(log,/需要保留/)
  assert.equal(app.calls.filter(m=>m.op==='storeWorkspace').length,phase==='flush'?1:0)
 }
})

test('preview REPL handles expressions and statements with dynamic compilation disabled',async()=>{
 const {instrumentation,previewCommand}=await studio()
 const events={},logs=[],parent={postMessage:m=>logs.push(m.msg)}
 const frame=createContext({
  parent,console:{},addEventListener:(name,fn)=>events[name]=fn,
  document:{createElement:()=>({remove(){}}),head:{append:s=>runInContext(s.textContent,frame)}}
 },{codeGeneration:{strings:false}})
 runInContext('('+instrumentation.toString()+')()',frame)
 const send=(source,cmd)=>events.message({source,data:{command:previewCommand(cmd)}})
 send({},'console.log("ignored")')
 send(parent,'21*2')
 send(parent,'let x=5; x*2; // answer')
 send(parent,'Promise.resolve(x+1)')
 await new Promise(resolve=>setImmediate(resolve))
 assert.deepEqual(logs,['42','10','6'])
})
