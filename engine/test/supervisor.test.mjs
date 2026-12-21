import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { Worker } from 'node:worker_threads'
import { randomBytes, createHmac } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import { listen, supervise } from '../main.mjs'
import { memoryServer } from './memory-transport.mjs'
import { controlFiles } from '../runtime/recovery.mjs'
import { shouldSample, overLimit, retryDelay, SAMPLE_MS, GRACE_MS } from '../runtime/heap-guard.mjs'

function temporary(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pocketlab-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  return directory
}

async function until(predicate, timeout = 7000) {
  const end = Date.now() + timeout
  do {
    const value = predicate()
    if (value) return value
    await sleep(25)
  } while (Date.now() < end)
  assert.fail('Worker did not reach expected state')
}

test('224 MiB inclusive, sample only advancing loops, bounded exponential retry', () => {
  assert.equal(SAMPLE_MS, 250)
  assert.equal(GRACE_MS, 1000)
  assert.equal(shouldSample({ active: 2, idle: 1 }, 2), false)
  assert.equal(shouldSample({ active: 3, idle: -1 }, 2), false)
  assert.equal(shouldSample({ active: 3, idle: 1 }, 2), true)
  assert.equal(overLimit({ used_heap_size: (224 << 20) - 1 }), false)
  assert.equal(overLimit({ used_heap_size: 224 << 20 }), true)
  assert.equal(overLimit({ used_heap_size: 4 << 20, external_memory: (220 << 20) - 1 }), false)
  assert.equal(overLimit({ used_heap_size: 4 << 20, external_memory: 220 << 20 }), true)
  assert.deepEqual([1, 2, 3, 6, 50].map(retryDelay), [1000, 2000, 4000, 30000, 30000])
})

test('real Worker heap observation, stop grace, forced termination and replacement', async t => {
  const directory = temporary(t)
  let stopAt, exitAt, spawnAt, count = 0
  process.env.POCKETLAB_ENGINE_TOKEN = randomBytes(32).toString('hex')
  const close = await supervise({ directory, server: memoryServer(), createWorker() {
    if (++count > 1) {
      spawnAt = performance.now()
      return new Worker('require("node:worker_threads").parentPort.once("message", () => {})', { eval: true })
    }
    const worker = new Worker(`
      const port = require('node:worker_threads').parentPort
      globalThis.hold = Buffer.alloc(224 * 1024 * 1024)
      port.on('message', m => port.postMessage(m))
      setInterval(() => {}, 50)
    `, { eval: true, resourceLimits: { maxOldGenerationSizeMb: 384 } })
    worker.on('message', m => { if (m.type === 'stop') stopAt = performance.now() })
    worker.once('exit', () => { exitAt = performance.now() })
    return worker
  } })
  try {
    await until(() => spawnAt)
    assert.ok(stopAt && exitAt - stopAt >= 900)
    assert.ok(spawnAt - exitAt >= 950)
    assert.equal(count, 2)
  } finally { await close() }
})

test('duplicate ready cannot republish, unexpected exit retains the port and retries', async t => {
  const directory = temporary(t)
  const state = path.join(directory, 'engine.json')
  let crashed, recovered
  process.env.POCKETLAB_ENGINE_TOKEN = randomBytes(32).toString('hex')
  const close = await supervise({ directory, server: memoryServer(), createWorker({ workerData }) {
    const worker = new Worker(`
      const {parentPort, workerData} = require('node:worker_threads')
      parentPort.postMessage({type: 'ready', port: 3090})
      parentPort.postMessage({type: 'ready', port: 3091})
      parentPort.once('message', () => process.exit(workerData.generation === 1 ? 1 : 0))
    `, { eval: true, workerData })
    if (workerData.generation === 1) {
      worker.once('message', () => worker.postMessage({type:'crash'}))
      worker.once('exit', () => { crashed = performance.now() })
    } else recovered = performance.now()
    return worker
  } })
  try {
    await until(() => crashed)
    assert.equal(JSON.parse(fs.readFileSync(state)).port, 3081)
    await until(() => recovered)
    assert.equal(JSON.parse(fs.readFileSync(state)).port, 3081)
    assert.ok(recovered - crashed >= 950)
  } finally { await close() }
})

