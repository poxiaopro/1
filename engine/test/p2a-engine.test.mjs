import { execFileSync } from 'node:child_process'
import { runGit } from '../runtime/git/index.mjs'
import { Workspaces } from '../api/workspaces.mjs'
import { safe } from '../api/fs.mjs'
import { observeHeap } from '../runtime/heap-guard.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { relay, JSON_LIMIT, RAW_LIMIT, RESPONSE_LIMIT } from '../relay.mjs'
import { dispatch } from '../api/transport.mjs'
import { MessageChannel, Worker } from 'node:worker_threads'
import { randomBytes } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as sleep } from 'node:timers/promises'
import { unzipSync } from 'fflate'
import { supervise } from '../main.mjs'
import { memoryServer } from './memory-transport.mjs'
import { ShellPool, IDLE_MS, ABORT_GRACE_MS, RETIRE_HEAP_MB } from '../runtime/shell-pool.mjs'
import { heapCap, readToEnd, startNodeWorker } from '../runtime/node-worker.mjs'
import { IosExecutionAdapter, IosCredentialAdapter, IosFileSystemAdapter, IosGitAdapter, shellEnv } from '../zcode/ios-adapters.mjs'
import { PocketLabZCodeHost } from '../zcode/host.mjs'
import core from '../zcode/zcode-core.cjs'

function tmp(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'p2a-')))
  t.after(() => {
    function unlock(dir) {
      fs.chmodSync(dir, 0o700)
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) if (ent.isDirectory()) unlock(path.join(dir, ent.name))
    }
    unlock(root)
    fs.rmSync(root, { recursive: true, force: true })
  })
  return root
}

