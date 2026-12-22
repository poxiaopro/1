import { stringEnv } from '../runtime/shell.mjs'
import path from 'node:path'
import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import { check, safe } from './fs.mjs'
import { IosCredentialAdapter, shellEnv } from '../zcode/ios-adapters.mjs'

export class Terminals {
  sessions = new Map()
  constructor(workspaces, pool, credentialFile) {
    this.credentials = new IosCredentialAdapter(credentialFile)
    this.workspaces = workspaces
    this.pool = pool
    workspaces.db.exec(`CREATE TABLE IF NOT EXISTS terminals (
      sid TEXT PRIMARY KEY, projectId TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      state TEXT NOT NULL
    )`)
  }
  async restore() {
    // Never store a plaintext environment. Without a provisioned file (e.g.
    // desktop development), sessions live only for the lifetime of this Worker.
    this.cipher = this.credentials.cipher(path.join(this.workspaces.data,'pocketlab.sqlite'))
    if (!this.cipher) return
    const rows = this.workspaces.db.prepare('SELECT * FROM terminals').all()
    for (const row of rows) {
      try {
        check(row.state.startsWith('enc:v2:env:'))
        const state = JSON.parse(await this.cipher.decrypt(row.state))
        check(state.sid === row.sid && state.projectId === row.projectId)
        const root = this.workspaces.resolve(row.projectId)
        state.cwd = safe(root, state.cwd, true)
        if (!fs.statSync(state.cwd, { throwIfNoEntry:false })?.isDirectory()) state.cwd = root
        this.sessions.set(row.sid, state)
      } catch { /* A stale directory or rotated key must not disable other sessions. */ }
    }
  }
  async save({sid, projectId, cwd, env}) {
    if (!this.cipher) return
    const relative = path.relative(this.workspaces.resolve(projectId), cwd)
    const state = await this.cipher.encrypt(JSON.stringify({sid,projectId,cwd:relative,env}))
    if (!this.sessions.has(sid)) return
    this.workspaces.db.prepare('INSERT OR REPLACE INTO terminals VALUES (?,?,?)').run(sid,projectId,state)
  }
  async stopProject(id) {
    await (this.ready ??= this.restore())
    const pending = []
    for (const session of this.sessions.values()) {
      if (session.projectId !== id || !session.abort) continue
      session.abort.abort()
      pending.push(session.done)
    }
    await Promise.all(pending)
  }
  async route(ctx, sid, op) {
    await (this.ready ??= this.restore())
    const { method, signal } = ctx
    const data = await ctx.json()
    const view = s => ({ sid: s.sid, projectId: s.projectId, cwd: s.cwd, busy: !!s.abort })
    if (!sid && method === 'GET') return { sessions: [...this.sessions.values()].map(view) }
    if (!sid && method === 'POST') {
      const projectId = data.projectId ?? data.workspaceId
      const root = this.workspaces.resolve(projectId)
      const cwd = safe(root, data.cwd, true)
      check(fs.statSync(cwd).isDirectory())
      check(data.env === undefined || (data.env && Object.getPrototypeOf(data.env) === Object.prototype))
      const env = { ...shellEnv(this.workspaces.home), ...data.env }
      check(Object.values(env).every(v => typeof v === 'string'))
      const session = { sid: randomUUID(), cwd, projectId, env:stringEnv(env) }
      this.sessions.set(session.sid, session)
      try { await this.save(session) } catch (e) { this.sessions.delete(session.sid); throw e }
      return view(session)
    }
    const session = this.sessions.get(sid)
    check(session, 404)
    if (!op && method === 'GET') return view(session)
    if (!op && method === 'DELETE') {
      session.abort?.abort()
      await session.done
      this.sessions.delete(sid)
      this.workspaces.db.prepare('DELETE FROM terminals WHERE sid=?').run(sid)
      return { ok: true }
    }
    check(method === 'POST', 405)
    if (op === 'cancel') { session.abort?.abort(); return { ok: true } }
    check(op === 'run', 404)
    check(!session.abort && this.deleting !== session.projectId, 409)
    const command = data.command ?? data.cmd
    check(typeof command === 'string')
    const root = this.workspaces.resolve(session.projectId)
    const cwd = safe(root, path.relative(root, session.cwd), true)
    let finish
    session.done = new Promise(resolve => { finish = resolve })
    session.abort = new AbortController()
    const ports = session.ports = new Set()
    const stop = AbortSignal.any([signal, session.abort.signal])
    try {
      if (ctx.format !== 'json') await ctx.event({ type: 'started', sid })
      // Direct Node output can bypass the shell accumulator. Never mirror
      // intermediate pipeline data, substitutions or redirected descriptors.
      const direct = /^(?:node|pnpm)(?:[ \t]+(?:'[^']*'|"[^"$\x60\\]*"|[a-zA-Z0-9_./=:+-]+))*[ \t]*$/.test(command.trim())
      const output = ctx.format === 'json' ? undefined : (type,text) => {
        if (!stop.aborted) ctx.event({type,text}).catch(() => {
          if (session.ports === ports) session.abort?.abort()
        })
      }
      const onListener = (port, listening) => {
        if (listening && session.ports === ports && !stop.aborted) {
          ports.add(port)
          if (ctx.format !== 'json') ctx.event({type:'listening',port}).catch(() => {})
        } else ports.delete(port)
      }
      const { stdout, stderr, exitCode, env } = await this.pool.exec([root], command, {
        cwd, onOutput:direct ? output : undefined, onStatement:output, onListener, env: stringEnv(session.env), replaceEnv: true, rawScript: true, signal: stop,
      })
      if (env?.PWD && !stop.aborted) {
        session.cwd = safe(root, path.relative(root, env.PWD), true)
        session.env = stringEnv(env)
        await this.save(session)
      }
      const result = { exitCode, cwd: session.cwd, cancelled: stop.aborted }
      if (ctx.format === 'json') return { ...result, stdout, stderr }
      if (stdout) await ctx.event({ type: 'stdout', text: stdout })
      if (stderr) await ctx.event({ type: 'stderr', text: stderr })
      await ctx.event({ type: 'exit', ...result })
    } finally { session.abort = null; session.ports = null; finish() }
  }
}
