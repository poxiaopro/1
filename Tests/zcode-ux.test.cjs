const {test}=require('node:test')
const assert=require('node:assert/strict')
const {readFileSync}=require('node:fs')
const {resolve}=require('node:path')
const {Script,runInNewContext,runInThisContext}=require('node:vm')
const {buildSync,transformSync}=require('esbuild')

const source=name=>readFileSync('Device/'+name,'utf8')
const mod={exports:{}}
const build=buildSync({entryPoints:['Device/project.js'],platform:'browser',format:'cjs',bundle:true,write:false,
 alias:{'@zcode/contracts':resolve('legacy/Engine/contracts.js')}})
runInThisContext('(function(module){'+build.outputFiles[0].text+'\n})')(mod)
const api=mod.exports
const {agent,diagnoseProject,reviewSelection,applyReview,normalizeWorkspace,fingerprint,recordRelease,
 createPublishedSnapshot,deletePublishedSnapshot,serializeWorkspace}=api
const files={'index.html':'<html></html>','a.js':'let n=1;\nn++;'}
const project={id:'p',name:'Demo',files,chat:[],versions:[],updated:1}
const call=(name,args,i=0)=>({id:'id'+i,type:'function',function:{name,arguments:JSON.stringify(args)}})
const reply=message=>JSON.stringify({choices:[{message}]})
const tools=(...items)=>reply({tool_calls:items.map(([name,args={}],i)=>call(name,args,i))})
const write=(path,content)=>['write_file',{path,content}]
const run=(ask,options={})=>agent({model:'mock',project,prompt:'task',ask,signal:new AbortController().signal,...options})

test('classic script contexts distinguish identifiers, functions, methods, labels and loop scopes',async()=>{
 const valid=['await(1)','await(1).then(foo)','await (1,2)','function f(){await(1)}','async function f(){await fn();for await(const x of xs){break}}',
  'for(;;){continue;break}','switch(a){case 1:break}', 'here: {break here}',
  'function f(){outer: while(1){continue outer} return new.target}',
  'function* f(){yield;yield* a}', 'class C extends B{constructor(){super()} m(){return ()=>super.x} *f(){yield 1}}',
  'const o={async f(){await x},*g(){yield 3},m(){return super.x}}','async()=>await foo()',
  'var yield=(x)=>x; yield(1);','function f(){yield(1)}','yield;']
 const invalid=['break','continue','yield 2','new.target','super.x','super()','await foo()','for await(let x of xs){}',
  'function f(){await x}', 'async function f(){function g(){await foo()}}','while(1){function g(){break}}',
  'class C {static {return 1}}','()=>new.target','switch(a){case 1:continue}']
 for(const s of valid)assert.deepEqual(diagnoseProject({...files,'a.js':s}).issues,[],s)
 for(const s of invalid)assert.equal(diagnoseProject({...files,'a.js':'\n'+s}).issues[0]?.line,2,s)
 let n=0
 assert.equal((await run(()=>n++?reply({content:'ok'}):tools(write('a.js','await(1)')))).files['a.js'],'await(1)')
})

test('classic await, super and new.target agree with vm.Script in their enclosing scopes',()=>{
 const cases=[
  'await["x"]','await + 1','await\nfoo()','await(1)','await()','await.foo()','await = 1',
  'function f(){await["x"];await + 1;await\nfoo();await(1)}','function f(){await foo()}',
  'await value','for await(const x of xs){}','function f(){for await(const x of xs){}}',
  'async function f(){await()}','async function f(){await.foo()}','async function f(){await = 1}',
  'async function f(){await(1);await foo();for await(const x of xs){}}',
  'async function f(){function g(){await()}}','async()=>await()','const o={async m(){await.foo()}}',
  'async function await(){}','async function f(x=await 1){}','async function f(){const o={await}}',
  'async function f(){class C{[await x](){}}}','async function f(){const o={await:1}}',
  'class C{static{super.x}}','class C{static{new.target}}','class C{static{super[x]}}',
  'class C{m(){super()}}','const o={m(){super()}}','class C{constructor(){super()}}',
  'class C extends B{x=super()}','class C extends B{static{super()}}','class C extends B{m(){super()}}',
  'class C extends B{constructor(){super()}}','class C extends B{constructor(){(()=>super())()}}',
  'class C extends B{constructor(){function g(){super()}}}','class C extends B{static constructor(){super()}}',
  'class C extends B{["constructor"](){super()}}','class C extends B{"constructor"(){super()}}',
  'class C extends B{async constructor(){super()}}','class C extends B{*constructor(){super()}}',
  'class C extends B{constructor(){super?.()}}','class C{m(){super?.x}}','class C{m(){x[super]}}',
  'class C{m(){super.x();super[x]}}','const o={m(){super.x;super[x]()}}',
  'class C{x=super.x;y=super[x];static z=super.x}','class C{static{function g(){super.x}}}',
  'var yield=(x)=>x; yield(1);','function f(){yield(1)}','yield;','yield 2',
  'async function f(){await: {break await}}','function f(){await: {break await}}',
  'class C extends B{"constr\\u0075ctor"(){super()}}','class C extends B{\'constr\\u0075ctor\'(){super()}}',
  'function* f(){var yield=1}','class C{m(){yield(1)}}','function* f(){const x=yield;return yield}'
 ]
 for(const code of cases){
  let valid=true
  try{new Script(code)}catch(e){assert.ok(e instanceof SyntaxError);valid=false}
  const {issues}=diagnoseProject({...files,'a.js':'\n'+code})
  assert.equal(issues.length===0,valid,code)
  if(!valid)assert.equal(issues[0]?.line,2,code)
 }
})