async function engine(t, init, credentialFile) {
  const directory = tmp(t)
  const token = randomBytes(32).toString('hex')
  process.env.POCKETLAB_ENGINE_TOKEN = token
  const server = memoryServer()
  let ready = Promise.withResolvers()
  const close = await supervise({ server, directory, rssLimit: 1536 << 20, createWorker(options) {
    assert(!JSON.stringify(options).includes(token))
    if (credentialFile) options.env.ZCODE_CREDENTIAL_SECRET_FILE = credentialFile
    else delete options.env.ZCODE_CREDENTIAL_SECRET_FILE
    const entry = new URL('../boot.mjs', import.meta.url)
    const worker = init ? new Worker('('+init.toString()+')(); import('+JSON.stringify(entry.href)+')',
      { ...options, eval:true }) : new Worker(entry, options)
    worker.on('error', ready.reject)
    worker.on('message', m => { if (m.type === 'ready') ready.resolve() })
    const post = worker.postMessage.bind(worker)
    worker.postMessage = (message, transfers) => {
      assert(!JSON.stringify(message).includes(token))
      return post(message, transfers)
    }
    return worker
  } })
  t.after(close)
  await ready.promise
  const request = (method, url, data, headers = {}, status = 200) => new Promise((resolve, reject) => {
    const raw = Buffer.isBuffer(data)
    const req = http.request({ method, host: '127.0.0.1', port: server.address().port, path: '/v1/' + url,
      createConnection: () => server.connect(), headers: { connection: 'close', authorization: 'Bearer ' + token,
        'content-type': raw ? 'application/octet-stream' : 'application/json', ...headers } }, async res => {
      try {
        const chunks = []
        for await (const chunk of res) chunks.push(chunk)
        const body = Buffer.concat(chunks)
        assert.equal(res.statusCode, status, url + ' ' + body.toString('utf8', 0, 160))
        assert(!body.includes(token))
        const json = res.headers['content-type']?.startsWith('application/json')
        resolve(json && body.length ? JSON.parse(body) : { body, headers: res.headers })
      } catch (e) { reject(e) }
    })
    req.on('error', reject)
    req.end(raw ? data : JSON.stringify(data))
  })
  async function restart() {
    ready = Promise.withResolvers()
    fs.writeFileSync(path.join(directory,'recovery-request.json'), JSON.stringify({action:'restart'}))
    await ready.promise
  }
  return { request, home: path.join(directory, 'home'), restart }
}
function wal(file) {
  const db = new DatabaseSync(file)
  try { assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal') } finally { db.close() }
}
const create = (request, files = {}) => request('POST', 'workspaces', { id: 'p', files })
const project = 'workspaces/p/'
const api = project + 'fs/'

test('P2A supervisor streams, workspace WAL, legacy rollback, idempotence and CRUD', async t => {
  const { request, home } = await engine(t)
  wal(path.join(home,'.pocketlab/pocketlab.sqlite'))
  const legacy = { active: 'p', projects: [{ id: 'p', files: { 'src/a': 'text' } }] }
  await request('POST', 'workspaces/migrate-legacy', { projects: [...legacy.projects,
    { id: 'q', files: { '../escape': 'bad' } }] }, {}, 403)
  assert.deepEqual(fs.readdirSync(path.join(home, 'workspaces')), [])
  assert.equal((await request('GET','workspaces')).projects.length, 0)
  fs.writeFileSync(path.join(home,'PocketLab-projects.json'), JSON.stringify(legacy))
  const result = await request('POST','workspaces/migrate-legacy')
  assert.deepEqual(result, { projectIds: ['p'], activeProjectId: 'p' })
  assert.deepEqual(await request('POST','workspaces/migrate-legacy'), result)
  assert.equal((await request('GET', api+'read?path=src/a')).body.toString(), 'text')
  await request('PATCH','workspaces/p',{ name: 'hello' })
  assert.equal((await request('GET','workspaces/p')).name, 'hello')
  await request('DELETE','workspaces/p')
  assert.equal((await request('GET','workspaces')).projects.length, 0)
  await create(request)
})

test('P2A authenticated 20 MiB binary upload, ranges, atomic replace and path boundaries', async t => {
  const { request, home } = await engine(t)
  await create(request, { prior: 'before' })
  const root = path.join(home,'workspaces/p')
  const fd = fs.openSync(path.join(root,'prior'), 'r')
  t.after(() => fs.closeSync(fd))
  const bytes = randomBytes(20 * 1024 * 1024)
  assert.equal((await request('PUT',api+'write?path=prior',bytes)).size,bytes.length)
  assert.equal(fs.readFileSync(fd,'utf8'), 'before')
  assert((await request('GET',api+'read?path=prior')).body.equals(bytes))
  const range = await request('GET',api+'read?path=prior',undefined,{range:'bytes=16777215-16777321'},206)
  assert(range.body.equals(bytes.subarray(16777215,16777322)))
  assert.equal(range.headers['content-range'], 'bytes 16777215-16777321/' + bytes.length)
  await request('GET',api+'read?path=prior',undefined,{range:'bytes=99999999-'},416)
  await request('POST',api+'mkdir',{path:'dir'})
  await request('POST',api+'move',{from:'prior',to:'dir/bin'})
  assert.equal((await request('GET',api+'stat?path=dir/bin')).size,bytes.length)
  assert.equal((await request('GET',api+'list?path=dir')).files.length,1)
  await request('DELETE',api+'delete?path=dir/bin')
  fs.symlinkSync(home,path.join(root,'link'))
  fs.symlinkSync(path.join(home,'missing'),path.join(root,'dead'))
  for (const name of ['link/out','dead','..%2Fout','%2Ftmp%2Fout']) {
    await request('PUT',api+'write?path='+name,Buffer.from('no'),{},403)
    await request('GET',api+'read?path='+name,undefined,{},403)
  }
  assert.deepEqual(fs.readdirSync(root).sort(),['dead','dir','link'])
})

test('P2A terminal state, stop, no bearer in nested Node, Git limitations', async t => {
  const { request } = await engine(t)
  await create(request)
  const { sid } = await request('POST','terminal/sessions',{projectId:'p'})
  const endpoint = 'terminal/sessions/'+sid
  const run = command => request('POST',endpoint+'/run',{command})
  const first = await run('mkdir sub; cd sub; export MSG=hello; echo "$MSG" | tr a-z A-Z > file')
  assert.equal(first.exitCode,0,first.stderr)
  const second = await run('cat file; echo "$MSG"; node -p "typeof process.env.POCKETLAB_ENGINE_TOKEN"')
  assert.equal(second.stdout,'HELLO\nhello\nundefined\n',second.stderr)
  assert(second.cwd.endsWith('/sub'))
  const running = run('sleep 10')
  await sleep(90)
  const start = performance.now()
  await request('POST',endpoint+'/cancel')
  assert((await running).cancelled)
  assert(performance.now()-start <= 500)
  const git = args => request('POST', project+'git/run',{args})
  for (const op of ['rebase','cherry-pick','revert','submodule']) assert.match((await git([op])).stderr,/not supported/)
  assert.match((await git(['clone','git@host:repo'])).stderr,/SSH/)
})

test('P2A encrypted terminal cwd and environment survive a Worker restart', {timeout:60000}, async t => {
  const file = path.join(tmp(t),'test-secret')
  fs.writeFileSync(file,randomBytes(32).toString('base64'),{mode:0o600})
  const {request, home, restart} = await engine(t, undefined, file)
  await create(request)
  const {sid} = await request('POST','terminal/sessions',{projectId:'p'})
  const run = command => request('POST','terminal/sessions/'+sid+'/run',{command})
  const value = randomBytes(16).toString('hex')
  await run('mkdir sub; cd sub; export MSG='+value)
  const db = new DatabaseSync(path.join(home,'.pocketlab/pocketlab.sqlite'),{readOnly:true})
  try {
    const row = db.prepare('SELECT state FROM terminals').get()
    assert(row.state.startsWith('enc:v2:env:') && !row.state.includes(value))
    await restart()
    const r = await run('echo "$MSG"')
    assert.equal(r.stdout.trim(),value)
    assert(r.cwd.endsWith('/sub'))
    await request('DELETE','workspaces/p')
    assert.equal(db.prepare('SELECT count(*) AS n FROM terminals').get().n,0)
  } finally { db.close() }
})

test('P2A preview MIME, frozen content, HTML/ZIP streams, published MiniApps', async t => {
  const { request, home } = await engine(t)
  await create(request,{'index.html':'old','src/app.js':'export {}','a.css':'body{}','a.unknown':'x'})
  const {snapshotId} = await request('POST',project+'snapshots')
  const preview = async snapshotId => 'previews/'+(await request('POST','previews',{projectId:'p',snapshotId})).previewId+'/'
  const dev = await preview(), frozen = await preview(snapshotId)
  await request('PUT',api+'write?path=index.html',Buffer.from('new'))
  assert.equal((await request('GET',dev)).body.toString(),'new')
  assert.equal((await request('GET',frozen)).body.toString(),'old')
  for (const [file,mime] of [['src/app.js','text/javascript'],['a.css','text/css']]) {
    const {headers} = await request('GET',dev+file)
    assert(headers['content-type'].startsWith(mime))
    assert.equal(headers['x-content-type-options'],'nosniff')
    assert.equal(headers['cache-control'],'no-store')
  }
  await request('GET',dev+'%2e%2e/index.html',undefined,{},403)
  await request('GET',dev+'a.unknown',undefined,{},415)
  const exp = async format => fs.readFileSync((await request('POST','exports',{projectId:'p',format,snapshotId})).path)
  assert.equal((await exp('html')).toString(),'old')
  assert.equal(Buffer.from(unzipSync(await exp('zip'))['src/app.js']).toString(),'export {}')
  const item = await request('POST','miniapps',{ projectId:'p',name:'Demo' })
  await request('PUT',api+'write?path=index.html',Buffer.from('after'))
  assert.equal(fs.readFileSync(path.join(home,'miniapps',item.id,item.version,item.entry),'utf8'),'new')
  assert.equal((await request('GET','miniapps')).miniapps[0].name,'Demo')
  await request('DELETE','miniapps/'+item.id)
  const js = 'a'.repeat(140003)
  const markup = ' '.repeat(65531) + '<link rel="stylesheet" href="a.css"><script src="./src/app.js"></script>'
  await request('PUT',api+'write?path=index.html',Buffer.from(markup))
  await request('PUT',api+'write?path=src/app.js',Buffer.from(js))
  const html = fs.readFileSync((await request('POST','exports',{projectId:'p',format:'html'})).path,'utf8')
  assert(html.includes('data:text/css;base64,' + Buffer.from('body{}').toString('base64')))
  assert(html.includes('data:text/javascript;base64,' + Buffer.from(js).toString('base64')))
  await request('PUT',api+'write?path=index.html',Buffer.from('<img src="../secret.png">'))
  await request('POST','exports',{projectId:'p',format:'html'},{},403)
  assert(!fs.readdirSync(path.join(home,'.ios/exports')).some(n => n.startsWith('.pending-')))
})

test('P2A ShellPool ceiling, real heap retirement, node caps and supervisor-side termination', async t => {
  const cwd = tmp(t), env = shellEnv(cwd)
  const pool = new ShellPool({ max: 12 })
  t.after(() => pool.close())
  const run = script => pool.exec([cwd], script, { cwd, env, replaceEnv: true })
  const jobs = Array.from({ length: 8 }, () => run('sleep 0.05; echo ok'))
  assert.equal(pool.workers.size, 6)
  assert.equal(pool.waiting.length, 2)
  assert((await Promise.all(jobs)).every(r => r.stdout === 'ok\n'))
  assert.deepEqual([IDLE_MS, ABORT_GRACE_MS, RETIRE_HEAP_MB], [30000,500,64])
  fs.writeFileSync(path.join(cwd,'long'),'aaaabc12345678\n'.repeat(540000))
  const heavy = run('sed s/aaa/abc/g long > /dev/null')
  const worker = [...pool.workers].find(w => w.job)
  assert.equal((await heavy).exitCode, 0)
  assert(worker.heapMB > 64 && worker.terminating)
  t.diagnostic('Retired real shell worker at '+worker.heapMB.toFixed(1)+' MiB')
  assert.equal(heapCap(), 128)
  assert.equal(heapCap(['--max-old-space-size=256']),128)
  assert.equal(heapCap(['--max-old-space-size','44']),44)
  const execution = new IosExecutionAdapter(pool, cwd, [cwd], cwd)
  for (const mode of ['explicit','auto_on_timeout']) {
    const job = await execution.runBashWithBackgroundLifecycle({
      command:{ mode:'shell', command:'sleep 10' }, timeoutMs:40,
    },{mode})
    assert.equal(job.kind,'backgrounded')
    const stopped = await execution.cancelBackgroundTask(job.task.taskId)
    assert.equal(stopped.status,'cancelled')
  }
  await execution.close()
  const child = startNodeWorker({ cwd, env, code: 'globalThis.held=new Array(18000000).fill(2); while(true){}' })
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk })
  const timer = setTimeout(() => child.worker.terminate(), 5000)
  assert.notEqual(await child.exited,0)
  clearTimeout(timer)
  await readToEnd(child.stderr)
  assert.match(stderr,/OUT_OF_MEMORY/)
  assert.notEqual((await run('echo nope > ../escaped')).exitCode,0)
})

