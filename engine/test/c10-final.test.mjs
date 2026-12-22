import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { once } from 'node:events'
import { Worker, MessageChannel } from 'node:worker_threads'
import { startNodeWorker, readToEnd } from '../runtime/node-worker.mjs'
import { Workspaces } from '../api/workspaces.mjs'
import { createAPI } from '../api/index.mjs'
import { readChunks } from '../api/fs.mjs'
import { withMiniapp } from '../api/miniapps.mjs'
import { limitedWorker } from '../runtime/worker-budget.mjs'
import { runGit } from '../runtime/git/index.mjs'
import { spawnSync } from '../runtime/child-process.mjs'
import { PocketLabZCodeHost } from '../zcode/host.mjs'

function scratch(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'plb-final-')))
  t.after(() => {
    function unlock(dir) {
      fs.chmodSync(dir, 0o700)
      for (const item of fs.readdirSync(dir, {withFileTypes:true}))
        if (item.isDirectory()) unlock(path.join(dir,item.name))
    }
    unlock(home)
    fs.rmSync(home, {recursive:true, force:true})
  })
  return home
}

test('C10 raw Worker has no native constructor in either prototype chain', async () => {
  const defaults = new URL('../runtime/worker-defaults.mjs', import.meta.url)
  const worker = new Worker(`
    const threads = require('node:worker_threads'), assert = require('node:assert/strict')
    const original = threads.Worker
    import(${JSON.stringify(defaults.href)}).then(async mod => {
      mod.installWorkerDefaults()
      const {Worker} = threads
      assert.notEqual(Worker, original)
      assert.equal(Object.getPrototypeOf(Worker), Function.prototype)
      assert.equal(Object.getPrototypeOf(Worker.prototype), Object.prototype)
      assert.equal((await import('node:worker_threads')).Worker, Worker)
      assert.throws(() => new Worker('', {eval:true}), {code:'EACCES'})
      assert.throws(() => new (Object.getPrototypeOf(Worker))('', {eval:true}), TypeError)
    })
  `, {eval:true, workerData:{writable:['/work']}})
  assert.deepEqual(await once(worker, 'exit'), [0])
})

test('C10 signal guard calls OS only for an exact self probe', async () => {
  const worker = new Worker(`
    const assert = require('node:assert/strict')
    const probes = [], native = []
    process._kill = (...args) => { native.push(args); return 0 }
    process.kill = (...args) => { probes.push(args); return true }
    process.env.DSH_IOS_PROCESS = 'fixture'
    require(require('node:worker_threads').workerData)
    for (const pid of [0,-1,-process.pid,process.pid+1,String(process.pid)]) {
      for (const signal of [0, 'SIGTERM', 'SIGKILL']) assert.throws(()=>process.kill(pid, signal), {code:'EPERM'})
    }
    assert.throws(()=>process.kill(process.pid,'bad'), {code:'ERR_UNKNOWN_SIGNAL'})
    assert(process.kill(process.pid,0))
    let caught = false
    process.once('SIGTERM',()=>caught=true)
    process.kill(process.pid,'SIGTERM')
    assert(caught)
    assert.deepEqual(probes, [[process.pid,0]])
    const self = process.pid
    Object.defineProperty(process,'pid',{value:self+1})
    for (const pid of [self,0,-1,-self,self+1,String(self)]) {
      for (const signal of [0,9,15,'0',null,undefined]) {
        if (pid===self && signal===0) assert.equal(process._kill(pid,signal),0)
        else assert.throws(()=>process._kill(pid,signal),{code:'EPERM'})
      }
    }
    assert.deepEqual(native, [[self,0]])
  `, {eval:true,workerData:path.resolve(import.meta.dirname, '../runtime/self-signal.cjs')})
  assert.deepEqual(await once(worker,'exit'),[0])
})

test('C10 restricted Node child locks native kill and ignores forged pid', async t => {
  const cwd = scratch(t)
  const child = startNodeWorker({cwd, writable:[cwd], env:{HOME:cwd}, code:`
    const assert = require('node:assert/strict')
    const self = process.pid
    assert.equal(Reflect.set(process,'_kill',()=>0),false)
    assert.equal(Reflect.deleteProperty(process,'_kill'),false)
    assert.equal(process._kill(self,0),0)
    assert.equal(process.kill(self,0),true)
    Object.defineProperty(process,'pid',{value:self+1})
    for(const pid of [process.pid,0,-self,'0']) {
      assert.throws(()=>process.kill(pid,0),{code:'EPERM'})
      assert.throws(()=>process._kill(pid,0),{code:'EPERM'})
    }
    assert.throws(()=>process._kill(self,require('node:os').constants.signals.SIGWINCH),{code:'EPERM'})
    console.log('guarded')
  `})
  let err='', out=''
  child.stderr.on('data',buf=>err+=buf)
  child.stdout.on('data',buf=>out+=buf)
  const [code] = await Promise.all([child.exited,readToEnd(child.stderr),readToEnd(child.stdout)])
  assert.equal(code,0,err)
  assert.equal(out,'guarded\n')
})

