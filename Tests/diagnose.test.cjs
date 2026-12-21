const {test}=require('node:test')
const assert=require('node:assert/strict')
const {resolve}=require('node:path')
const {runInNewContext}=require('node:vm')
const {buildSync}=require('esbuild')

// Load the browser bundle in Node without a DOM or any generated test files.
const {outputFiles}=buildSync({
 entryPoints:['Device/project.js'],bundle:true,write:false,platform:'browser',format:'cjs',
 alias:{'@zcode/contracts':resolve('legacy/Engine/contracts.js')}
})
const loaded={exports:{}}
new Function('module',outputFiles[0].text)(loaded)
const {diagnoseProject,agent,changes}=loaded.exports

test('正常项目只读检查，忽略注释、内联脚本中的假标签和非样式链接',()=>{
 const files=Object.freeze({
  'index.html':`<!doctype html><HTML>
<!-- <script src="ghost.js"></script>
     <link rel="stylesheet" href="ghost.css"> -->
<link rel="icon" href="icon.ico">
<LINK title="a > b" href='./style.css?v=1#main'
      REL="alternate StyleSheet">
<script>const sample = '<link rel="stylesheet" href="ghost.css">'</script>
<SCRIPT defer SRC="./app.js?v=1"></SCRIPT></HTML>`,
  'style.css':'body {}','app.js':'throw Error("must never run")','data.json':'{"ok":true}'
 })
 const before={...files}
 const report=diagnoseProject(files)
 assert.equal(report.ok,true)
 assert.equal(report.entry,'index.html')
 assert.equal(report.checkedFiles,4)
 assert.deepEqual(report.issues,[])
 assert.match(report.summary,/未发现问题/)
 assert.deepEqual(files,before)
})

test('缺失引用定位到多行标签的首行，目标去除 ./、查询串和哈希',()=>{
 const html=[
  '<html>','<!--','<script src="ignored.js"></script>','-->',
  '<link href="./missing.css?v=1"'," rel='stylesheet'>",
  '<script',"  src='src/app.js#start'></script>",'</html>'
 ].join('\r\n')
 const report=diagnoseProject({'index.html':html})
 assert.equal(report.ok,false)
 assert.deepEqual(report.issues.map(x=>[x.severity,x.code,x.file,x.line,x.target]),[
  ['error','missing_reference','index.html',5,'missing.css'],
  ['error','missing_reference','index.html',7,'src/app.js']
 ])
})

test('非法路径和远程资源逐条报告，拒绝协议、越界、空路径及类型不匹配',()=>{
 const invalid=['../secret.js','bad*file.js','src\\app.js','javascript:alert(1)','data:text/javascript,1','','#hash','app.exe','style.css']
 const remote=['https://cdn.example.com/lib.js','//cdn.example.com/a.css','http://example.com/b.js']
 const tags=invalid.concat(remote).map(path=>path.endsWith('a.css')
  ?'<link rel=stylesheet href="'+path+'">'
  :'<script src="'+path+'"></script>')
 const {ok,issues}=diagnoseProject({'index.html':'<html>\n'+tags.join('\n')+'</html>'})
 assert.equal(ok,false)
 assert.equal(issues.length,tags.length)
 assert.deepEqual(issues.filter(x=>x.code==='invalid_path').map(x=>x.target),invalid)
 assert.deepEqual(issues.filter(x=>x.code==='remote_resource').map(x=>x.target),remote)
 issues.forEach((x,i)=>{
  assert.equal(x.severity,'error')
  assert.equal(x.line,i+2)
  assert.equal(x.file,'index.html')
  assert.ok(x.message)
  if(x.code==='remote_resource')assert.match(x.message,/CSP/)
 })
})

test('无入口或路径键非法时仍检查未引用的 JS 和 JSON，定位语法错误',()=>{
 const files=Object.freeze({'../bad.js':'const x=1;\nconst y = ;','data.JSON':'{\n "x": invalid\n}'})
 const report=diagnoseProject(files)
 assert.equal(report.ok,false)
 assert.equal(report.checkedFiles,2)
 assert.deepEqual(report.issues.map(x=>[x.code,x.file,x.line]),[
  ['missing_entry','index.html',1],['invalid_path','../bad.js',1],
  ['syntax_error','../bad.js',2],['syntax_error','data.JSON',2]
 ])
 assert.equal(diagnoseProject(null).issues[0].code,'missing_entry')
 assert.equal(diagnoseProject({'index.html':'<!-- <html> --><body/>'}).issues[0].code,'invalid_html')
})