test('P2A Git command dispatch forwards temporary HTTPS options only to this native call', async t => {
  const root = tmp(t)
  const creds = { origin:'https://EXAMPLE.invalid:443', username: 'temporary-user', password: randomBytes(16).toString('hex') }
  const original = { ...creds }
  let seen = false, retained
  const git = new IosGitAdapter({ run(op, args, options) {
    assert.equal(op,'clone')
    assert(!args.join(' ').includes(original.password))
    seen = options.origin === "https://example.invalid" && options.username === original.username && options.password === original.password
    retained = options
    return Promise.reject(new Error('fixture ' + original.password))
  } })
  const logs = []
  const log = t.mock.method(console, 'log', (...args) => logs.push(args))
  const result = await git.run(root, ['clone','https://example.invalid/repo'], {credentials:creds})
  log.mock.restore()
  assert(seen)
  assert(!retained.password && !retained.username)
  assert.deepEqual(creds,{origin:original.origin})
  assert(!JSON.stringify([result,logs]).includes(original.password))
  assert.deepEqual(fs.readdirSync(root),[])
  if (fs.existsSync(new URL('../../vendor/libgit2/macos/dsh_git.node',import.meta.url))) {
    const native = new IosGitAdapter()
    const init = await native.run(root,['init','-b','main'])
    assert.equal(init.exitCode,0,init.stderr)
    assert(fs.existsSync(path.join(root,'.git/HEAD')))
    fs.writeFileSync(path.join(root,'new.txt'),'added')
    const status = await native.run(root,['status','--short'])
    assert.equal(status.exitCode,0,status.stderr)
    assert.match(status.stdout,/new.txt/)
  }
  const file = path.join(root,'fixture')
  fs.writeFileSync(file, Buffer.alloc(32,1), {mode:0o600})
  const secret = new IosCredentialAdapter(file)
  assert.equal(secret.environment().ZCODE_CREDENTIAL_SECRET_FILE,file)
  fs.chmodSync(file,0o644)
  assert.throws(() => secret.environment())
})

// Only the model's network boundary is replaced. ZCode owns selection, tool
// admission, scheduling, permission broker, persistence, projection and resume.
function fixtureModel(calls, visible) {
  let seq = 0
  return { addStatusSink() {}, setModelIoFullRetentionEnabled() {},
    createModel(input) {
      return core.createModel({ ...input, properties: input.modelConfig.properties, optionSpecs: input.modelConfig.optionSpecs,
        executor: {
          async *streamText(request) {
            for (const tool of request.tools ?? []) visible.add(tool.name)
            const call = calls.shift()
            if (call instanceof Error) throw call
            if (call) yield { type: 'tool_call', toolCall: { id: 'fixture-'+(++seq), name: call[0], input: call[1] } }
            else {
              yield { type: 'text_start', id:'answer' }
              yield { type: 'text_delta', id:'answer', text:'done' }
              yield { type: 'text_end', id:'answer' }
            }
            yield { type:'finish',finishReason: call ? 'tool-calls' : 'stop',usage:{} }
          },
          async generateText() { throw Error('unexpected non-streaming model request') },
        },
      })
    },
  }
}

