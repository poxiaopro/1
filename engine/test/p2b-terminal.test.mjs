import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import {once} from 'node:events'
import {createAPI} from '../api/index.mjs'
import {ShellPool} from '../runtime/shell-pool.mjs'

async function workspace(t, pool = new ShellPool()) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'pl-terminal-')))
  const api = createAPI(home, pool)
  t.after(async () => { await api.close(); fs.rmSync(home,{recursive:true,force:true}) })
  const post = (pathname,body,event) => api.route({pathname:'/v1/'+pathname,method:'POST',
    signal:new AbortController().signal, json:async()=>body,format:event?'ndjson':'json',event})
  for(const id of ['a','b']) await post('workspaces',{id})
  const {sid} = await post('terminal/sessions',{projectId:'a'})
  const valid=previewId=>api.route({method:'HEAD',pathname:'/v1/previews/'+previewId+'/',head:status=>status})
  return {post,valid,session:'terminal/sessions/'+sid}
}

test('P2B direct Node streams both descriptors before exit and does not leak redirected data', {timeout:10000}, async t=>{
  const {session,post}=await workspace(t)
  const received=[]
  let cancelling
  await post(session+'/run',{command:"node -e 'console.log(\"first\");console.error(\"second\");setInterval(()=>{},500)'"},async e=>{
    received.push(e)
    if(received.some(m=>m.text==='first\n') && received.some(m=>m.text==='second\n')){
      cancelling??=post(session+'/cancel',{})
    }
  })
  assert.equal(received.at(-1).type,'exit')
  assert.equal(received.at(-1).cancelled,true)
  const other=[]
  await post(session+'/run',{command:"node -p 123 > file"}, async e=>other.push(e))
  assert.deepEqual(other.map(e=>e.type),['started','exit'])
})

test('P2B dev port belongs to the live project and is revoked on cancellation',{timeout:10000},async t=>{
  const probe=net.createServer()
  try { probe.listen(0,'127.0.0.1'); await once(probe,'listening') }
  catch(error) {
    if(!process.env.CI&&['EPERM','EACCES'].includes(error.code))return t.skip('Loopback denied by host')
    throw error
  } finally { probe.close() }
  const {session,post}=await workspace(t)
  const opening=Promise.withResolvers()
  const run=post(session+'/run',{command:"node -e 'require(\"node:http\").createServer().listen(0,\"127.0.0.1\")'"},async e=>{
    if(e.type==='listening')opening.resolve(e.port)
    if(e.type==='exit')opening.reject(Error('Missing listener registration'))
  })
  const devPort=await opening.promise
  const preview=(projectId,port)=>post('previews',{projectId,mode:'dev',devPort:port})
  try {
    assert.equal((await preview('a',devPort)).devPort,devPort)
    await assert.rejects(preview('b',devPort),{status:403})
    await assert.rejects(preview('a',devPort+1),{status:403})
  } finally { await post(session+'/cancel',{}); await run }
  await assert.rejects(preview('a',devPort),{status:403})
})

test('P2B preview authorization requires a live listener in the same session and workspace',async t=>{
  const pool = {async close(){}, async exec(roots,command,{onListener,signal}) {
    onListener(31337,true)
    await once(signal,'abort')
    onListener(31337,false)
    return {exitCode:130}
  }}
  const {session,post,valid}=await workspace(t,pool)
  const opening=Promise.withResolvers()
  const run=post(session+'/run',{command:'node app.js'},async event=>{
    if(event.type==='listening')opening.resolve()
  })
  await opening.promise
  const preview=(projectId,devPort)=>post('previews',{projectId,mode:'dev',devPort})
  const record=await preview('a',31337)
  try {
    assert.equal(record.devPort,31337)
    assert.equal(await valid(record.previewId),204)
    await assert.rejects(preview('b',31337),{status:403})
    await assert.rejects(preview('a',31338),{status:403})
  } finally { await post(session+'/cancel',{}); await run }
  await assert.rejects(valid(record.previewId),{status:403})
  await assert.rejects(preview('a',31337),{status:403})
})

test('P2B shell stdout and stderr arrive before sleep, quoted delimiters and pipes retain shell semantics', {timeout:5000},async t=>{
  const {session,post}=await workspace(t)
  const output=[]
  await post(session+'/run',{command:'echo start; echo warning >&2; sleep 8; echo unreachable'},async e=>{
    output.push(e)
    if(e.type==='stderr')await post(session+'/cancel',{})
  })
  assert.equal(output.at(-1).cancelled,true)
  assert.equal(output[1].text,'start\n')
  assert.equal(output[2].text,'warning\n')
  assert(!output.some(e=>e.text?.includes('unreachable')))
  const events=[]
  await post(session+'/run',{command:'echo "a;b" | tr a-z A-Z; echo done'},async e=>events.push(e))
  assert.equal(events.filter(e=>e.type==='stdout').map(e=>e.text).join(''),'A;B\ndone\n')
})