test('C10 six consecutive sync helpers reuse only the fourth slot', async t => {
  const cwd = scratch(t)
  const live = Array.from({length:3},()=>limitedWorker('setInterval(()=>{},1000)',{eval:true}))
  t.after(()=>Promise.all(live.map(worker=>worker.terminate())))
  for (let i=0;i<6;i++) {
    const result=spawnSync('echo',[String(i)],{cwd,env:{HOME:cwd},encoding:'utf8'})
    assert.equal(result.status,0,result.stderr)
    assert.equal(result.stdout,i+'\n')
  }
  live.push(limitedWorker('setInterval(()=>{},1000)',{eval:true}))
  await once(live.at(-1),'online')
  assert.throws(()=>spawnSync('echo',['no'],{cwd}),{code:'EAGAIN'})
})

test('C10 parent exit leaves a live descendant counted and releases only its own slot', async t => {
  // Keep a descendant in an independent isolate so Node cannot tear it down
  // automatically when the parent exits. Both retain the actual shared table.
  const children = []
  t.after(()=>Promise.all(children.map(w => w.terminate())))
  const parent = limitedWorker(`
    const {workerData:d,parentPort:p} = require('node:worker_threads')
    p.postMessage({slots:d.slots,owner:d.owner})
    p.once('message',()=>{})
  `, {eval:true})
  children.push(parent)
  const [data] = await once(parent,'message')
  const budget = new URL('../runtime/worker-budget.mjs', import.meta.url)
  const childHost = new Worker(`
    import(${JSON.stringify(budget.href)}).then(({limitedWorker})=>{
      const child = limitedWorker('setInterval(()=>{},1000)', {eval:true})
      const p = require('node:worker_threads').parentPort
      child.once('online',()=>p.postMessage('live'))
      p.once('message',async()=>{await child.terminate();p.postMessage('done')})
    })
  `, {eval:true,workerData:data})
  children.push(childHost)
  await once(childHost,'message')
  const exited = once(parent,'exit')
  parent.postMessage('exit')
  await exited
  assert.equal(data.slots.slice(0,4).filter(Boolean).length,1)
  for (let n=0;n<3;n++) children.push(limitedWorker('setInterval(()=>{},1000)',{eval:true}))
  assert.throws(()=>limitedWorker('',{eval:true}),{code:'EAGAIN'})
  assert.throws(()=>spawnSync('echo',['x']),{code:'EAGAIN'})
  childHost.postMessage('stop')
  await once(childHost,'message')
  const next = limitedWorker('',{eval:true})
  await once(next,'exit')
})

test('C10 sync helper crash wakes an actually blocked caller', {timeout:7000}, async () => {
  const flag = new Int32Array(new SharedArrayBuffer(4))
  const worker = limitedWorker(new URL('../runtime/sync-helper.mjs',import.meta.url),{workerData:{flag}})
  const error = once(worker,'error')
  const {port1,port2} = new MessageChannel()
  try {
    worker.postMessage({request:null,port:port2},[port2])
    assert.notEqual(Atomics.wait(flag,0,0,4000),'timed-out')
    assert.equal(Atomics.load(flag,0),-1)
    await error
  } finally { port1.close(); port2.close(); await worker.terminate() }
})

test('C10 plan and guarded survive eviction and restart, including MCP preapproval', async t => {
  const home = scratch(t)
  let host = await PocketLabZCodeHost.open({home})
  t.after(()=>host.close())
  const sid = await host.create(home)
  for (const mode of ['plan','guarded']) {
    await host.create(home,{sessionId:sid,mode})
    await host.release(sid)
    await host.create(home,{sessionId:sid})
    assert.equal(host.get(sid).mode,mode)
    await host.close()
    host = await PocketLabZCodeHost.open({home})
    await host.create(home,{sessionId:sid})
    assert.equal(host.get(sid).mode,mode)
    const policy = host.get(sid).app.runtime.permissionService
    for (const toolName of ['mcp__demo__ping','Write','Edit','Bash','NewExecutor']) {
      const result = policy.checkPermission({toolName, mode:'yolo', input:{}})
      if (mode==='plan') assert.equal(result.decision,'deny')
      else {
        assert.equal(result.decision,'ask')
        assert.equal(result.approvalMode,'user-once')
      }
    }
  }
})

