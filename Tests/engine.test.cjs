const {test}=require('node:test')
const assert=require('node:assert/strict')
const vm=require('node:vm')
const fs=require('node:fs')
const html=fs.readFileSync('App/Orbit.html','utf8')
const code=fs.readFileSync('App/agent.js','utf8')
function create(source=""){
 const ctx=vm.createContext({})
 vm.runInContext(code,ctx)
 const send=(action,data)=>JSON.parse(ctx.Pocket.step(action,JSON.stringify(data)))
 const start=send("start",{source,prompt:"test",id:"one",model:"test"})
 assert.equal(JSON.parse(start.request).tools.length,2)
 const reply=m=>send("reply",{choices:[{message:m}]})
 const tool=(name,args)=>reply({tool_calls:[{id:"i",type:"function",function:{name,arguments:JSON.stringify(args)}}]})
 return {tool,reply,done:()=>reply({content:"done"})}
}
const patch=(path,diff)=>'*** Begin Patch\n*** Update File: '+path+'\n@@\n'+diff+'\n*** End Patch'
test('ZCode turn / sample',()=>{
 const s=create()
 const req=s.tool("write_html",{html})
 assert.match(JSON.parse(req.request).messages.at(-1).content,/已检查 1/)
 assert.equal(s.done().html,html)
})
test('ZCode patch',()=>{
 const s=create(html)
 s.tool("apply_patch",{patch:patch("index.html","-:root{--accent:#92efc1}\n+:root{--accent:#99aaff}")})
 assert.equal(s.done().html,html.replace('#92efc1','#99aaff'))
})
test('invalid JS followed by repair',()=>{
 const s=create()
 const req=s.tool("write_html",{html:html.replace("reset()","!@")})
 assert.match(req.log[0],/Error/)
 s.tool("write_html",{html})
 assert.equal(s.done().html,html)
})
test('no model code executed in engine',()=>{
 const s=create()
 s.tool("write_html",{html:'<html><body><script>throw Error("must not run")</script></body></html>'})
 assert.ok(s.done().html)
})
test('no path escape, file deletion or arbitrary shell',()=>{
 for (const [name,arg] of [['apply_patch',{patch:patch('../index.html','-a\n+b')}],['apply_patch',{patch:'*** Begin Patch\n*** Delete File: index.html\n*** End Patch'}],['bash',{cmd:'pwd'}]]){
 const s=create(html)
 assert.match(s.tool(name,arg).log[0],/Error/)
 assert.ok(s.done().error)
 }
})
test('tool loop bounded',()=>{
 const s=create()
 let res
 for(let i=0;i<6;i++)res=s.tool("write_html",{html})
 assert.match(res.error,/六轮/)
})
test('missing call, truncated/model error fail closed',()=>{
 assert.ok(create().done().error)
 assert.ok(create().reply(null).error)
})