test('rollback annotates only reads following a staged write and exposes trace targets',async()=>{
 const events=[],requests=[]
 const responses=[tools(['list_files'],write('staged.txt','A\nneedle'),['read_file',{path:'staged.txt'}],['list_files'],
  ['grep_files',{pattern:'needle'}],['diagnose_project'],write('bad.js','return 1')),
  tools(write('fixed.txt','ok')),reply({content:'done'})]
 const out=await run(body=>{requests.push(JSON.parse(body));return responses.shift()},{onEvent:e=>events.push(e)})
 const results=requests[1].messages.slice(-7)
 assert.doesNotMatch(results[0].content,/暂存态/)
 for(const result of results.slice(2,6))assert.match(result.content,/回滚.*暂存态/)
 assert.deepEqual(out.files,{...files,'fixed.txt':'ok'})
 assert.deepEqual(out.trace.map(s=>s.state),['ok','rolled_back','ok','ok','ok','ok','error','ok'])
 assert.match(out.log[1],/回滚/)
 for(const k of ['id','round','tool','state','label','input','startedAt','ms','summary','targets','outputPreview','error'])assert.ok(k in out.trace[1],k)
 const hit=out.trace[4].targets[0]
 assert.deepEqual(hit,{file:'staged.txt',line:2,label:'staged.txt:2 · needle',exists:false})
 assert.match(out.trace[1].summary,/staged.txt \+2 −0/)
 assert.deepEqual(events.filter(e=>e.type==='tool_start').map(e=>e.step.state),Array(8).fill('running'))
 assert.ok(events.some(e=>e.type==='round_rollback'))
 assert.equal(events.at(-1).type,'task_end')
})

test('tool summaries bound previews by UTF-8 bytes and distinguish missing references',async()=>{
 const big='查找'.repeat(1300)
 const data={...project,files:{'index.html':'<html><script src="missing.js"></script></html>','long.txt':big+'\nfind'.repeat(63)}}
 let i=0
 const out=await run(()=>i++?reply({content:'end'}):tools(['read_file',{path:'long.txt'}],['diagnose_project'],['grep_files',{pattern:'find'}]),{project:data})
 assert.ok(Buffer.byteLength(out.trace[0].outputPreview)<=4096)
 assert.match(out.trace[0].outputPreview,/已省略/)
 assert.match(out.trace[0].summary,/64 行/)
 assert.equal(out.trace[1].targets[0].exists,false)
 assert.equal(out.trace[1].targets[0].file,'missing.js')
 assert.equal(out.trace[2].summary,'前 60 / 共 63')
 assert.equal(out.trace[2].targets.length,60)
})

test('workspace migration preserves drafts, isolates damaged snapshots and blocks newer schema writes',()=>{
 for(const raw of [null,JSON.stringify({projects:[project]}),{active:'p',projects:[project]}]){
  const state=normalizeWorkspace(raw,project)
  assert.equal(state.db.schema,5)
  assert.deepEqual(state.db.projects[0].published,[])
  assert.equal(state.readOnly,false)
 }
 const p=createPublishedSnapshot(project,'v1')
 const snap=p.published[0]
 const raw={schema:6,projects:[{...p,published:[null,{}, {...snap,files:{'index.html':'corrupt'}},snap]}]}
 const {db,readOnly,reason}=normalizeWorkspace(raw)
 assert.equal(readOnly,true)
 assert.equal(reason,'工作区版本过新，已以只读模式打开')
 assert.equal(db.schema,6)
 assert.throws(()=>serializeWorkspace(db),/只读/)
 assert.deepEqual(db.projects[0].published,[snap])
 assert.deepEqual(db.projects[0].files,files)
 assert.throws(()=>normalizeWorkspace('bad',project))
})
test('loading retains the five newest valid distinct snapshots per project',()=>{
 const snapshots=[1,6,3,7,2,5,4].map(at=>({...createPublishedSnapshot(project,'v'+at).published[0],at}))
 const published=[{...snapshots[0],at:9,files:{}},{...snapshots[2],at:8,digest:'0'.repeat(16)},...snapshots,snapshots[1]]
 const [p,other]=normalizeWorkspace({projects:[{...project,published},{...project,id:'other',published:[snapshots[0]]}]}).db.projects
 assert.deepEqual(p.published.map(s=>s.at),[7,6,5,4,3])
 assert.deepEqual(other.published,[snapshots[0]])
 const next=createPublishedSnapshot(deletePublishedSnapshot(p,p.published[4].id),'new')
 assert.equal(next.published.length,5)
})
test('FNV-1a canonical order, release versions and immutable snapshots respect project and workspace limits',()=>{
 const reverse=Object.fromEntries(Object.entries(files).reverse())
 assert.equal(fingerprint(files),fingerprint(reverse))
 assert.match(fingerprint(files),/^[a-f0-9]{16}$/)
 assert.notEqual(fingerprint(files),fingerprint({...files,'a.js':'x'}))
 let p=recordRelease({...project,files:{...files}},'html',1)
 assert.equal(p.release.version,1)
 p=recordRelease(p,'html',2)
 assert.equal(p.release.version,1)
 assert.equal(p.release.at,2)
 p=createPublishedSnapshot(p,'first')
 assert.equal(p.release.version,1)
 const snap=p.published[0]
 assert.match(snap.id,/^snap-[0-9a-f]{32}$/)
 p.files['a.js']='changed'
 assert.equal(snap.files['a.js'],files['a.js'])
 assert.ok(Object.isFrozen(snap.files))
 for(const type of ['zip','git'])assert.equal(recordRelease(p,type),p)
 p=createPublishedSnapshot(p,'next')
 assert.equal(p.release.version,2)
 for(let i=0;i<3;i++)p=createPublishedSnapshot(p,'copy')
 assert.equal(p.published.length,5)
 assert.throws(()=>createPublishedSnapshot(p,'six'),/删除旧快照/)
 const next=deletePublishedSnapshot(p,snap.id)
 assert.equal(next.published.length,4)
 assert.equal(p.published.length,5)
 const full={projects:[project],padding:'x'.repeat(15999750)}
 assert.ok(serializeWorkspace(full).length<=16000000)
 assert.throws(()=>createPublishedSnapshot(project,'full',full),/删除旧快照/)
})

