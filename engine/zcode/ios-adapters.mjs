import { scoped, visible } from '../api/policy.mjs'
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { check, safe } from '../api/fs.mjs'
import { planArgv, stringEnv } from '../runtime/shell.mjs'
import { credentialOrigin } from '../runtime/git/core.mjs'
import { runGit } from '../runtime/git/index.mjs'
import { createRequire } from 'node:module'

export const shellSelection = { id: 'just-bash', path: '/bin/bash', dialect: 'posix',
  display: { name: 'bash' }, source: 'auto-detected' }
export const shellEnv = home => ({ HOME: home, PATH: '/bin:/usr/bin', SHELL: '/bin/bash',
  TMPDIR: process.env.TMPDIR || '/tmp', ZCODE_RUNTIME_PLATFORM: 'ios' })

export class IosCredentialAdapter {
  constructor(file) { this.file = file }
  cipher(filePath) {
    if (!this.file) return undefined
    const { createSystemCredentialCipher } = createRequire(import.meta.url)('./zcode-core.cjs')
    return createSystemCredentialCipher({ filePath, env: this.environment() })
  }
  environment() {
    if (!this.file) return {}
    const st = fs.lstatSync(this.file)
    check(path.isAbsolute(this.file) && st.isFile() && st.nlink === 1 && (st.mode & 0o777) === 0o600 &&
      st.size >= 32 && st.size <= 4096 && fs.realpathSync(this.file) === this.file, 403, 'Invalid credential file')
    return { ZCODE_CREDENTIAL_SECRET_FILE: this.file }
  }
}

export class IosGitAdapter {
  constructor(driver) { this.driver = driver }
  async run(cwd, args, { credentials, signal, stdin = '' } = {}) {
    let temporary
    try {
      check(Array.isArray(args) && args.every(x => typeof x === 'string' && !x.includes('\0')))
      if (args.some(x => /^(?:ssh:|[^/:\s]+@[^/:]+:)/i.test(x))) {
        return { exitCode: 128, stdout: '', stderr: 'SSH is unavailable on iOS. Use HTTPS.' }
      }
      if (credentials) {
        check(typeof credentials.username === 'string' && typeof credentials.password === 'string' &&
          credentials.password.length && !credentials.password.includes('\0') && !credentials.username.includes('\0') &&
          !args.some(x => x.includes(credentials.password)) && !stdin.includes(credentials.password))
        const origin = credentialOrigin(credentials.origin)
        check(origin, 400, 'Valid HTTPS credential origin required')
        temporary = { username: credentials.username, password: credentials.password, origin }
      }
      const result = await runGit(args, { cwd, signal, stdin, writable: [cwd], driver: this.driver, credentials: temporary })
      if (credentials) for (const field of ['stdout','stderr']) {
        for (const secret of [credentials.username, credentials.password]) {
          if (secret) result[field] = result[field].replaceAll(secret, '[redacted]').replaceAll(encodeURIComponent(secret), '[redacted]')
        }
      }
      return result
    } finally {
      for (const item of [temporary, credentials]) if (item) {
        delete item.password
        delete item.username
      }
    }
  }
}

export class IosFileSystemAdapter {
  constructor(root) {
    const core = createRequire(import.meta.url)('./zcode-core.cjs')
    const port = core.createNodeFileSystemAdapter({ textSearchEngine: 'javascript' })
    for (const op of ['stat','readTextFile','readBinaryFile','readTextFileRange','writeTextFile',
      'createDirectory','removeFile','listDirectory','searchFiles','searchText']) {
      this[op] = async (request, options) => {
        try {
          if (root) safe(root, path.relative(root, request.path), !['writeTextFile','removeFile'].includes(op))
        } catch (cause) {
          throw core.createFileSystemError({ code: cause.code === 'ENOENT' ? 'not_found' : 'permission_denied',
            message: 'Workspace path denied', path: request.path, cause })
        }
        if (op === 'writeTextFile') request = { ...request, atomic: true, symlinkFreeBase: root }
        const result = await port[op](request, options)
        if (['listDirectory','searchFiles','searchText'].includes(op)) {
          if (result.files) {
            result.files = result.files.filter(visible)
            result.numFiles = result.files.length
          }
          if (result.entries) {
            result.entries = result.entries.filter(item => visible(item.path))
            if (op === 'listDirectory') result.numEntries = result.entries.length
          }
        }
        return result
      }
    }
  }
}

function output(text, limit) {
  const bytes = Buffer.byteLength(text)
  const truncated = bytes > limit
  if (truncated) {
    const out = Buffer.alloc(Math.max(0, Math.floor(limit) || 0))
    text = out.toString('utf8', 0, out.write(text))
  }
  return { text, bytes, truncated }
}

