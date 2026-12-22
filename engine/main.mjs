import { STOP_MESSAGE } from './runtime/worker-stop.mjs'
import { modelPipe } from './runtime/native-model.mjs'
import { relay } from './relay.mjs'
import http from 'node:http'
import { once } from 'node:events'
import { timingSafeEqual, createHmac } from 'node:crypto'
import { Worker } from 'node:worker_threads'
import fs from 'node:fs'
import path from 'node:path'
import { PRELOAD } from './runtime/real-paths.mjs'
import { controlFiles } from './runtime/recovery.mjs'
import { GRACE_MS, observeHeap, retryDelay } from './runtime/heap-guard.mjs'

const host = '127.0.0.1'
export async function listen(server) {
  for (let port = 3080; port <= 3095; port++) {
    try {
      server.listen(port, host)
      await once(server, 'listening')
      return server.address().port
    } catch (error) {
      if (error.code !== 'EADDRINUSE') throw error
    }
  }
  server.listen(0, host)
  await once(server, 'listening')
  return server.address().port
}

export async function supervise({
  server = http.createServer(),
  rssLimit,
  directory = process.env.DSH_IOS_DATA,
  home = process.env.DSH_IOS_HOME,
  createWorker = options => new Worker(new URL('./boot.mjs', import.meta.url), options),
} = {}) {
  const token = process.env.POCKETLAB_ENGINE_TOKEN
  delete process.env.POCKETLAB_ENGINE_TOKEN
  if (!/^[0-9a-f]{64}$/.test(token)) throw new Error('Invalid engine token')
  const descriptor = process.env.POCKETLAB_MODEL_FD
  delete process.env.POCKETLAB_MODEL_FD
  const models = descriptor && modelPipe(Number(descriptor))
  const expected = Buffer.from('Bearer ' + token)
  if (!directory || !path.isAbsolute(directory)) throw new Error('Missing absolute engine data directory')
  const files = controlFiles(directory)
  const env = {
    ZCODE_RUNTIME_PLATFORM: 'ios', SHELL: '/bin/bash', PATH: '/bin:/usr/bin',
    ...(process.env.ZCODE_CREDENTIAL_SECRET_FILE && { ZCODE_CREDENTIAL_SECRET_FILE: process.env.ZCODE_CREDENTIAL_SECRET_FILE }),
    HOME: home || path.join(directory, 'home'),
    TMPDIR: home ? '/tmp' : path.join(directory, 'tmp'),
  }
  const workspaceRoot = path.join(env.HOME, 'workspaces')
  for (const dir of [workspaceRoot, env.TMPDIR]) fs.mkdirSync(dir, { recursive: true })
  const diagFile = path.join(directory, 'engine-diag.txt')
  const recordDiag = text => {
    try {
      const clean = String(text ?? '').replaceAll(token, '[redacted]').replace(/\s+/g, ' ').trim().slice(0, 400)
      fs.writeFileSync(diagFile, clean, { mode: 0o600 })
    } catch {}
  }
  recordDiag('main:init')

  let port, current, retry, closed = false
  let nextID = 0
  server.on('request', (req, res) => {
    const reject = (code, headers) => {
      req.resume()
      res.writeHead(code, headers).end()
    }
    res.setHeader('Cache-Control', 'no-store')
    const { host: hosts, authorization } = req.headersDistinct
    if (hosts?.length !== 1 || hosts[0] !== host + ':' + port) return reject(400)
    const supplied = Buffer.from(authorization?.length === 1 ? authorization[0] : '')
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      return reject(401)
    }
    if (req.url !== '/v1/engine/health') {
      if (!/^\/v1\/(workspaces|terminal|agent|previews|exports|miniapps|fs)(?:[/?]|$)/.test(req.url)) return reject(404)
      if (!current?.ready) return reject(503)
      return current.forward(req, res)
    }
    if (req.method !== 'GET') return reject(405, { Allow: 'GET' })
    if (!current?.ready) return reject(503)
    current.health(res)
  })
  files.clear()
  port = await listen(server)
  recordDiag('main:listen:' + port)
  const startedAt = Date.now()
  // A Worker could replace the file even before Swift's first successful read.
  const mac = createHmac('sha256', token).update('PocketLab:' + port + ':' + startedAt).digest('base64')
  try { files.publish({ port, startedAt, mac }) }
  catch (error) { server.close(); throw error }

  let generation = 0
  let failures = 0
  function schedule(reason, lifetime) {
    if (closed) return
    if (reason === 'restart' || lifetime >= 60_000) failures = 0
    retry = setTimeout(start, reason === 'restart' ? 0 : retryDelay(++failures))
  }
  function start() {
    const startedAt = Date.now()
    const id = ++generation
    recordDiag('worker:spawn:' + id)
    let worker
    try {
      worker = createWorker({
        env, trackUnmanagedFds: false, execArgv: [...PRELOAD, '--expose-internals'],
        workerData: { generation: id, workspaceRoot, nativeModel:!!models },
      })
    } catch (error) {
      recordDiag('worker:spawn-err:' + (error.code ?? error.name) + ':' + error.message)
      console.error('Worker start failed', error.code)
      schedule('crash', 0)
      return
    }
    models?.attach(worker)
    const pending = new Map()
    const channels = new Set()
    function unavailable() {
      for (const res of pending.values()) res.writeHead(503).end()
      pending.clear()
      for (const fail of channels) fail()
    }
    function health(res) {
      if (pending.size >= 32) return res.writeHead(503).end()
      const requestID = ++nextID
      pending.set(requestID, res)
      const timer = setTimeout(() => {
        if (pending.delete(requestID)) res.writeHead(504).end()
      }, 2000)
      res.once('close', () => { clearTimeout(timer); pending.delete(requestID) })
      // Health probes have a fixed, body-free wire format.
      try { worker.postMessage({ type: 'health', id: requestID }) }
      catch { pending.delete(requestID); res.writeHead(503).end() }
    }
    let reason, deadline, hadError = false
    const stopObserving = observeHeap(worker, () => stop('heap'), { rssLimit })
    function stop(why) {
      if (reason) return
      reason = why
      stopObserving()
      current.ready = false
      unavailable()
      try { worker.postMessage({ type: STOP_MESSAGE }) } catch {}
      deadline = setTimeout(() => { void worker.terminate() }, GRACE_MS)
    }
    const forward = (req, res) => relay(worker, channels, req, res)
    current = { forward, stop, health, ready: false, exited: new Promise(resolve => worker.once('exit', resolve)) }
    worker.on('message', message => {
      if (reason) return
      if (message?.type === 'stage') {
        if (String(message.stage).startsWith('throw:')) hadError = true
        recordDiag('boot:' + message.stage)
        return
      }
      if (message?.type === 'ready') { current.ready = true; recordDiag('worker:ready:' + id); return }
      if (message?.type !== 'health') return
      const res = pending.get(message.id)
      if (!res) return
      pending.delete(message.id)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        ok: true, nodeVersion: process.versions.node, port, generation: id, workspaceRoot,
        jitless: message.jitless === true, dshRootReady: message.dshRootReady === true,
        dshGitReady: message.dshGitReady === true,
      }))
    })
    worker.on('error', error => {
      hadError = true
      recordDiag('worker:error:' + (error.code ?? error.name) + ':' + (error.message ?? error))
      console.error('Engine worker failed', error.code ?? error.name)
    })
    worker.once('exit', code => {
      if (!current?.ready && !reason && !hadError) recordDiag('worker:exit:code=' + code)
      clearTimeout(deadline)
      stopObserving()
      unavailable()
      current = undefined
      // Only exit can schedule a replacement, including after forced termination.
      schedule(reason, Date.now() - startedAt)
    })
  }
  const poll = setInterval(() => {
    try {
      if (!files.takeRestart(generation)) return
      if (current) current.stop('restart')
      else { clearTimeout(retry); failures = 0; start() }
    } catch (error) { console.error('Recovery failed', error.code) }
  }, 1000)
  start()
  return async function close() {
    closed = true
    models?.close()
    clearInterval(poll)
    clearTimeout(retry)
    current?.stop('shutdown')
    const shutdown = new Promise(resolve => server.close(resolve))
    server.closeAllConnections()
    await Promise.all([shutdown, current?.exited])
    files.clear()
  }
}

if (import.meta.main) {
  const close = await supervise()
  process.once('SIGTERM', close)
  process.once('SIGINT', close)
}
