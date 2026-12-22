import { privateName } from './policy.mjs'
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { check, directory, safe, key, sendFile, readChunks } from './fs.mjs'

export const types = {
  html: 'text/html; charset=utf-8', css: 'text/css; charset=utf-8', js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8', json: 'application/json', txt: 'text/plain; charset=utf-8',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', svg: 'image/svg+xml',
  webp: 'image/webp', ico: 'image/x-icon', woff: 'font/woff', woff2: 'font/woff2', avif: 'image/avif',
  mp3: 'audio/mpeg', mp4: 'video/mp4', wav: 'audio/wav', webm: 'video/webm',
}
export function* walk(root, name = '') {
  for (const child of fs.readdirSync(safe(root, name, true)).sort()) {
    if (privateName(child) || /^(?:node_modules$|\.git$|\.pending-)/i.test(child)) continue
    const relative = path.join(name, child)
    const st = fs.lstatSync(safe(root, relative))
    check(st.isDirectory() || st.isFile(), 403)
    yield { relative, directory: st.isDirectory(), mode:st.mode }
    if (st.isDirectory()) yield* walk(root, relative)
  }
}

export async function freeze(root, parent, id, signal) {
  const stage = fs.mkdtempSync(path.join(parent, '.pending-'))
  const dirs = [stage]
  try {
    for (const entry of walk(root)) {
      signal?.throwIfAborted()
      const from = safe(root, entry.relative)
      const to = safe(stage, entry.relative)
      if (entry.directory) { fs.mkdirSync(to); dirs.push(to) }
      else {
        const out = await fs.promises.open(to, 'wx', 0o400 | (entry.mode & 0o100))
        try {
          for await (const chunk of readChunks(from, signal)) await out.writeFile(chunk)
        } finally { await out.close() }
      }
    }
    for (const dir of dirs.reverse()) fs.chmodSync(dir, 0o500)
    fs.renameSync(stage, safe(parent, id))
  } catch (e) {
    for (const dir of dirs) fs.chmodSync(dir, 0o700)
    fs.rmSync(stage, { recursive: true, force: true })
    throw e
  }
}

export class Previews {
  sessions = new Map()
  constructor(ws, terminals) { this.ws = ws; this.terminals = terminals }
  forget(id) {
    for (const [sid, state] of this.sessions) if (state.id === id) this.sessions.delete(sid)
  }
  snapshots(id) {
    this.ws.get(id)
    return directory(this.ws.data, 'snapshots/' + key(id))
  }
  root(id, snapshotId) {
    if (snapshotId === undefined) return this.ws.resolve(id)
    const root = safe(this.snapshots(id), key(snapshotId))
    check(fs.statSync(root).isDirectory(), 404)
    return root
  }
  async snapshot(id, signal) {
    const snapshotId = randomUUID()
    await freeze(this.ws.resolve(id), this.snapshots(id), snapshotId, signal)
    return { projectId: id, snapshotId }
  }
  async route(ctx, previewId, ...parts) {
    if (!previewId && ctx.method === 'POST') {
      const data = await ctx.json()
      const id = data.projectId ?? data.workspaceId
      const {devPort} = data
      let owner
      if (devPort !== undefined) {
        const task = [...this.terminals.sessions.values()].find(s => s.projectId === id && s.abort &&
          !s.abort.signal.aborted && s.ports?.has(devPort))
        check(data.mode === 'dev' && !data.snapshotId && Number.isInteger(devPort) && task, 403)
        owner = { sid:task.sid, ports:task.ports, devPort }
      }
      let snapshotId = data.snapshotId
      if (snapshotId !== undefined) key(snapshotId)
      if (!snapshotId && ['published','frozen','snapshot'].includes(data.mode)) {
        snapshotId = (await this.snapshot(id, ctx.signal)).snapshotId
      }
      this.root(id, snapshotId)
      const previewId = randomUUID()
      this.sessions.set(previewId, { id, owner, snapshotId, entry: data.entry ?? 'index.html' })
      return { previewId, snapshotId, devPort, url: '/v1/previews/' + previewId + '/' }
    }
    const record = this.sessions.get(previewId)
    check(record, 404)
    if (ctx.method === 'DELETE' && !parts.length) return { ok: this.sessions.delete(previewId) }
    check(['GET','HEAD'].includes(ctx.method), 405)
    if (record.owner) {
      const {sid,ports,devPort} = record.owner
      const task = this.terminals.sessions.get(sid)
      check(ctx.method === 'HEAD' && !parts.join('/') && task?.ports === ports &&
        task.abort && !task.abort.signal.aborted && ports.has(devPort), 403)
      return ctx.head(204)
    }
    const name = parts.join('/') || record.entry
    check(!name.split('/').some(part => part.startsWith('.')), 403)
    const type = types[path.extname(name).toLowerCase().slice(1)]
    check(typeof type === 'string', 415)
    return sendFile(ctx, safe(this.root(record.id, record.snapshotId), name), type)
  }
}