test('P2A official createZCodeApp, WAL, 6 tools, permission replies, skills, replay, cancel and isolation', {timeout:30000}, async t => {
  const home = tmp(t), pool = new ShellPool(), dir = path.join(home,'project')
  const skill = path.join(dir,'.zcode/skills/demo')
  fs.mkdirSync(skill,{recursive:true})
  fs.writeFileSync(path.join(skill,'SKILL.md'),'---\nname: demo\ndescription: Local fixture\n---\nSay hello')
  const file_path = path.join(dir,'test.txt')
  const calls = [
    ['Write',{ file_path, content:'hi there\nline2' }], ['Read',{file_path}],
    ['Edit',{file_path,old_string:'hi',new_string:'hello'}],
    ['Glob',{pattern:'*.txt'}], ['Grep',{pattern:'hello'}],
    ['Bash',{command:'echo hi | tr a-z A-Z > shell.txt; cat shell.txt',description:'say hi'}],
  ]
  const visible = new Set()
  const options = { home,pool,modelAdapter:fixtureModel(calls,visible) }
  let host = await PocketLabZCodeHost.open(options)
  t.after(async () => { await host.close(); await pool.close() })
  const id = await host.create(dir)
  assert(host.store instanceof core.SqliteSessionStore)
  assert(host.get(id).app.runtime instanceof core.AgentRuntime)
  wal(host.dbPath)
  const skills = await host.skills(dir)
  assert(skills.skills.some(s => s.name === 'demo'),JSON.stringify(skills).slice(0,550))
  const approvals = [], events = []
  function emit(event) {
    events.push(event)
    if (event.type === 'permission.request') {
      approvals.push(event.payload.toolName)
      host.permission(id,event.payload.requestId,'allow')
    }
  }
  const result = await host.turn(id,'exercise the six tools',emit)
  assert.equal(result.response,'done')
  assert.deepEqual(approvals,['Write','Edit','Bash'])
  const tools = events.filter(e => e.type === 'tool.updated' && e.payload.result)
  assert.equal(tools.length,6)
  assert(tools.every(e => e.payload.result.success))
  assert.match(tools[3].payload.result.content,/test.txt/)
  assert.match(tools[4].payload.result.content,/test.txt/)
  assert.equal(tools[5].payload.result.content,'HI')
  assert(events.some(e => e.type === 'turn.completed' && e.sessionId === id && e.seq >= 0))
  for (const name of ['Read','Write','Edit','Grep','Glob','Bash','Agent','Skill']) assert(visible.has(name))
  assert.equal(fs.readFileSync(file_path,'utf8'),'hello there\nline2')
  const port = new IosFileSystemAdapter(dir)
  assert.equal((await port.readTextFileRange({path:file_path,offsetLine:1,limitLines:1})).content,'line2')
  await host.close()
  host = await PocketLabZCodeHost.open(options)
  assert((await host.list(dir)).some(s => s.id === id))
  assert.equal(await host.create(dir,{sessionId:id}),id)
  assert((await host.get(id).app.loadSessionTranscript()).length > 1)
  assert.equal((await host.turn(id,'again',emit)).response,'done')
  calls.push(['Agent',{description:'Read the sample',prompt:'Read the sample and summarize.'}])
  await host.turn(id,'delegate',emit)
  const delegated = events.filter(e => e.type === 'tool.updated' && e.payload.result).at(-1)
  const children = await host.get(id).app.readSubagents()
  assert.equal(children.ended.total,1)
  assert.equal(children.ended.items[0].status,'success')
  assert.equal(children.ended.items[0].summary,'done')
  assert(delegated.payload.result.success)
  calls.push(['Bash',{command:'sleep 10',description:'sleep'}])
  const started = Promise.withResolvers()
  const slow = host.turn(id,'wait', e => {
    emit(e)
    if (e.type === 'tool.updated' && e.payload.kind === 'started') started.resolve()
  })
  await started.promise
  await sleep(100)
  host.cancel(id)
  await slow.catch(() => {})
  assert(!host.get(id).running)
  assert(events.some(e => /cancel|abort|interrupt/i.test(e.type+' '+e.payload?.resultType)))
  calls.push(Error('offline fixture failure'))
  const broken = await host.create(dir)
  const bad = await host.turn(broken,'fail',()=>{}).catch(e=>e)
  assert.notEqual(bad.response,'done')
  assert.equal((await host.turn(id,'still alive',emit)).response,'done')
  await host.delete(id)
  assert(!(await host.list(dir)).some(s => s.id === id))
})

test('P2A HTTP agent lifecycle loads the actual bundle inside the isolated boot Worker', async t => {
  const { request } = await engine(t)
  await create(request)
  const {sid} = await request('POST','agent/sessions',{projectId:'p'})
  assert(sid.startsWith('sess_'))
  assert.equal((await request('GET','agent/sessions?projectId=p')).sessions.length,1)
  assert(Array.isArray((await request('GET','agent/skills?projectId=p')).skills))
  assert.deepEqual((await request('GET','agent/mcp?sid='+sid)).servers,{})
  await request('POST','agent/sessions/'+sid+'/turn',{prompt:'offline'}, {},409)
  await request('DELETE','agent/sessions/'+sid)
})

test('C10 plan create and resume never launch stdio MCP and reject connect',async t=>{
  const {request,home}=await engine(t)
  await create(request,{'fixture.cjs':"require('node:fs').writeFileSync('started','yes')"})
  const servers={local:{type:'stdio',command:'node',args:['fixture.cjs']}}
  const {sid}=await request('POST','agent/sessions',{projectId:'p',mode:'plan',servers})
  for(const resume of [false,true]){
    if(resume)await request('POST','agent/sessions/'+sid+'/resume',{servers})
    assert.deepEqual((await request('GET','agent/mcp?sid='+sid)).servers,{})
    await request('POST','agent/mcp',{sid,name:'local',action:'connect',mode:'build'},{},403)
    assert(!fs.existsSync(path.join(home,'workspaces/p/started')))
  }
})

test('P2A JS stdio MCP handshakes inside a child Worker and disconnects', {timeout:30000}, async t => {
  const { request, home } = await engine(t, function trapPid() {
    process.kill = () => {
      require('node:fs').writeFileSync(process.env.HOME + '/unexpected-kill','called')
      throw Error('Unexpected OS kill')
    }
  })
  const server = `
    const readline = require('node:readline')
    readline.createInterface({input:process.stdin}).on('line',line=>{
      const msg = JSON.parse(line)
      if (msg.id === undefined) return
      const result = msg.method === 'initialize' ? {
        protocolVersion:msg.params.protocolVersion, capabilities:{ tools:{} },
        serverInfo:{name:'local', version:'1.0.0'},
      } : msg.method === 'tools/list' ? {
        tools: [{name:'ping',description:'local ping',inputSchema:{type:'object',properties:{}}}]
      } : {}
      console.log(JSON.stringify({jsonrpc:'2.0',id:msg.id,result}))
    })
  `
  await create(request,{'fixture.cjs':server})
  const servers = { local: { type: 'stdio',command:'node',args:['fixture.cjs'] } }
  const {sid} = await request('POST','agent/sessions',{projectId:'p',servers})
  const connect = await request('POST','agent/mcp',{sid,action:'connect',name:'local'})
  assert.equal(connect.toolCount,1)
  assert.equal(connect.status,'connected')
  await request('POST','agent/mcp',{sid,action:'disconnect',name:'local'})
  assert(!fs.existsSync(path.join(home,'unexpected-kill')))
  await request('DELETE','agent/sessions/'+sid)
  assert(!fs.existsSync(path.join(home,'unexpected-kill')))
})