test('C10 git mv checks protected files and hardlinks, global reads forward no home', async t => {
  const home = scratch(t), cwd = path.join(home,'workspace'), calls = []
  fs.mkdirSync(cwd)
  fs.writeFileSync(path.join(cwd,'source'),'test')
  fs.linkSync(path.join(cwd,'source'),path.join(cwd,'hard'))
  const driver = { async run(op, args) {
    calls.push([op,args])
    return {json:JSON.stringify(op==='discover'?{gitdir:cwd,commondir:cwd,workdir:cwd}:[])}
  }}
  const run = (...args)=>runGit(args,{cwd,env:{HOME:home},writable:[cwd],driver})
  for (const name of ['.env','.envrc','.envbackup','.netrc','.ios/a','.pocketlab/b','.zcode/c','hard']) {
    for (const pair of [[name,'out'],['out',name]]) assert.match((await run('mv',...pair)).stderr,/protected/)
  }
  assert.equal(calls.some(([op])=>op==='mv'),false)
  for (const args of [['--list'],['--get','user.name'],['list'],['get','user.name']]) {
    await run('config','--global',...args)
    assert.equal(calls.at(-1)[0],'config')
    assert(!calls.at(-1)[1].some(a=>a.startsWith('home=')))
    assert(!fs.existsSync(path.join(home,'.gitconfig')))
  }
})

async function project(t, pool = {}) {
  const home = scratch(t)
  const api = createAPI(home,{async close(){},async evict(){},...pool})
  t.after(()=>api.close())
  const route = (pathname, data = {}, method = 'POST') => api.route({
    method, pathname:'/v1/'+pathname, query:{}, json:async()=>data,
    signal:new AbortController().signal, format:'json',
  })
  await route('workspaces',{id:'p',files:{'index.html':'initial'}})
  return {home, root:path.join(home,'workspaces/p'), route}
}

test('C10 trailing slash delete locks writers, drains terminal and allows both cancel routes', async t => {
  const start=Promise.withResolvers(), aborted=Promise.withResolvers(), finish=Promise.withResolvers()
  const {root,route}=await project(t,{async exec(_,cmd,{signal}) {
    start.resolve()
    await once(signal,'abort')
    aborted.resolve()
    await finish.promise
    assert(fs.existsSync(root))
    return {exitCode:130}
  }})
  const {sid}=await route('terminal/sessions',{projectId:'p'})
  const agent=await route('agent/sessions',{projectId:'p'})
  const session='terminal/sessions/'+sid
  await assert.rejects(route('workspaces/p//extra',{},'DELETE'),{status:403})
  await assert.rejects(route('workspaces/p/fs/read/extra',{},'DELETE'),{status:404})
  const run=route(session+'/run',{command:'echo blocked'})
  await start.promise
  const removal=route('workspaces/%70/',{},'DELETE')
  try {
    await aborted.promise
    assert(fs.existsSync(root))
    await assert.rejects(route('workspaces/p',{},'DELETE'),{status:409})
    await assert.rejects(route('workspaces/p/fs/write',{path:'x',content:'x'}),{status:409})
    assert.equal((await route(session+'/cancel/')).ok,true)
    await route('agent/sessions/'+agent.sid+'/cancel').catch(e=>assert.equal(e.status,404))
  } finally { finish.resolve() }
  assert.equal((await run).cancelled,true)
  await removal
  assert(!fs.existsSync(root))
})

test('C10 transactional restore swaps types, prunes empties, preserves excluded paths and rolls back', async t=>{
  const {root,route}=await project(t)
  const at=name=>path.join(root,name)
  fs.mkdirSync(at('folder'))
  fs.writeFileSync(at('folder/item'),'snapshot')
  fs.chmodSync(at('folder/item'),0o755)
  fs.mkdirSync(at('empty'))
  fs.writeFileSync(at('z'),'file')
  for(const dir of ['node_modules','.ios','.pocketlab','.zcode']) {
    fs.mkdirSync(at(dir))
    fs.writeFileSync(at(dir+'/keep'),'untouched')
  }
  const url='workspaces/p/snapshots'
  const snapshot=await route(url)
  fs.rmSync(at('folder'),{recursive:true})
  fs.writeFileSync(at('folder'),'local')
  fs.unlinkSync(at('index.html'))
  fs.mkdirSync(at('index.html'))
  fs.writeFileSync(at('index.html/child'),'local')
  fs.rmdirSync(at('empty'))
  fs.mkdirSync(at('spare/nested'),{recursive:true})
  fs.unlinkSync(at('z'))
  fs.mkdirSync(at('z/node_modules'),{recursive:true})
  await assert.rejects(route(url+'/restore',snapshot),{status:409})
  assert.equal(fs.readFileSync(at('folder'),'utf8'),'local')
  assert.equal(fs.readFileSync(at('index.html/child'),'utf8'),'local')
  assert(fs.existsSync(at('spare/nested')))
  assert(!fs.existsSync(at('empty')))
  fs.rmdirSync(at('z/node_modules'))
  await route(url+'/restore',snapshot)
  assert.equal(fs.readFileSync(at('folder/item'),'utf8'),'snapshot')
  assert.equal(fs.statSync(at('folder/item')).mode & 0o777,0o700)
  assert.equal(fs.statSync(at('index.html')).mode & 0o777,0o600)
  assert.equal(fs.readFileSync(at('index.html'),'utf8'),'initial')
  assert(fs.existsSync(at('empty')))
  assert(!fs.existsSync(at('spare')))
  for(const dir of ['node_modules','.ios','.pocketlab','.zcode'])
    assert.equal(fs.readFileSync(at(dir+'/keep'),'utf8'),'untouched')
  assert.deepEqual((await route(url+'/diff',snapshot)).changes,[])
})

