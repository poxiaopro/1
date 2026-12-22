import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { atomic, check, directory, key, safe, readBytes } from './fs.mjs'
import { freeze } from './previews.mjs'

const busy = new Set()
export async function withMiniapp(home, id, operation) {
  const lock = path.join(home, 'miniapps', key(id))
  check(!busy.has(lock), 409, 'MiniApp operation in progress')
  busy.add(lock)
  try { return await operation() } finally { busy.delete(lock) }
}

async function manifest(base, id) {
  const data = await readBytes(safe(base, key(id) + '/manifest.json'), 1 << 20)
  const item = JSON.parse(data)
  check(item && item.id === id && typeof item.projectId === 'string')
  return item
}

async function inventory(base) {
  const items = []
  for (const id of fs.readdirSync(base)) {
    try { items.push(await manifest(base, id)) }
    catch { /* Ignore unrelated or damaged publications. */ }
  }
  return items
}

export async function ownedMiniapps(home, projectId) {
  const base = directory(home, 'miniapps')
  return (await inventory(base)).filter(item => item.projectId === projectId).map(item => safe(base, item.id))
}

export async function miniapps(ctx, previews, id, op) {
  const base = directory(previews.ws.home, 'miniapps')
  check(!op || (ctx.method === 'POST' && op === 'publish'), 404)
  if (ctx.method === 'GET') return id ? manifest(base, id) : { miniapps: await inventory(base) }
  const data = ctx.method === 'POST' ? await ctx.json() : {}
  const target = key(id ?? data.id ?? randomUUID())
  return withMiniapp(previews.ws.home, target, () => mutate(ctx, previews, base, target, !!id, data))
}

async function mutate(ctx, previews, base, id, existing, data) {
  if (existing && ctx.method === 'DELETE') {
    const root = safe(base, key(id))
    for (const entry of walkDirectories(root)) fs.chmodSync(entry, 0o700)
    fs.rmSync(root, { recursive: true })
    return { ok: true }
  }
  check(ctx.method === 'POST', 405)
  const old = existing ? await manifest(base, id) : {}
  const projectId = data.projectId ?? old.projectId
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