test('recovery consumes once, rejects stale or malformed input and limits publication fields', t => {
  const directory = temporary(t)
  const files = controlFiles(directory)
  const request = path.join(directory, 'recovery-request.json')
  for (const data of ['{', 'null', '{"action":"restart","generation":1}', '{"action":"other"}']) {
    fs.writeFileSync(request, data)
    assert.equal(files.takeRestart(2), false)
  }
  fs.mkdirSync(request)
  assert.equal(files.takeRestart(2), false)
  assert(!fs.existsSync(request))
  fs.writeFileSync(request, '{"action":"restart","generation":2}')
  assert.equal(files.takeRestart(2), true)
  assert.equal(files.takeRestart(2), false)
  const state = { mac: 'proof', port: 3081, startedAt: 123 }
  files.publish({ ...state, token: randomBytes(32).toString('hex') })
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(directory, 'engine.json'))), state)
})

test('all sixteen ports busy falls back to OS, other bind errors propagate', async () => {
  const server = new EventEmitter()
  const ports = []
  server.listen = (port, host) => {
    assert.equal(host, '127.0.0.1')
    ports.push(port)
    queueMicrotask(() => port ? server.emit('error', {code: 'EADDRINUSE'}) : server.emit('listening'))
  }
  server.address = () => ({ port: 50001 })
  assert.equal(await listen(server), 50001)
  assert.deepEqual(ports, [...Array.from({ length: 16 }, (_, i) => 3080 + i), 0])
  server.listen = () => queueMicrotask(() => server.emit('error', { code: 'EACCES' }))
  await assert.rejects(listen(server), { code: 'EACCES' })
})

test('invalid token cannot open a listener', async () => {
  process.env.POCKETLAB_ENGINE_TOKEN = 'short'
  await assert.rejects(supervise(), /Invalid engine token/)
  assert.equal(process.env.POCKETLAB_ENGINE_TOKEN, undefined)
})