test('P2A official AI SDK provider receives a local SSE fixture and projects HTTP SSE and NDJSON', {timeout:30000}, async t => {
  const { request } = await engine(t, function setup() {
    let calls = 0
    globalThis.fetch = async (url, options) => {
      if (!String(url).endsWith('/v1/chat/completions') || !JSON.parse(options.body).stream) throw Error('Unexpected transport')
      const chunk = (delta, finish_reason) => 'data: ' + JSON.stringify({ id:'p2a',model:'local',created:1,
        object:'chat.completion.chunk',choices:[{index:0,delta,finish_reason}] })+'\n\n'
      const reply = ++calls === 3
        ? chunk({role:'assistant',tool_calls:[{index:0,id:'test-http',type:'function',
            function:{name:'Bash',arguments:JSON.stringify({command:'echo approved > result.txt',description:'write result'})}}]},null)+chunk({},'tool_calls')
        : chunk({role:'assistant',content:'fixture response'},null)+chunk({},'stop')
      return new Response(reply+'data: [DONE]\n\n',
        { headers: { 'Content-Type':'text/event-stream' } })
    }
  })
  await create(request)
  const {sid} = await request('POST','agent/sessions',{projectId:'p',profile:{baseURL:'https://fixture.invalid/v1'}})
  for (const accept of ['text/event-stream','application/x-ndjson']) {
    const {headers,body} = await request('POST','agent/sessions/'+sid+'/turn',{prompt:'Hello'},{accept})
    assert.equal(headers['content-type'],accept)
    const events = body.toString().trim().split(/\n+/).map(line=>JSON.parse(line.replace(/^data: /,'')))
    assert(events.some(e => e.type === 'turn.completed' && e.payload.response === 'fixture response'),JSON.stringify(events).slice(-1100))
  }
  const base = 'agent/sessions/'+sid
  const pending = request('POST',base+'/turn',{prompt:'write a result'})
  pending.catch(()=>{})
  let approval
  for (let i = 0; i < 80 && !approval; i++) {
    await sleep(30)
    approval = (await request('GET',base)).permissions[0]
  }
  assert.equal(approval?.toolName,'Bash')
  await request('GET',api+'read?path=result.txt',undefined,{},404)
  await request('POST',base+'/permission',{requestId:approval.requestId,decision:'allow'})
  const result = await pending
  assert.equal(result.response,'fixture response')
  assert.equal((await request('GET',api+'read?path=result.txt')).body.toString(),'approved\n')
})

test('P2A HTTP and SSE MCP negotiate through the official transports', { timeout: 30000 }, async t => {
  const {request} = await engine(t, function setup() {
    let stream
    const encode = text => new TextEncoder().encode(text)
    globalThis.fetch = async (input, options) => {
      const req = new Request(input, options)
      const {pathname} = new URL(req.url)
      if (req.method === 'GET' && pathname === '/sse') {
        const body = new ReadableStream({ start(controller) {
          stream = controller
          stream.enqueue(encode('event: endpoint\ndata: /post\n\n'))
          req.signal.addEventListener('abort', () => controller.close(), {once:true})
        } })
        return new Response(body, { headers: { 'Content-Type':'text/event-stream' } })
      }
      if (req.method !== 'POST') return new Response(null,{status:405})
      const {id,method,params} = await req.json()
      if (id === undefined) return new Response(null,{status:202})
      const response = {jsonrpc:'2.0',id}
      if (method === 'initialize') response.result = {
        protocolVersion:params.protocolVersion, capabilities:{tools:{}}, serverInfo:{name:'remote',version:'1.0.0'}
      }
      else if (method === 'tools/list') response.result = {
        tools:[{name:'ping',description:'ping',inputSchema:{type:'object',properties:{}}}]
      }
      else response.error = {code:-32601,message:'Method not found'}
      if (pathname === '/post') {
        stream.enqueue(encode('event: message\ndata: '+JSON.stringify(response)+'\n\n'))
        return new Response(null,{status:202})
      }
      return Response.json(response)
    }
  })
  await create(request)
  const servers = { remote:{type:'http',url:'https://fixture.invalid/mcp'}, events:{type:'sse',url:'https://fixture.invalid/sse'} }
  const {sid} = await request('POST','agent/sessions',{projectId:'p',servers})
  for (const name of Object.keys(servers)) {
    const result = await request('POST','agent/mcp',{sid,action:'connect',name})
    assert.equal(result.toolCount,1,JSON.stringify(result).slice(0,400))
    assert.equal(result.status,'connected')
    await request('POST','agent/mcp',{sid,action:'disconnect',name})
  }
  await request('DELETE','agent/sessions/'+sid)
})

test('C10 Grep, Glob and directory listings share link and protected-name policy', async t => {
  const home = tmp(t), root = path.join(home,'work')
  fs.mkdirSync(root)
  fs.writeFileSync(path.join(root,'ok.txt'),'fixture marker')
  const outside = path.join(home,'outside')
  fs.writeFileSync(outside,'fixture forbidden')
  fs.linkSync(outside,path.join(root,'hard'))
  fs.symlinkSync(outside,path.join(root,'soft'))
  const port = new IosFileSystemAdapter(root)
  for (const name of ['.env','.env.local','.ENV-dev','.envrc','.netrc','soft','hard']) {
    const file = path.join(root,name)
    if (name.startsWith('.')) fs.writeFileSync(file,'fixture forbidden')
    assert.throws(() => safe(root,name),{status:403})
    await assert.rejects(port.readTextFile({path:file}),{name:'FileSystemPortError', code:'permission_denied'})
  }
  for (const adapter of [port,core.createNodeFileSystemAdapter({textSearchEngine:'javascript'})]) {
    const good = path.join(root,'ok.txt')
    assert.deepEqual((await adapter.listDirectory({path:root})).entries.map(e=>e.path),[good])
    assert.deepEqual((await adapter.searchFiles({path:root,pattern:'**/*'})).files,[good])
    const result = await adapter.searchText({path:root,pattern:'fixture',outputMode:'content'})
    assert.deepEqual(result.files,[good])
    assert.equal(result.entries.length,1)
    assert(!JSON.stringify(result).includes('forbidden'))
  }
})