test('C10 startup reverses interrupted restore and cleans committed backups',async t=>{
  for(const phase of ['backup','install','commit']) {
    const home=scratch(t)
    const worker=new Worker(`
      const {workerData:home}=require('node:worker_threads'), fs=require('node:fs')
      import(${JSON.stringify(new URL('../api/index.mjs',import.meta.url).href)}).then(async ({createAPI})=>{
        const api=createAPI(home,{})
        const post=(name,data)=>api.route({pathname:'/v1/workspaces'+name,method:'POST',json:async()=>data})
        await post('',{id:'p',files:{'nested/file':'snapshot'}})
        const snap=await post('/p/snapshots')
        fs.writeFileSync(home+'/workspaces/p/nested/file','local')
        const rename=fs.renameSync, unlink=fs.unlinkSync
        fs.renameSync=(src,dest)=>{
          rename(src,dest)
          if ('${phase}'==='backup' && dest.endsWith('/old-0')) process.exit(77)
          if ('${phase}'==='install' && dest.endsWith('/nested/file')) process.exit(77)
        }
        fs.unlinkSync=file=>{
          unlink(file)
          if ('${phase}'==='commit' && file.endsWith('/journal.json')) process.exit(77)
        }
        await post('/p/snapshots/restore',snap)
      })
    `,{eval:true,workerData:home})
    assert.deepEqual(await once(worker,'exit'),[77])
    const root=path.join(home,'workspaces/p')
    if(phase==='backup') {
      fs.rmdirSync(path.join(root,'nested'))
      fs.rmdirSync(root)
    }
    const ws=new Workspaces(home)
    try {
      assert.equal(fs.readFileSync(path.join(ws.resolve('p'),'nested/file'),'utf8'),phase==='commit'?'snapshot':'local')
      assert(!fs.readdirSync(ws.data).some(name=>name.startsWith('restore-')))
    } finally { ws.db.close() }
  }
})

test('C10 invalid UTF-8 and NUL do not charge text budget, diff caps rows, fd rejects links and excess',async t=>{
  const {root,route}=await project(t)
  const url='workspaces/p/snapshots', snapshot=await route(url)
  for(const [name,byte] of [['a',0],['b',255]]) fs.writeFileSync(path.join(root,name),Buffer.alloc(256<<10,byte))
  fs.writeFileSync(path.join(root,'c'),'text')
  for(let n=0;n<501;n++)fs.writeFileSync(path.join(root,'d'+n),'x')
  const diff=await route(url+'/diff',snapshot)
  assert.equal(diff.changes.length,500)
  assert(diff.truncated)
  assert.equal(diff.changes[2].after,'text')
  const file=path.join(root,'index.html')
  await assert.rejects(readChunks(file,undefined,1).next(),{status:413})
  fs.linkSync(file,path.join(root,'alias'))
  await assert.rejects(readChunks(file).next(),{status:403})
  for(const format of ['html','zip'])await assert.rejects(route('exports',{projectId:'p',format,entry:'index.html'}),{status:403})
  await assert.rejects(route(url),{status:403})
})

test('C10 invalid MiniApps do not block deletion, same-ID mutations and export are exclusive',async t=>{
  const {home,root,route}=await project(t)
  const app=await route('miniapps',{projectId:'p',id:'one'})
  const base=path.join(home,'miniapps')
  for(const id of ['bad_name','broken']){
    fs.mkdirSync(path.join(base,id))
    fs.writeFileSync(path.join(base,id,'manifest.json'),'{bad')
  }
  await withMiniapp(home,'one',async()=>{
    await assert.rejects(route('miniapps/one',{},'DELETE'),{status:409})
    await assert.rejects(route('miniapps/one/publish',{projectId:'p'}),{status:409})
    await assert.rejects(route('exports',{projectId:'p',format:'zip',miniappId:app.id}),{status:409})
  })
  await route('workspaces/p/',{},'DELETE')
  assert(!fs.existsSync(root))
  assert(!fs.existsSync(path.join(base,'one')))
  assert(fs.existsSync(path.join(base,'broken')))
})