test('boot Worker, port collision, strict Host and Bearer, health, live file recovery', {timeout: 15000}, async t => {
  const directory = temporary(t)
  const blocker = net.createServer()
  let server
  try {
    blocker.listen(3080, '127.0.0.1')
    await once(blocker, 'listening')
    t.after(() => blocker.close())
  } catch (error) {
    if (error.code === 'EPERM' && !process.env.CI) {
      server = memoryServer()
      t.diagnostic('Loopback denied by host. Using in-memory HTTP stream and injected EADDRINUSE. CI requires TCP.')
    } else if (error.code !== 'EADDRINUSE') throw error
  }
  const token = randomBytes(32).toString('hex')
  let worker, exitCode, readyGeneration
  const state = path.join(directory, 'engine.json')
  process.env.POCKETLAB_ENGINE_TOKEN = token
  const forwarded = []
  const close = await supervise({ directory, server, createWorker(options) {
    assert.equal(process.env.POCKETLAB_ENGINE_TOKEN, undefined)
    assert.equal(Object.hasOwn(options.env, 'POCKETLAB_ENGINE_TOKEN'), false)
    assert.ok(!JSON.stringify(options).includes(token))
    worker = new Worker(new URL('../boot.mjs', import.meta.url), options)
    const send = worker.postMessage.bind(worker)
    worker.postMessage = message => { forwarded.push(message); send(message) }
    worker.on('message', m => { if (m.type === 'ready') readyGeneration = options.workerData.generation })
    worker.once('exit', code => { exitCode = code })
    return worker
  } })
  try {
    await until(() => readyGeneration === 1)
    const first = JSON.parse(fs.readFileSync(state))
    assert.deepEqual(Object.keys(first).sort(), ['mac', 'port', 'startedAt'])
    const { port } = first
    const sign = p => createHmac('sha256', token).update('PocketLab:' + p + ':' + first.startedAt).digest('base64')
    assert.equal(first.mac, sign(port))
    assert.notEqual(first.mac, sign(3080))
    assert.ok(port > 3080 && port <= 65535)
    const host = '127.0.0.1:' + port
    const auth = 'Bearer ' + token
    async function request(status, { authority = host, authorization = auth, url = '/v1/engine/health', method = 'GET' } = {}) {
      const raw = [method + ' ' + url + ' HTTP/1.1', 'Host: ' + authority,
        ...(authorization ? ['Authorization: ' + authorization] : []), 'Connection: close', '', ''].join('\r\n')
      let response = ''
      const socket = server ? server.connect() : net.connect(port, '127.0.0.1')
      socket.write(raw)
      for await (const chunk of socket) response += chunk
      assert.equal(response.includes(token), false)
      assert.equal(Number(response.split(' ')[1]), status)
      if (status === 200) return JSON.parse(response.slice(response.indexOf('{'), response.lastIndexOf('}') + 1))
    }
    await request(401, { authorization: '' })
    await request(401, { authorization: 'bearer ' + token })
    await request(401, { authorization: auth + '\r\nAuthorization: ' + auth })
    await request(400, { authority: 'localhost:' + port })
    await request(400, { authority: host + '\r\nHost: ' + host })
    await request(400, { authority: '127.0.0.1:3080' })
    await request(404, { url: '/other' })
    await request(405, { method: 'POST' })
    assert.deepEqual(forwarded, [])
    // Inject unsolicited messages on the same channel and replace the shared file.
    worker.emit('message', { type: 'ready', port: 3080 })
    worker.emit('message', { type: 'ready', port: 1 })
    assert.deepEqual(JSON.parse(fs.readFileSync(state)), first)
    fs.writeFileSync(state, JSON.stringify({ ...first, port: 3080 }))
    const health = await request(200)
    assert.deepEqual(forwarded, [{ type: 'health', id: 1 }])
    assert.equal(typeof health.jitless, 'boolean')
    assert.deepEqual(health, { ok: true, nodeVersion: process.versions.node, jitless: health.jitless,
      dshRootReady: false, dshGitReady: false, port, generation: 1, workspaceRoot: path.join(directory, 'home/workspaces') })
    assert.ok(fs.statSync(health.workspaceRoot).isDirectory())
    fs.writeFileSync(path.join(directory, 'recovery-request.json'), JSON.stringify({ action: 'restart' }))
    await until(() => exitCode !== undefined)
    assert.equal(exitCode, 0)
    await until(() => readyGeneration === 2)
    assert.equal(JSON.parse(fs.readFileSync(state)).port, 3080)
    assert.equal((await request(200)).generation, 2)
  } finally { await close() }
  assert.equal(fs.existsSync(state), false)
})

test('real Worker environment has no token and cannot change the published authority', async t => {
  const directory = temporary(t)
  process.env.POCKETLAB_ENGINE_TOKEN = randomBytes(32).toString('hex')
  let report
  const server = memoryServer()
  const close = await supervise({ directory, server, createWorker({ env }) {
    const worker = new Worker(`
      const {parentPort} = require('node:worker_threads')
      const fs = require('node:fs')
      parentPort.postMessage({ type: 'ready', port: 1234 })
      fs.writeFileSync(require('node:path').join(process.env.HOME, '..', 'engine.json'), '{"port":1234}')
      parentPort.postMessage({ type: 'ready', port: 1235, present: 'POCKETLAB_ENGINE_TOKEN' in process.env })
      parentPort.once('message', () => parentPort.close())
    `, { env, eval: true })
    worker.on('message', message => { if ('present' in message) report = message })
    return worker
  } })
  try {
    await until(() => report)
    assert.equal(report.present, false)
    assert.equal(server.address().port, 3081)
    assert.equal(JSON.parse(fs.readFileSync(path.join(directory, 'engine.json'))).port, 1234)
  } finally { await close() }
})