test('C10 real shell, nested Node and sync helper enforce scope, cwd and env', async t => {
  const home = path.join(tmp(t),'home/dsh')
  const cwd = path.join(home,'workspaces/a'), pool = new ShellPool()
  t.after(()=>pool.close())
  fs.mkdirSync(cwd,{recursive:true})
  const env = {...shellEnv(home), ZCODE_CREDENTIAL_SECRET_FILE:'fixture-only'}
  const run = script => pool.exec([cwd],script,{cwd,env,replaceEnv:true})
  const execution = new IosExecutionAdapter(pool,cwd,[cwd],home)
  const paths = ['.ios/credential-secret','.pocketlab/sessions.sqlite','.zcode/cache','workspaces/b/file']
  for (const name of paths) {
    const file = path.join(home,name)
    fs.mkdirSync(path.dirname(file),{recursive:true})
    fs.writeFileSync(file,'fixture forbidden')
    for (const target of [file,'/home/dsh/'+name]) {
      const r = await run('cat "'+target+'"')
      assert.notEqual(r.exitCode,0)
      assert(!r.stdout.includes('forbidden'))
    }
  }
  fs.linkSync(path.join(home,paths[0]),path.join(cwd,'hard'))
  fs.symlinkSync(home,path.join(cwd,'soft'))
  fs.writeFileSync(path.join(cwd,'.envrc'),'fixture forbidden')
  for (const cmd of ['cat hard','cat soft/.ios/credential-secret','cat .envrc',
    'node -e \'require("fs").readFileSync("../../.ios/credential-secret")\'',
    'node -e \'require("child_process").execSync("cat ../../.ios/credential-secret")\'',
    'node -e \'require("child_process").exec("cat ../../.ios/credential-secret",(e,s)=>process.exitCode=e?1:0)\'']) {
    const r = await run(cmd)
    assert.notEqual(r.exitCode,0,cmd)
    assert(!r.stdout.includes('forbidden'))
  }
  assert.doesNotMatch((await run('ls -a')).stdout,/envrc|hard|soft/)
  assert.equal((await run('node -e \'process.stdout.write(require("child_process").execSync("echo yes"))\'')).stdout,'yes\n')
  assert.equal((await run('echo "$ZCODE_CREDENTIAL_SECRET_FILE"; node -p "typeof process.env.ZCODE_CREDENTIAL_SECRET_FILE"')).stdout,'\nundefined\n')
  for (const dir of [home,path.join(cwd,'soft')]) {
    await assert.rejects(pool.exec([cwd],'pwd',{cwd:dir}),{status:403})
    await assert.rejects(execution.run({command:{mode:'shell',command:'pwd'},cwd:dir}),{status:403})
  }
  await pool.evict(cwd)
  assert.equal(pool.fsViews.size,0)
})

test('C10 workspace cascade survives restart and ID reuse', async t => {
  const {request, home, restart} = await engine(t)
  await create(request,{'index.html':'first'})
  const projectId = 'p'
  const {snapshotId} = await request('POST',project+'snapshots')
  const {previewId} = await request('POST','previews',{projectId,snapshotId})
  const {id} = await request('POST','miniapps',{projectId})
  const terminal = await request('POST','terminal/sessions',{projectId})
  const {sid} = await request('POST','agent/sessions',{projectId})
  await request('DELETE','workspaces/p')
  assert(!fs.existsSync(path.join(home,'.pocketlab/snapshots/p')))
  assert(!fs.existsSync(path.join(home,'miniapps',id)))
  await create(request,{'index.html':'second'})
  await request('GET','previews/'+previewId+'/',undefined,{},404)
  await request('GET','terminal/sessions/'+terminal.sid,undefined,{},404)
  await request('POST','previews',{projectId,snapshotId},{},404)
  assert.deepEqual((await request('GET','miniapps')).miniapps,[])
  assert.deepEqual((await request('GET','agent/sessions?projectId=p')).sessions,[])
  await request('POST','agent/sessions/'+sid+'/resume',{projectId},{},404)
  const second = await request('POST','agent/sessions',{projectId})
  await restart()
  await request('DELETE','workspaces/p')
  await create(request)
  await request('POST','agent/sessions/'+second.sid+'/resume',{projectId},{},404)
})

test('C10 migration rejects dirty arrays, recovers SQLite auto-rollback and locked deletion', async t => {
  const home = tmp(t)
  let ws = new Workspaces(home)
  t.after(()=>ws.db.close())
  for (const value of [null,0,false,{},[],'bad']) {
    assert.throws(()=>ws.create({projects:[{id:'one'},value]},true),{status:400})
  }
  const input = {projects:[{id:'one',files:{ok:'ok'}},{id:'two'}]}
  ws.db.exec("CREATE TRIGGER fault BEFORE INSERT ON projects WHEN NEW.id='two' BEGIN SELECT RAISE(ROLLBACK,'fault'); END")
  assert.throws(()=>ws.create(input,true),/fault/)
  assert.deepEqual(fs.readdirSync(ws.root),[])
  ws.db.exec('DROP TRIGGER fault')
  ws.create(input,true)
  const lock = new DatabaseSync(path.join(ws.data,'pocketlab.sqlite'))
  lock.exec('BEGIN IMMEDIATE')
  try { assert.throws(()=>ws.remove('one'),/locked/) } finally { lock.close() }
  ws.db.exec("CREATE TRIGGER fault BEFORE DELETE ON projects BEGIN SELECT RAISE(ROLLBACK,'fault'); END")
  assert.throws(()=>ws.remove('one'),/fault/)
  assert.equal(fs.readFileSync(path.join(ws.resolve('one'),'ok'),'utf8'),'ok')
  ws.db.exec('DROP TRIGGER fault')
  ws.remove('one')
  ws.create({id:'one'})
  for (const name of ['deleted-old','staging-old']) fs.mkdirSync(path.join(ws.data,name))
  ws.db.close()
  ws = new Workspaces(home)
  assert(!fs.readdirSync(ws.data).some(n=>/^(deleted|staging)-/.test(n)))
})

test('C10 HTML duplicate attributes, poster, srcset and malformed API inputs', async t => {
  const {request} = await engine(t)
  await create(request,{'ok.js':'ok','ok.png':'pixels'})
  const projectId = 'p'
  for (const snapshotId of [0,false]) await request('POST','previews',{projectId,snapshotId},{},400)
  for (const env of [null,[],'bad']) await request('POST','terminal/sessions',{projectId,env},{},400)
  await request('POST','terminal/sessions',{projectId,cwd:'..'},{},403)
  for (const mode of ['yolo','edit']) await request('POST','agent/sessions',{projectId,mode},{},400)
  for (const name of ['.','..','constructor','prototype','__proto__']) {
    await request('POST','agent/sessions',{projectId,servers:{[name]:{type:'http',url:'https://example.invalid'}}},{},400)
  }
  const exportMarkup = async (markup, status) => {
    await request('PUT',api+'write?path=index.html',Buffer.from(markup))
    return request('POST','exports',{projectId,format:'html'},{},status)
  }
  await exportMarkup('<script src="../secret.js" src="ok.js"></script>',400)
  for (const attr of ['href','poster','srcset']) await exportMarkup('<video '+attr+'="ok.png" '+attr.toUpperCase()+'="ok.png">',400)
  await exportMarkup('<video poster="../secret.png">',403)
  await exportMarkup('<img srcset="ok.png 1x, ../secret.png 2x">',403)
  const out = await exportMarkup('<video poster="ok.png"><source srcset="ok.png 1x, ok.png 2x">',200)
  assert.equal(fs.readFileSync(out.path,'utf8').match(/data:image\/png;base64,/g).length,3)
})