test('review merges just the accepted paths and preserves logs and rejected steps',async()=>{
 let round=0
 const out=await run(()=>round++?reply({content:'ok'}):tools(write('a.js','const a=3'),write('b.css','body{}')))
 const discard=structuredClone(out)
 const subset=reviewSelection(files,out.files,['b.css'])
 assert.deepEqual(subset.files,{...files,'b.css':'body{}'})
 assert.throws(()=>reviewSelection(files,{},['index.html']),/index.html/)
 assert.throws(()=>reviewSelection({...files,'f.js':''},{...files,'f.js/x.js':''},['f.js/x.js']),/重名/)
 applyReview(out,subset,files)
 assert.match(out.summary,/已应用 1 个文件；放弃 1 个文件：a.js/)
 assert.deepEqual(out.trace.map(t=>t.state),['rejected','ok'])
 applyReview(discard,null,files)
 assert.deepEqual(discard.files,files)
 assert.deepEqual(discard.log,out.log)
 assert.match(discard.summary,/已放弃本次代码修改/)
 assert.ok(discard.trace.every(t=>t.state==='rejected'))
})

test('fragmented SSE joins UTF-8 and tool arguments only at EOF, bounds reasoning and omits it in later history',async()=>{
 const events=[],requests=[]
 const thought='测试思路'.repeat(1300)
 const sse=delta=>'data: '+JSON.stringify({choices:[{delta}]})+'\r\n\r\n'
 const partial={index:0,id:'one',type:'function',function:{name:'write_file',arguments:'{"path":"x.txt",'}}
 const output=await run(async(body,{onDelta})=>{
  requests.push(JSON.parse(body))
  if(requests.length===2)return reply({content:'完成',reasoning:'第二轮'})
  const bytes=Buffer.from(sse({reasoning_content:thought})+sse({tool_calls:[partial]}))
  for(let i=0;i<bytes.length;i+=137)onDelta(bytes.subarray(i,i+137))
  await Promise.resolve()
  assert.ok(!events.some(e=>e.type==='tool_start'))
  onDelta(sse({tool_calls:[{index:0,function:{arguments:'"content":"ok"}'}}]}))
  await Promise.resolve()
  assert.ok(!events.some(e=>e.type==='tool_start'))
  onDelta('data: [DO');onDelta('NE]\n\n')
 },{onEvent:e=>events.push(e),stream:true})
 assert.equal(output.files['x.txt'],'ok')
 assert.equal(requests[1].messages.at(-2).reasoning_content,thought)
 assert.equal(output.reasoning.length,2)
 assert.match(output.reasoning[0].text,/已省略/)
 assert.ok(Buffer.byteLength(output.reasoning[0].text)<=12288)
 assert.equal(output.reasoning[1].text,'第二轮')
 assert.ok(events.find(e=>e.type==='reasoning_delta'))
 assert.ok(events.find(e=>e.type==='text_delta'))
 await run((body,push)=>{
  const history=JSON.parse(body).messages[1]
  assert.deepEqual(history,{role:'assistant',content:'完成'})
  push({delta:{content:'a'}});push({content:'b'})
 },{project:{...project,chat:[{role:'assistant',content:output.summary,reasoning:output.reasoning,trace:output.trace,reasoning_content:thought}]}})
})
test('abort ignores late deltas, aborts running and queued cards and emits task_error',async()=>{
 const controller=new AbortController(),events=[]
 let send
 const pending=run((_body,push)=>{send=push;return new Promise(()=>{})},{signal:controller.signal,onEvent:e=>events.push(e)})
 send({content:'start'})
 controller.abort()
 send({content:'late'})
 await assert.rejects(pending,{name:'AbortError'})
 assert.equal(events.filter(e=>e.type==='text_delta').length,1)
 assert.equal(events.at(-1).aborted,true)
 const next=new AbortController()
 await assert.rejects(run(()=>tools(['list_files'],write('b.js','let b=2')),{signal:next.signal,onEvent:e=>{
  events.push(e);if(e.type==='tool_start')next.abort()
 }}),{name:'AbortError'})
 assert.deepEqual(events.at(-1).trace.map(t=>t.state),['aborted','aborted'])
})

const sse=delta=>'data: '+JSON.stringify({choices:[{delta}]})+'\n\n'
test('SSE recognizes id/retry headers and status replies, preserving split and repeated tool metadata',async()=>{
 for(const header of ['id: 12','retry: 10']){
  const out=await run(()=>header+'\n'+sse({content:'完成'})+'data: [DONE]\n\n')
  assert.equal(out.summary,'完成')
 }
 for(const status of ['@pocket:streaming','ok']){
  let round=0
  const out=await run((body,push)=>{
   if(round++){
    assert.equal(JSON.parse(body).messages.at(-1).tool_call_id,'call_1')
    push({content:'done'})
   }else{
    for(const [id,name,args] of [['call_','read_','{"path":'],['1','file','"a.js"'],['call_1','read_file','}']]){
     push(sse({tool_calls:[{index:0,id,function:{name,arguments:args}}]}))
    }
    push('data: [DONE]\n\n')
   }
   return status
  })
  assert.equal(out.trace[0].tool,'read_file')
  assert.equal(out.trace[0].outputPreview,files['a.js'])
  assert.equal(out.summary,'done')
 }
})
test('stream limits count UTF-8 bytes across chunks, even before EOF',async()=>{
 const mb=1_000_000,block='x'.repeat(mb)
 const comment=':'+block.slice(3)+'\n\n'
 const request=ask=>api.requestModel(ask,'{}',new AbortController().signal)
 await assert.rejects(request((_,push)=>{for(let i=0;i<4;i++)push(comment);push('x')}),/4 MB/)
 await assert.rejects(request(()=>':'+block+'\n\n'),/1 MB/)
 const boundary=await request((_,push)=>{
  push(':'+block.slice(1)+'\r\n\r');push('\n'+sse({content:'ok'})+'data: [DONE]\n\n')
 })
 assert.equal(boundary.message.content,'ok')
 let send
 const pending=request((_,push)=>{send=push;return new Promise(()=>{})})
 send(':'+block.slice(3));send('中')
 await assert.rejects(pending,/1 MB/)
 await assert.rejects(request((_,push)=>{
  push({reasoning_content:block});push({content:block})
  push({tool_calls:[{index:0,function:{arguments:'{'}}]})
 }),/2 MB/)
 await assert.rejects(request((_,push)=>{
  push({content:'start'})
  return reply({content:block+block+'x'})
 }),/2 MB/)
 const exact=await request((_,push)=>{push({content:block});push({content:block});return 'ok'})
 assert.equal(exact.message.content.length,2*mb)
})

