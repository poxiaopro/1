import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { atomic, check, directory, key, safe } from './fs.mjs'
import { freeze } from './previews.mjs'

export function ownedMiniapps(home, projectId) {
  const base = directory(home, 'miniapps')
  return fs.readdirSync(base).filter(n => !n.startsWith('.')).filter(n => {
    const file = safe(base, key(n) + '/manifest.json')
    return fs.existsSync(file) && JSON.parse(fs.readFileSync(file,'utf8')).projectId === projectId
  }).map(n => safe(base, n))
}

export async function miniapps(ctx, previews, id, op) {
  const base = directory(previews.ws.home, 'miniapps')
  const manifest = id => JSON.parse(fs.readFileSync(safe(base, key(id) + '/manifest.json'), 'utf8'))
  if (ctx.method === 'GET') {
    if (id) return manifest(id)
    return { miniapps: fs.readdirSync(base).filter(n => !n.startsWith('.') &&
      fs.existsSync(safe(base, key(n) + '/manifest.json'))).map(manifest) }
  }
  if (id && ctx.method === 'DELETE') {
    const root = safe(base, key(id))
    for (const entry of walkDirectories(root)) fs.chmodSync(entry, 0o700)
    fs.rmSync(root, { recursive: true })
    return { ok: true }
  }
  check(ctx.method === 'POST' && (!op || op === 'publish'), 405)
  const data = await ctx.json()
  const old = id ? manifest(id) : {}
  const projectId = data.projectId ?? old.projectId
  id = key(id ?? data.id ?? randomUUID())
  check(!old.projectId || old.projectId === projectId, 409)
  if (!old.projectId) check(!fs.existsSync(safe(base,id)), 409)
  const root = previews.root(projectId, data.snapshotId)
  const entry = data.entry ?? old.entry ?? 'index.html'
  check(fs.statSync(safe(root, entry)).isFile())
  const app = directory(base, id)
  const version = randomUUID()
  await freeze(root, app, version, ctx.signal)
  const result = { id, name: data.name ?? old.name ?? id, projectId, version, entry, publishedAt: Date.now() }
  await atomic(app, 'manifest.json', put => put(JSON.stringify(result)), ctx.signal)
  return result
}
function* walkDirectories(dir) {
  yield dir
  for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
    if (item.isDirectory()) yield* walkDirectories(path.join(dir, item.name))
  }
}