test('C10 idle and external memory trigger 128 MiB termination, RSS independent of activity', {timeout:30000}, async t => {
  const cwd = tmp(t)
  for (const value of ['new Array(18000000).fill(1)','Buffer.alloc(135 * 1024 * 1024)']) {
    const child = startNodeWorker({cwd,env:shellEnv(cwd),code:'globalThis.held='+value+';setTimeout(()=>{},4000)'})
    let errors = ''
    child.stderr.on('data',chunk=>{ errors += chunk })
    const [code] = await Promise.all([child.exited,readToEnd(child.stderr)])
    assert.notEqual(code,0)
    assert.match(errors,/OUT_OF_MEMORY/)
  }
  const worker = new Worker('setTimeout(()=>{},3000)',{eval:true})
  const limit = Promise.withResolvers()
  const stop = observeHeap(worker,limit.resolve,{rssLimit:1})
  try { await limit.promise } finally { stop(); await worker.terminate() }
})

test('C10 managed workers share four slots, including sync and nested child_process', async t => {
  const cwd = tmp(t)
  const spec = { cwd, writable:[cwd], env:shellEnv(cwd), code:'setTimeout(()=>{},5000)' }
  const children = Array.from({length:3},()=>startNodeWorker(spec))
  t.after(()=>Promise.all(children.map(c=>c.worker.terminate())))
  const fourth = startNodeWorker({...spec,code:
    'const cp=require("child_process");try{cp.spawnSync("echo",["ok"])}catch(e){console.log(e.code)};'+
    'cp.spawn("node",["-e","1"]).on("error",e=>console.log(e.code))'})
  assert.throws(()=>startNodeWorker(spec),{code:'EAGAIN'})
  let out = ''
  fourth.stdout.on('data',chunk=>{out+=chunk})
  await Promise.all([fourth.exited,readToEnd(fourth.stdout)])
  assert.equal(out,'EAGAIN\nEAGAIN\n')
})

test('C10 500 ms CPU abort, bounded queue, task admission and output tails', {timeout:30000}, async t => {
  const cwd = tmp(t), pool = new ShellPool({max:1})
  t.after(()=>pool.close())
  const run = (script,signal) => pool.exec([cwd],script,{cwd,signal,env:shellEnv(cwd),replaceEnv:true})
  const tail = await run('node -e \'process.stdout.write("a".repeat(300000)+"END");process.stderr.write("b".repeat(300000)+"TAIL")\'')
  assert.equal(tail.stdout.length,300003)
  assert(tail.stdout.endsWith('END') && tail.stderr.endsWith('TAIL'))
  const large = await run('node -e \'process.stdout.write("a".repeat(3000000));setTimeout(()=>{},9000)\'')
  assert.equal(large.stdout.length,2 << 20)
  assert.match(large.stderr,/truncated/)
  const adapter = new IosExecutionAdapter(pool,cwd,[cwd],cwd)
  const limited = await adapter.run({command:{mode:'shell',command:'echo 中文测试'},maxBufferBytes:5})
  assert.equal(limited.stdout.text,'中')
  assert(limited.stdout.truncated)
  await run('echo ready')
  const controller = new AbortController()
  const spin = run('while true; do echo x | sed s/x/y/ > /dev/null; done',controller.signal)
  const worker = [...pool.workers].find(w=>w.job)
  await sleep(50)
  const start = performance.now()
  controller.abort()
  assert.equal((await spin).exitCode,124)
  assert.equal(worker.endedFor,'stopped mid-command')
  assert(performance.now()-start < 1200)
  await run('echo ready')
  const stop = new AbortController()
  const blocker = run('sleep 10',stop.signal)
  const request = {command:{mode:'shell',command:'sleep 10'}}
  await Promise.all(Array.from({length:32},()=>adapter.start(request)))
  await assert.rejects(adapter.start(request),{status:429})
  assert.equal(pool.waiting.length,32)
  await assert.rejects(run('echo overflow'),{status:429})
  await adapter.close()
  stop.abort()
  await blocker
  assert.equal(pool.waiting.length,0)
})

test('C10 Git command paths, HTTPS origin and native callback parser', async t => {
  const home = tmp(t), cwd = path.join(home,'a')
  fs.mkdirSync(cwd)
  fs.writeFileSync(path.join(home,'outside'),'fixture')
  fs.linkSync(path.join(home,'outside'),path.join(cwd,'hard'))
  fs.symlinkSync(home,path.join(cwd,'link'))
  for (const [args,env] of [
    [['-C','..','status']], [['--git-dir=../.git','config','--local','x.y','1']],
    [['--work-tree','..','status']], [['status'],{GIT_DIR:'../.git'}], [['status'],{GIT_WORK_TREE:'link'}],
    [['config','--system','x.y','1']], [['config','--global','x.y','1']],
    ...['../outside','.ios/x','.pocketlab/x','.envrc','hard','link/outside'].map(file=>[['commit','-F',file]])
  ]) {
    const result = await runGit(args,{cwd,writable:[cwd],env})
    assert.equal(result.exitCode,128)
    assert.match(result.stderr,/protected|outside workspace|disabled|could not read/)
  }
  const git = new IosGitAdapter()
  for (const origin of [null,'',undefined,'http://example.invalid','https://user@example.invalid','https://example.invalid/path']) {
    await assert.rejects(git.run(cwd,['clone','https://example.invalid/repo'],{
      credentials:{username:'temporary',password:'fixture-only',origin}}),{status:400})
  }
  const bad = await git.run(cwd,['clone','https://other.invalid/repo'],{
    credentials:{username:'temporary',password:'fixture-only',origin:'https://example.invalid'}})
  assert.match(bad.stderr,/origin mismatch/)
  const exe = path.join(home,'origin-check')
  try {
    execFileSync('cc',['-std=c11','-Wall','-Wextra','-Werror','-I',path.resolve(import.meta.dirname,'../../native/git'),path.join(import.meta.dirname,'git-origin.c'),'-o',exe])
    execFileSync(exe)
  } catch(e) { if (e.code !== 'ENOENT') throw e; t.diagnostic('cc unavailable') }
})