test('whole and streamed batches reject any bad call before starting the first write',async()=>{
 const first=call(...write('early.txt','x'))
 const second=call('list_files',{},1)
 for(const bad of [
  ...['{"a":','bad','null','[]','1','"str"','true',{},undefined].map(args=>({...second,function:{name:'list_files',arguments:args}})),
  ...['',' ',42,first.id].map(id=>({...second,id})),
  ...['',' ',42,'unknown_tool'].map(name=>({...second,function:{name,arguments:'{}'}}))
 ]){
  const message={tool_calls:[first,bad]}
  for(const ask of [()=>reply(message),()=>({choices:[{message}]}),(_,push)=>{push(message)}]){
   const events=[]
   await assert.rejects(run(ask,{onEvent:e=>events.push(e)}),/工具/)
   assert.deepEqual(events.filter(e=>['tool_start','tool_end','tools_queued'].includes(e.type)),[])
   assert.equal(events.at(-1).type,'task_error')
   assert.deepEqual(events.at(-1).trace,[])
  }
 }
})

test('cancellation rolls back earlier rounds and current writes, including staged reads and pending cards',async()=>{
 const controller=new AbortController(),events=[]
 const responses=[tools(['list_files'],write('x.txt','x')),tools(['read_file',{path:'x.txt'}],
  ['write_html',{html:'<html>new</html>'}],['list_files'],['diagnose_project'],['list_files'])]
 await assert.rejects(run(()=>responses.shift(),{signal:controller.signal,onEvent:e=>{
  events.push(e)
  if(e.type==='tool_start'&&e.round===2&&e.step.id==='id3')controller.abort()
 }}),{name:'AbortError'})
 const {type,trace}=events.at(-1)
 assert.equal(type,'task_error')
 assert.deepEqual(trace.map(s=>s.state),['ok','rolled_back','ok','rolled_back','ok','aborted','aborted'])
 assert.doesNotMatch(trace[0].summary,/暂存态/)
 for(const i of [2,4])assert.match(trace[i].summary,/暂存态已撤销/)
 assert.equal(trace[2].targets[0].exists,false)
 assert.equal(files['x.txt'],undefined)
})

test('six-round limit and later transport errors retract all uncommitted write cards',async()=>{
 for(const limit of [true,false]){
  const events=[]
  let rounds=0
  await assert.rejects(run(()=>{
   if(++rounds===2&&!limit)throw Error('offline')
   return tools(['apply_patch',{patch:'*** Begin Patch\n*** Add File: '+rounds+'.txt\n+test\n*** End Patch'}],['list_files'])
  },{onEvent:e=>events.push(e)}),limit?/六轮/:/offline/)
  assert.equal(rounds,limit?6:2)
  const {type,trace}=events.at(-1)
  assert.equal(type,'task_error')
  assert.equal(trace.length,limit?12:2)
  for(const step of trace){
   if(step.tool==='apply_patch')assert.equal(step.state,'rolled_back')
   else assert.match(step.summary,/暂存态已撤销/)
   for(const t of step.targets)assert.equal(t.exists,Object.hasOwn(files,t.file))
  }
 }
})

test('a non-cancellation interruption marks running and queued cards as errors and rolls back the completed write',async()=>{
 const events=[]
 await assert.rejects(run(()=>tools(write('temp.txt','temp'),['list_files'],['diagnose_project']),{onEvent:e=>{
  events.push(e)
  if(e.type==='tool_start'&&e.step.id==='id1')throw Error('interrupted')
 }}),/interrupted/)
 const last=events.at(-1)
 assert.equal(last.type,'task_error')
 assert.equal(last.aborted,false)
 assert.deepEqual(last.trace.map(s=>s.state),['rolled_back','error','error'])
})