test('模块警告单独出现时 ok 仍为 true',()=>{
 const report=diagnoseProject({'index.html':'<html>\n<script type="module"></script></html>'})
 assert.equal(report.ok,true)
 assert.deepEqual(report.issues.map(x=>[x.code,x.severity,x.line]),[['unsupported_module','warning',2]])
})

test('宿主禁止动态编译时，仍能区分合法 JS 和语法错误',()=>{
 const context={module:{exports:{}}}
 runInNewContext(outputFiles[0].text,context,{contextCodeGeneration:{strings:false}})
 const report=context.module.exports.diagnoseProject({
  'index.html':'<html></html>','good.js':'const ok = true;','bad.js':'let a=1;\nlet b=;'
 })
 assert.equal(report.issues.length,1)
 assert.equal(report.issues[0].code,'syntax_error')
 assert.equal(report.issues[0].file,'bad.js')
 assert.equal(report.issues[0].line,2)
})

const reply=message=>JSON.stringify({choices:[{message}]})
const call=(name,args={})=>reply({tool_calls:[{id:'one',type:'function',function:{name,arguments:JSON.stringify(args)}}]})
function task(files,ask,mode='agent',signal=new AbortController().signal){
 return {project:{id:'project',chat:[],files},prompt:'检查项目',model:'mock',progress(){},signal,ask,mode}
}

test('已取消时不发请求，等待模型时取消也立即退出且不写入',{timeout:2000},async()=>{
 for(const preAborted of [true,false]){
  const controller=new AbortController()
  const files=Object.freeze({'index.html':'<html></html>'})
  let requests=0
  const input=task(files,()=>{requests++;return new Promise(()=>{})},'agent',controller.signal)
  if(preAborted)controller.abort()
  const pending=agent(input)
  if(!preAborted)controller.abort()
  await assert.rejects(pending,{name:'AbortError'})
  assert.equal(requests,preAborted?0:1)
  assert.equal(input.project.files,files)
 }
})

test('Agent 第五个工具只读诊断，第二轮收到完整 JSON，总结与日志无写入',async()=>{
 for(const broken of [true,false]){
  const files=Object.freeze({'index.html':broken?'<html><script src="lost.js"></script></html>':'<html></html>'})
  const requests=[]
  const input=task(files,body=>{
   requests.push(JSON.parse(body))
   return requests.length===1?call('diagnose_project'):reply({content:'检查结束'})
  })
  const output=await agent(input)
  assert.equal(requests.length,2)
  const {tools,messages}=requests[0]
  assert.equal(tools.length,7)
  assert.equal(tools[4].function.name,'diagnose_project')
  assert.deepEqual(tools[4].function.parameters.required,[])
  assert.match(messages[0].content,/diagnose_project/)
  const result=requests[1].messages.at(-1)
  assert.equal(result.role,'tool')
  assert.equal(result.tool_call_id,'one')
  assert.equal(result.content,JSON.stringify(diagnoseProject(files),null,2))
  assert.deepEqual(output.log,[broken?'检查项目（发现 1 个问题）':'检查项目（未发现问题）'])
  assert.equal(output.summary,'检查结束')
  assert.equal(input.project.files,files)
  assert.deepEqual(output.files,files)
  assert.deepEqual(changes(files,output.files),[])
 }
})

test('ask 和 plan 请求没有 tools，强制写入仍被拦截',async()=>{
 for(const mode of ['ask','plan']){
  const files=Object.freeze({'index.html':'<html></html>'})
  const input=task(files,body=>{
   assert.equal(Object.hasOwn(JSON.parse(body),'tools'),false)
   return call('write_html',{html:'<html>changed</html>'})
  },mode)
  await assert.rejects(agent(input),/只读模式/)
  assert.equal(input.project.files,files)
 }
})