test('C10 iOS environment and headers, concurrent resume reconfigures open sessions', async t => {
  const home = tmp(t), pool = new ShellPool(), env = shellEnv(home)
  const ctx = await core.createNodeContextSourceAdapter({env}).resolveEnvironment({workingDirectory:home})
  assert.equal(ctx.platform,'ios')
  assert.match(ctx.osVersion,/^ios /)
  const headers = core.createRuntimeAiSdkModelExecutionConfig(env).defaultHeaders
  assert.equal(headers['X-Platform'],'ios-arm64')
  assert.equal(headers['X-Os-Category'],'ios')
  const host = await PocketLabZCodeHost.open({home,pool})
  t.after(async()=>{await host.close();await pool.close()})
  const sessionId = await host.create(home)
  const requests = ['first','second'].map(name=>host.create(home,{sessionId,profile:{baseURL:'https://'+name+'.invalid/v1'},
    servers:{[name]:{type:'http',url:'https://example.invalid'}}}))
  assert.deepEqual(await Promise.all(requests),[sessionId,sessionId])
  assert(host.get(sessionId).configured)
  assert.deepEqual(Object.keys(await host.get(sessionId).app.listMcpServers()),['second'])
  assert.equal(host.sessions.size,1)
})


test('C10 HTTP relay enforces shared JSON reservations and per-message caps, releases on completion', {timeout:30000}, async t => {
  const server = memoryServer(), active = new Set(), pipe = new MessageChannel()
  const gate = Promise.withResolvers(), read = []
  t.after(()=>{gate.resolve();pipe.port1.close();pipe.port2.close();server.close()})
  pipe.port2.on('message', message => dispatch(message, async ctx => {
    if (ctx.pathname === '/large') return {s:'x'.repeat(RESPONSE_LIMIT)}
    const data = await ctx.json()
    if (ctx.pathname === '/hold') {
      read.shift().resolve()
      await gate.promise
    }
    return {size:data.s?.length}
  }))
  server.on('request',(req,res)=>relay(pipe.port1,active,req,res))
  const post = (url,body,declared=body.length) => new Promise((resolve,reject)=>{
    const req = http.request({method:'POST',path:url,createConnection:()=>server.connect(),
      headers:{'content-type':url.includes('/fs/')?'application/octet-stream':'application/json',
        'content-length':declared,connection:'close'}},res=>{
      res.on('end',()=>resolve(res.statusCode))
      res.resume()
    })
    req.on('error',reject)
    req.end(body)
  })
  assert.equal(await post('/json','',JSON_LIMIT+1),413)
  assert.equal(await post('/v1/fs/write','',RAW_LIMIT+1),413)
  assert.equal(await post('/large','{}'),413)
  const body = '{"s":"'+'x'.repeat(JSON_LIMIT-8)+'"}', held = []
  for(let i=0;i<4;i++) {
    const ready = Promise.withResolvers()
    read.push(ready)
    held.push(post('/hold',body))
    await ready.promise
  }
  assert.equal(await post('/json','{}'),503)
  gate.resolve()
  assert.deepEqual(await Promise.all(held),[200,200,200,200])
  assert.equal(await post('/json','{}'),200)
  assert.equal(active.size,0)
})


test('P3 guarded gates each mutation and resume enforces plan', async t => {
  const home=tmp(t), dir=path.join(home,'project'), pool=new ShellPool()
  fs.mkdirSync(dir)
  const file_path=path.join(dir,'test.txt')
  const calls=[['Write',{file_path,content:'first'}],['Edit',{file_path,old_string:'first',new_string:'second'}],
    ['Bash',{command:'echo third > test.txt',description:'replace'}],['Bash',{command:'pwd',description:'inspect'}]]
  const host=await PocketLabZCodeHost.open({home,pool,modelAdapter:fixtureModel(calls,new Set())})
  t.after(async()=>{await host.close();await pool.close()})
  const id=await host.create(dir,{mode:'guarded'})
  const seen=[]
  await host.turn(id,'make changes',e=>{
    if(e.type!=='permission.request')return
    seen.push([e.payload.toolName,fs.existsSync(file_path)?fs.readFileSync(file_path,'utf8'):null])
    host.permission(id,e.payload.requestId,seen.length===1?'allow':'deny')
  })
  assert.deepEqual(seen,[['Write',null],['Edit','first'],['Bash','first'],['Bash','first']])
  await host.create(dir,{sessionId:id,mode:'plan'})
  calls.push(['Write',{file_path,content:'unexpected'}],['Bash',{command:'echo bad > test.txt',description:'overwrite'}])
  await host.turn(id,'only plan',e=>{
    if(e.type==='permission.request')host.permission(id,e.payload.requestId,'deny')
  })
  assert.equal(host.get(id).app.runtime.getPlanEnabled(),true)
  await host.create(dir,{sessionId:id,mode:'guarded'})
  assert.equal(host.get(id).app.runtime.getPlanEnabled(),false)
  assert.equal(fs.readFileSync(file_path,'utf8'),'first')
})

test('P3 native snapshot diff, restore and immutable MiniApp export', async t => {
  const {request,home}=await engine(t)
  await create(request,{'index.html':'<html>frozen</html>','a.ts':'before','bin.dat':'\0raw'})
  const snapshot=await request('POST',project+'snapshots')
  const app=await request('POST','miniapps',snapshot)
  await request('PUT',api+'write',{path:'index.html',content:'draft'})
  await request('PUT',api+'write',{path:'bin.dat',content:'\0new'})
  await request('POST',api+'delete',{path:'a.ts'})
  await request('PUT',api+'write',{path:'added',content:'added'})
  const {changes}=await request('POST',project+'snapshots/diff',snapshot)
  assert.equal(changes.length,4)
  assert.equal(changes.find(row=>row.path==='bin.dat').before,undefined)
  assert.equal(changes.find(row=>row.path==='a.ts').before,'before')
  for(const format of ['zip','html']){
    const result=await request('POST','exports',{projectId:'p',miniappId:app.id,format})
    const data=fs.readFileSync(path.join(home,'.ios/exports',path.basename(result.path)))
    assert.match(Buffer.from(format==='zip'?unzipSync(data)['index.html']:data).toString(),/frozen/)
  }
  await request('POST',project+'snapshots/restore',snapshot)
  assert.deepEqual((await request('POST',project+'snapshots/diff',snapshot)).changes,[])
})