test('static template keeps controls, viewport, preview sandbox and accessible toolbars',()=>{
 const template=source('studio.template.html'),studio=source('studio.js'),css=source('skin.css')
 const ids=[...template.matchAll(/\bid="([^"]+)"/g)].map(m=>m[1])
 assert.equal(ids.length,new Set(ids).size)
 for(const id of 'app desk chat shell mine files project play feed feedJump editorKeys editor fileSelect fileStatus deskAlert saveTop panelBody panelError apps library exportCurrent tabs composer snapshots'.split(' '))assert.ok(ids.includes(id),id)
 assert.match(template,/viewport-fit=cover,interactive-widget=resizes-content/)
 assert.match(template,/id="deskAlert" role="alert"/)
 assert.equal((template.match(/role="toolbar"/g)||[]).length,3)
 assert.doesNotMatch(template+studio,/unsafe-eval|allow-same-origin/)
 assert.match(studio,/frame.sandbox='allow-scripts'/)
 assert.match(studio,/#feed button:not\(\.tool-target\)/)
 assert.match(css,/max\(5px,env\(safe-area-inset-bottom\)\)/)
 assert.match(css,/grid-template-columns:54px minmax\(0,1fr\)/)
 const editor=source('editor.js')
 assert.match(editor,/EditorView.scrollIntoView\(from,\{y:'center'\}\)/)
 assert.doesNotMatch(editor.slice(editor.indexOf('function jump'),editor.indexOf('function key')),/\.focus\(/)
 assert.match(editor,/cm-jump-line/)
})

// Exercise the actual handlers without a browser, network, or persistent bridge.
class Element {
 constructor(tag='div'){
  this.tag=tag;this.children=[];this.dataset={};this.attributes={};this.style={};this.listeners={}
  this.disabled=false
  this.classList={toggle(){},add(){},contains:cls=>this.className?.split(' ').includes(cls)}
 }
 set textContent(s){this.valueText=s;this.children=[]}
 get textContent(){return (this.valueText??'')+this.children.map(n=>n.textContent).join('')}
 get lastChild(){return this.children.at(-1)}
 setAttribute(k,v){this.attributes[k]=String(v)}
 addEventListener(name,fn){this.listeners[name]=fn}
 append(...items){for(const item of items){this.children.push(item);item.parent=this}}
 replaceChildren(...items){this.children=[];this.valueText='';this.append(...items)}
 replaceWith(next){this.parent.children.splice(this.parent.children.indexOf(this),1,next);next.parent=this.parent}
 remove(){this.parent.children.splice(this.parent.children.indexOf(this),1)}
 showModal(){this.open=true}
 close(){this.open=false;this.onclose?.()}
 querySelector(q){return this.querySelectorAll(q)[0]??null}
 querySelectorAll(q){
  const simple=(n,s)=>s===':scope'?n===this:s[0]==='#'?n.id===s.slice(1):
   s[0]==='.'?n.classList.contains(s.slice(1)):s==='[data-tab]'?n.dataset.tab!=null:n.tag===s
  const selectors=q.split(',').map(s=>{
   const [,parent,relation,child]=s.trim().match(/^(?:(\S+?)\s*(>|\s)\s*)?([^\s>]+)$/)
   const exclude=[...child.matchAll(/:not\(([^)]+)\)/g)].map(m=>m[1])
   const tag=child.split(':not(')[0]
   return n=>{
    if(!simple(n,tag)||exclude.some(x=>simple(n,x)))return false
    if(!parent)return true
    for(let p=n.parent;p;p=p.parent){
     if(simple(p,parent))return true
     if(relation==='>')break
    }
    return false
   }
  })
  return this.all().slice(1).filter(n=>selectors.some(matches=>matches(n)))
 }
 all(){return [this,...this.children.flatMap(child=>child.all())]}
 byId(id){return this.all().find(n=>n.id===id)}
 byClass(cls){return this.all().filter(n=>n.className?.split(' ').includes(cls))}
}
// Build the real template hierarchy so ancestor selectors also see dynamic cards.
const template=source('studio.template.html'),htmlTree=require('@lezer/html').parser.parse(template)
function templateElement(node,map){
 const tag=node.firstChild,read=n=>template.slice(n.from,n.to)
 const el=new Element(read(tag.getChild('TagName')))
 for(const attr of tag.getChildren('Attribute')){
  const key=read(attr.firstChild),value=attr.getChild('AttributeValue')
  el.setAttribute(key,value?read(value).slice(1,-1):'')
 }
 const {id,hidden,'class':cls,'data-tab':tab}=el.attributes
 if(id){el.id=id;map.set(id,el)}
 if(tab)el.dataset.tab=tab
 el.hidden=hidden!=null;el.className=cls||''
 for(let c=tag.nextSibling;c;c=c.nextSibling){
  if(c.name==='Element')el.append(templateElement(c,map))
  if(c.name==='Text'&&read(c).trim())el.append(Object.assign(new Element('text'),{textContent:read(c)}))
 }
 return el
}
const tick=()=>new Promise(resolve=>setImmediate(resolve))
async function studio(raw={projects:[project],options:{review:false}}){
 const map=new Map(),calls=[],jumps=[],frames=new Map()
 let sequence=0
 const root=templateElement(htmlTree.topNode.getChild('Element'),map)
 const el=id=>map.get(id)
 const bridge={async postMessage(m){
  calls.push(m)
  if(m.op==='loadWorkspace')return JSON.stringify(raw)
  if(m.op==='storeWorkspace'&&bridge.fail)throw Error('disk full')
  if(m.op==='saveCopy'&&bridge.exportFail)throw Error('export failed')
  return 'saved'
 }}
 const document={documentElement:root,createElement:tag=>new Element(tag),
  createTextNode:s=>Object.assign(new Element('text'),{textContent:s}),
  querySelectorAll:q=>root.querySelectorAll(q),getElementById:el,addEventListener(){}}
 const window={webkit:{messageHandlers:{studio:bridge}},addEventListener(){},
  requestAnimationFrame:fn=>{frames.set(++sequence,fn);return sequence},cancelAnimationFrame:id=>frames.delete(id)}
 const modules={'./project.js':{...api,bundle:f=>f['index.html']},'./terminal.js':{execute:(...args)=>bridge.execute(...args)},
  './settings.js':{settings:()=>({load(){}})},'@lezer/javascript':require('@lezer/javascript'),
  './editor.js':{editor:(_,path)=>({jump:n=>jumps.push([path,n]),destroy(){}})}}
 const ctx={module:{exports:{}},document,window,require:n=>modules[n],Blob,AbortController,
  Option:Element,matchMedia:()=>new Element(),setTimeout(){},clearTimeout(){}}
 const code=source('studio.js')+'\nexport {reviewOutput,run,runCommand,getTerm,lock,renderChat,tab,openPath,persist,save,projects,toolCard,dashboard};export const state=()=>({db,proj,dirty})'
 runInNewContext(transformSync(code,{format:'cjs'}).code,ctx,{contextCodeGeneration:{strings:false}})
 await tick()
 assert.equal(el('heroName').textContent,project.name,el('toast').textContent)
 return {...ctx.module.exports,el,window,bridge,calls,jumps,paint(){
  const callbacks=[...frames.values()]
  frames.clear()
  callbacks.forEach(fn=>fn())
  return callbacks.length
 }}
}

test('dashboard and save handlers maintain one launch per project, fixed export order and retry state',async()=>{
 const app=await studio(),{el,bridge}=app
 assert.equal(el('library').hidden,false)
 assert.equal(el('apps').byClass('launch').length,1)
 assert.match(el('apps').textContent,/开发版.*未发布/)
 app.state().db.projects.push({...project,id:'two'})
 app.dashboard()
 assert.equal(el('apps').all().filter(n=>n.tag==='button').length,2)
 app.projects()
 assert.deepEqual(el('panelBody').byClass('list')[0].children.map(n=>n.tag),['button','button'])
 app.save()
 const buttons=el('panelBody').all().filter(n=>n.tag==='button')
 assert.deepEqual(buttons.map(b=>b.textContent),['保存开发版','保存 HTML 到本机','另存 HTML 到「文件」…','导出项目 ZIP 到「文件」…','保存 ZIP 到本机'])
 bridge.exportFail=true
 await buttons[1].onclick()
 assert.equal(app.state().proj.release,undefined)
 assert.match(el('deskAlert').textContent,/export failed/)
 bridge.exportFail=false
 await el('deskAlert').all().find(n=>n.tag==='button').onclick()
 assert.equal(el('deskAlert').hidden,true)
 assert.match(el('apps').textContent,/发布 v1 · 已同步/)
 app.state().proj.files['a.js']='changed'
 await buttons[3].onclick()
 assert.equal(app.state().proj.release.version,1)
 app.dashboard()
 assert.match(el('apps').textContent,/发布 v1 · 有改动/)
 bridge.fail=true
 await assert.rejects(app.persist(),/disk full/)
 assert.equal(app.state().dirty,true)
 assert.match(el('deskAlert').textContent,/disk full.*重试/)
 assert.equal(el('saveTop').lastChild.textContent,'重试保存')
 bridge.fail=false
 await el('saveTop').onclick()
 assert.equal(app.state().dirty,false)
 assert.equal(el('deskAlert').hidden,true)
 const future=await studio({schema:7,projects:[project]})
 await assert.rejects(future.persist(),/只读/)
 assert.equal(future.calls.filter(c=>c.op==='storeWorkspace').length,0)
})
test('lock leaves feed targets and expand buttons enabled, and read-only chat can jump to bottom',async()=>{
 const app=await studio(),feed=app.el('feed')
 app.tab('chat')
 const card=app.toolCard({tool:'list_files',state:'ok',targets:Array(13).fill({file:'a.js',line:1,label:'a',exists:true})})
 const action=new Element('button')
 feed.append(card,action)
 app.lock(true)
 assert.equal(action.disabled,true)
 assert.equal(app.el('saveTop').disabled,true)
 assert.equal(card.querySelector('.tool-target').disabled,false)
 assert.equal(card.querySelector('.show-all').disabled,false)
 app.lock(false)
 assert.equal(action.disabled,false)
 const {el}=await studio({schema:6,projects:[project]})
 assert.equal(el('run').disabled,true)
 assert.equal(el('feedJump').disabled,false)
})

test('a failed later round shows the retracted read in the feed and leaves the project untouched',async()=>{
 const app=await studio()
 app.tab('chat')
 let round=0
 app.window.PocketLabTransport=()=>round++?reply({tool_calls:[call('list_files',null)]}):
  tools(write('temp.txt','new'),['read_file',{path:'temp.txt'}])
 await app.run('task',{model:'mock'},'')
 const [writeCard,readCard]=app.el('feed').byClass('tool-card')
 assert.equal(writeCard.attributes['data-state'],'rolled_back')
 assert.match(readCard.textContent,/暂存态已撤销/)
 assert.equal(readCard.byClass('tool-target').length,0)
 assert.equal(app.state().proj.files['temp.txt'],undefined)
 assert.equal(app.calls.some(m=>m.op==='storeWorkspace'),false)
})

for(const trigger of ['deskAlert','saveTop']){
 const retry=async app=>{
  app.bridge.fail=false
  if(trigger==='deskAlert')app.tab('desk')
  const button=trigger==='deskAlert'?app.el('deskAlert').querySelector('button'):app.el('saveTop')
  assert.equal(button.disabled,false)
  await button.onclick()
  assert.equal(app.el('deskAlert').hidden,true)
  assert.equal(app.el('fileStatus').attributes['data-state'],'saved')
  assert.equal(app.calls.filter(m=>m.op==='storeWorkspace').length,2)
  assert.equal(app.state().proj.versions.length,1)
 }
 test('AI candidate retry via '+trigger+' clears the failed prompt and refreshes the saved answer',async()=>{
  const app=await studio(),{el,bridge}=app
  app.tab('chat')
  let requests=0
  app.window.PocketLabTransport=()=>requests++?reply({content:'已处理'}):tools(write('new.txt','x'))
  bridge.fail=true
  await app.run('生成文件',{model:'mock'},'')
  assert.equal(app.state().proj.files['new.txt'],undefined)
  assert.equal(el('prompt').value,'生成文件')
  assert.equal(el('working').hidden,false)
  assert.match(el('working').textContent,/disk full/)
  await retry(app)
  assert.equal(requests,2)
  assert.equal(el('working').hidden,true)
  assert.equal(el('working').textContent,'')
  assert.equal(el('prompt').value,'')
  assert.match(el('toast').textContent,/已保存修改/)
  assert.equal(app.state().proj.files['new.txt'],'x')
  if(trigger==='deskAlert')app.tab('chat')
  assert.equal(el('feed').byClass('assistant').length,1)
  assert.equal(el('feed').byClass('assistant')[0].textContent,'已处理')
 })
 test('terminal candidate retry via '+trigger+' restores cwd and reports success once',async()=>{
  const app=await studio(),{el,bridge}=app
  app.tab('shell')
  let executions=0
  bridge.execute=async()=>{
   executions++
   return {code:0,cwd:'/work/src',files:{...files,'src/x.txt':'x'},repo:{},stdout:'command output\n'}
  }
  bridge.fail=true
  await app.runCommand('mkdir src; cd src; echo x > x.txt')
  assert.equal(app.getTerm().cwd,'/work')
  assert.match(el('termOut').textContent,/disk full/)
  assert.doesNotMatch(el('termOut').textContent,/已更新/)
  await retry(app)
  assert.equal(executions,1)
  assert.equal(app.getTerm().cwd,'/work/src')
  assert.equal(app.state().proj.files['src/x.txt'],'x')
  if(trigger==='deskAlert')app.tab('shell')
  assert.match(el('cmd').placeholder,/\/work\/src/)
  const log=el('termOut').textContent
  assert.doesNotMatch(log,/disk full/)
  assert.equal(log.match(/已更新 1 个文件/g)?.length,1)
  assert.equal(log.match(/command output/g)?.length,1)
 })
}
test('review dialog updates counts and keeps an invalid subset open',async()=>{
 const app=await studio(),body=app.el('panelBody')
 const result=app.reviewOutput({files:{'a.js':'ok','b.css':'b{}'},summary:'sample'})
 const rows=body.byId('diff').byClass('review-file'),apply=body.byId('reviewApply')
 assert.deepEqual(rows.map(r=>r.dataset.reviewPath),['index.html','a.js','b.css'])
 assert.equal(apply.className,'primary')
 const checks=rows.map(r=>r.all().find(n=>n.type==='checkbox'))
 assert.ok(checks.every(c=>c.checked))
 await apply.onclick()
 assert.match(app.el('panelError').textContent,/index.html/)
 assert.equal(app.el('panel').open,true)
 for(const c of checks){c.checked=false;c.onchange()}
 assert.equal(apply.disabled,true)
 checks[2].checked=true;checks[2].onchange()
 assert.equal(apply.textContent,'应用 1 个文件')
 await apply.onclick()
 assert.deepEqual((await result).files,{...files,'b.css':'b{}'})
 const discarded=app.reviewOutput({files:{...files,'b.css':''},summary:'sample'})
 const first=body.all().find(n=>n.tag==='nav').children[0]
 assert.equal(first.id,'reviewDiscardAll')
 await first.onclick()
 assert.equal(await discarded,null)
})
test('streaming view reuses assistant, defers tool jump, restores reasoning and trace after reload',async()=>{
 const app=await studio(),feed=app.el('feed')
 let proceed,finish,send
 app.tab('chat')
 app.window.PocketLabTransport={requestModel(body,push){
  if(JSON.parse(body).messages.at(-1).role==='tool')return new Promise(r=>finish=r)
  send=push
  return new Promise(r=>proceed=r)
 }}
 const pending=app.run('task',{model:'mock'},'')
 await tick()
 const node=feed.byClass('assistant').at(-1)
 send({reasoning_content:'abc'});send({reasoning:'de'})
 assert.equal(app.paint(),1)
 assert.match(feed.byClass('reasoning')[0].textContent,/思考中… · 5 字/)
 proceed(tools(['grep_files',{pattern:'n++'}]))
 await tick()
 const target=feed.byClass('tool-target')[0]
 assert.equal(target.attributes['data-line'],'2')
 await target.onclick()
 assert.equal(app.jumps.length,0)
 assert.match(app.el('toast').textContent,/任务完成后打开/)
 finish(reply({content:'done'}))
 await pending
 assert.equal(node,feed.byClass('assistant').at(-1))
 assert.deepEqual(app.jumps,[['a.js',2]])
 const saved=JSON.parse(app.calls.findLast(m=>m.op==='storeWorkspace').value)
 const restored=await studio(saved)
 restored.tab('chat')
 const history=restored.el('feed')
 assert.equal(history.byClass('assistant').length,1)
 assert.equal(history.byClass('reasoning')[0].attributes['data-state'],'done')
 assert.equal(history.byClass('tool-card')[0].open,false)
 assert.ok(history.children.indexOf(history.byClass('agent-trace')[0])<history.children.indexOf(history.byClass('assistant')[0]))
 restored.openPath('a.js',999);restored.openPath('a.js',-1)
 assert.deepEqual(restored.jumps,[['a.js',2],['a.js',1]])
})
test('list cards expand after twelve targets and diagnostic missing files are not buttons',async()=>{
 const app=await studio()
 const targets=Array.from({length:17},(_,i)=>({file:i+'.txt',line:1,label:String(i),exists:true}))
 const card=app.toolCard({tool:'list_files',state:'ok',targets})
 assert.equal(card.byClass('tool-target').length,12)
 await card.byClass('show-all')[0].onclick()
 assert.equal(card.byClass('tool-target').length,17)
 const diag=app.toolCard({tool:'diagnose_project',state:'ok',targets:[{...targets[0],exists:false,severity:'error'}]})
 assert.equal(diag.byClass('tool-target').length,0)
 assert.equal(diag.byClass('tool-missing').length,1)
})

test('an interrupted SSE stream or incomplete final arguments never starts a tool',async()=>{
 for(const [args,end] of [['{}',''],['{"a":','data: [DONE]\n\n']]){
  const events=[]
  const item=call('list_files',{})
  item.function.arguments=args
  const chunk='data: '+JSON.stringify({choices:[{delta:{tool_calls:[item]}}]})+'\n\n'+end
  await assert.rejects(run(()=>chunk,{onEvent:e=>events.push(e)}),/不完整/)
  assert.equal(events.some(e=>e.type==='tool_start'),false)
  assert.equal(events.at(-1).type,'task_error')
 }
})

test('real run commits a subset or discards all without clearing the conversation trace',async()=>{
 for(const all of [false,true]){
  const app=await studio({projects:[project],options:{review:true}})
  let round=0
  app.tab('chat')
  app.window.PocketLabTransport=()=>round++?reply({content:'updated'}):tools(write('x.txt','x'),write('y.txt','y'))
  const pending=app.run('task',{model:'mock'},'')
  await tick()
  const body=app.el('panelBody')
  if(!all){
   const check=body.byId('diff').all().filter(n=>n.type==='checkbox').at(-1)
   check.checked=false;check.onchange()
  }
  await body.byId(all?'reviewDiscardAll':'reviewApply').onclick()
  await pending
  const {proj}=app.state(),answer=proj.chat.at(-1)
  assert.equal(answer.log.length,2)
  assert.equal(answer.trace.length,2)
  assert.equal(answer.trace[1].state,'rejected')
  assert.equal(answer.trace[0].state,all?'rejected':'ok')
  assert.equal(proj.files['x.txt'],all?undefined:'x')
  assert.equal(proj.files['y.txt'],undefined)
  assert.match(app.el('feed').byClass('assistant').at(-1).textContent,all?/已放弃本次代码修改/:/已应用 1 个文件；放弃 1 个文件：y.txt/)
 }
})

test('real SSE text deltas paint incrementally and follow resumes below 48px or on jump',async()=>{
 const app=await studio(),feed=app.el('feed'),jump=app.el('feedJump')
 let push,finish
 app.tab('chat')
 app.window.PocketLabTransport=(_,emit)=>{push=emit;return new Promise(r=>finish=r)}
 const pending=app.run('task',{model:'mock'},'')
 await tick()
 const answer=feed.byClass('assistant').at(-1)
 Object.assign(feed,{scrollHeight:300,clientHeight:100})
 let text=''
 for(const [gap,delta] of [[49,'甲'],[48,'乙'],[47,'丙'],[90,'丁']]){
  feed.scrollTop=200-gap
  feed.listeners.scroll()
  push(sse({content:delta}))
  assert.equal(answer.textContent,text)
  assert.equal(app.paint(),1)
  text+=delta
  assert.equal(answer.textContent,text)
  assert.equal(answer.hidden,false)
  assert.equal(jump.hidden,gap<48)
  assert.equal(feed.scrollTop,gap<48?300:200-gap)
 }
 await jump.onclick()
 assert.equal(jump.hidden,true)
 feed.scrollHeight=400
 push(sse({content:'戊'}))
 app.paint()
 assert.equal(feed.scrollTop,400)
 push('data: [DONE]\n\n')
 finish('@pocket:streaming')
 await pending
 assert.equal(answer,feed.byClass('assistant').at(-1))
 assert.equal(answer.textContent,'甲乙丙丁戊')
 assert.equal(app.state().proj.chat.at(-1).content,answer.textContent)
})

test('scroll follow pauses on scroll up and abort suppresses callbacks, frames and storage',async()=>{
 const app=await studio(),feed=app.el('feed')
 let push
 app.tab('chat')
 app.window.PocketLabTransport=(_,emit)=>{push=emit;return new Promise(()=>{})}
 const pending=app.run('task',{model:'mock'},'')
 await tick()
 Object.assign(feed,{scrollHeight:300,scrollTop:10,clientHeight:100})
 feed.listeners.scroll()
 push({content:'hello'})
 app.paint()
 assert.equal(feed.scrollTop,10)
 assert.equal(app.el('feedJump').hidden,false)
 await app.el('feedJump').onclick()
 assert.equal(feed.scrollTop,300)
 push({content:'extra'})
 await app.el('stop').onclick()
 await pending
 push({content:'late'})
 assert.equal(app.paint(),0)
 const last=feed.byClass('assistant').at(-1)
 assert.equal(last.attributes['data-state'],'aborted')
 assert.match(last.textContent,/已停止/)
 assert.doesNotMatch(last.textContent,/late/)
 assert.equal(app.calls.some(c=>c.op==='storeWorkspace'),false)
})

test('CodeMirror state centers, highlights, clears and edits without focusing on jumps',()=>{
 const {EditorState}=require('@codemirror/state')
 const viewModule=require('@codemirror/view')
 const centered=[],delays=new Map()
 let view,focus=0
 class TestView extends viewModule.EditorView {
  // Use real CodeMirror transactions, replacing just the browser view.
  constructor({doc,extensions}){
   const instance=Object.create(TestView.prototype)
   instance.current=EditorState.create({doc,extensions})
   view=instance
   return instance
  }
  get state(){return this.current}
  dispatch(spec){this.current=this.state.update(spec).state}
  focus(){focus++}
  destroy(){}
  static scrollIntoView(from,opts){
   centered.push([from,opts.y])
   return super.scrollIntoView(from,opts)
  }
 }
 const ctx={module:{exports:{}},document:{documentElement:{classList:{contains:()=>true}}},
  require:n=>n==='@codemirror/view'?{...viewModule,EditorView:TestView}:require(n),
  clearTimeout:id=>delays.delete(id),setTimeout:(fn,ms)=>{delays.set(fn,ms);return fn}}
 runInNewContext(transformSync(source('editor.js')+'\nexport {jumpLine}',{format:'cjs'}).code,ctx)
 const {editor,jumpLine}=ctx.module.exports
 const cm=editor(null,'file.txt','one\ntwo\nthree',()=>{})
 cm.jump(-4);cm.jump(99)
 assert.equal(focus,0)
 assert.deepEqual(centered,[[0,'center'],[8,'center']])
 assert.equal(view.state.selection.main.head,8)
 const mark=view.state.field(jumpLine).iter()
 assert.equal(mark.from,8)
 assert.equal(mark.value.spec.class,'cm-jump-line')
 assert.equal(mark.value.spec.attributes['data-line'],'3')
 assert.deepEqual([...delays.values()],[1200])
 delays.keys().next().value()
 assert.equal(view.state.field(jumpLine).size,0)
 cm.key('Tab');cm.key('{');cm.key('}')
 assert.equal(view.state.doc.toString(),'one\ntwo\n\t{}three')
 cm.jump(2);cm.destroy()
 assert.equal(delays.size,0)
})