export class IosExecutionAdapter {
  tasks = new Map()
  constructor(pool, cwd, writable, home = process.env.HOME) {
    check(writable === undefined || (writable.length === 1 && writable[0] === cwd), 403)
    Object.assign(this, { pool, cwd, writable:[cwd], home })
  }
  async run(request, { signal, onEvent } = {}) {
    const startedAt = new Date()
    const timeout = request.timeoutMs > 0 && AbortSignal.timeout(request.timeoutMs)
    const stop = AbortSignal.any([signal, timeout].filter(Boolean))
    const cwd = scoped([this.cwd], path.resolve(this.cwd, request.cwd ?? '.'))
    check(fs.statSync(cwd).isDirectory(), 403)
    const cmd = request.command
    const env = { ...(request.env?.base === 'empty' ? {} : shellEnv(this.home)), ...request.env?.set }
    for (const name of request.env?.unset ?? []) delete env[name]
    await onEvent?.({ type: 'started', timestamp: startedAt })
    let raw, failure
    try {
      const plan = cmd.mode === 'shell' ? { script: cmd.command } :
        planArgv([cmd.file, ...cmd.args ?? []], file => fs.readFileSync(safe(this.cwd, path.relative(this.cwd, path.resolve(cwd, file))), 'utf8'))
      const stdin = Buffer.from(request.stdin ?? '').toString()
      raw = await this.pool.exec(this.writable, plan.scriptFromStdin ? stdin : plan.script, {
        cwd, args: plan.args, env: stringEnv(env), replaceEnv: true, rawScript: true,
        stdin: plan.scriptFromStdin ? '' : stdin, signal: stop,
      })
    } catch (error) {
      failure = { type: 'spawn_error', message: error.message }
      raw = { exitCode: 127, stdout: '', stderr: error.message }
    }
    const timedOut = Boolean(timeout?.aborted), cancelled = stop.aborted && !timedOut
    const status = cancelled ? 'cancelled' : timedOut ? 'timed_out' : failure ? 'spawn_error' : raw.exitCode ? 'failed' : 'completed'
    const completedAt = new Date()
    const result = { startedAt, completedAt, durationMs: completedAt - startedAt, status, timedOut,
      cancelled, exitCode: raw.exitCode, error: failure, resolvedCwd: raw.env?.PWD ?? cwd }
    for (const type of ['stdout','stderr']) {
      result[type] = output(raw[type], Math.min(2 << 20, request.maxBufferBytes ?? request.outputLimit?.maxBufferBytes ?? 2 << 20,
        request.outputLimit?.maxInlineBytes ?? 1 << 20))
      const { text } = result[type]
      if (text) await onEvent?.({ type, text, chunk: Buffer.from(text), timestamp: completedAt })
    }
    await onEvent?.({ type: 'completed', result, timestamp: completedAt })
    return result
  }
  async runBashWithBackgroundLifecycle(request, { mode }, options = {}) {
    // Auto-background keeps the original job running when its foreground
    // deadline expires. No command replay or process-tree signalling.
    let detached = mode === 'explicit'
    if (!detached && !request.timeoutMs) return { kind:'foreground', result:await this.run(request, options) }
    const task = await this.start({ ...request, timeoutMs:undefined }, {
      signal: options.signal, onEvent: event => detached ? undefined : options.onEvent?.(event),
    })
    if (!detached) {
      const job = this.tasks.get(task.taskId)
      let timer
      try {
        await Promise.race([job.done, new Promise(resolve => { timer = setTimeout(resolve, request.timeoutMs) })])
      } finally { clearTimeout(timer) }
      if (job.state.status !== 'running') {
        this.tasks.delete(task.taskId)
        if (!job.state.result) throw Error(job.state.error?.message)
        return { kind:'foreground', result:job.state.result }
      }
      detached = true
    }
    return { kind:'backgrounded', task }
  }
  async start(request, options = {}) {
    for (const [id, item] of this.tasks) {
      if (this.tasks.size < 32) break
      if (item.state.status !== 'running') this.tasks.delete(id)
    }
    check(this.tasks.size < 32, 429, 'Too many active tasks')
    const controller = new AbortController()
    const state = { taskId: randomUUID(), status: 'running', startedAt: new Date() }
    const signal = AbortSignal.any([controller.signal, options.signal].filter(Boolean))
    const done = this.run(request, { ...options, signal }).then(result => {
      Object.assign(state, { result, status: result.status, completedAt: result.completedAt,
        stdoutBytes: result.stdout.bytes, stderrBytes: result.stderr.bytes,
        stdoutTail: result.stdout.text.slice(-4096), stderrTail: result.stderr.text.slice(-4096) })
    }, error => Object.assign(state, { status: 'failed', error: { type: 'unknown', message: error.message } }))
    this.tasks.set(state.taskId, { controller, state, done })
    return { ...state }
  }
  async getBackgroundTask(id) { return this.tasks.get(id)?.state }
  async cancelBackgroundTask(id) {
    const task = this.tasks.get(id)
    task?.controller.abort()
    await task?.done
    return task?.state
  }
  async close() {
    await Promise.all([...this.tasks.keys()].map(id => this.cancelBackgroundTask(id)))
    this.tasks.clear()
  }
}
