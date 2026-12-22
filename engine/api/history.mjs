import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { check, readChunks, safe } from './fs.mjs'
import { walk } from './previews.mjs'

async function inspect(file, signal, budget) {
  if (!file) return { text:'', size:0 }
  const hash = createHash('sha256')
  let size = 0
  const parts = []
  for await (const chunk of readChunks(file, signal)) {
    hash.update(chunk)
    size += chunk.length
    if (size <= budget) parts.push(chunk)
  }
  const result = { hash:hash.digest('hex'), size }
  if (size <= budget) {
    const data = Buffer.concat(parts)
    if (!data.includes(0)) {
      try { result.text = new TextDecoder('utf8', {fatal:true}).decode(data) }
      catch (e) { if (!(e instanceof TypeError)) throw e }
    }
  }
  return result
}

// Every rename has an on-disk inverse. A missing new-N means it was
// installed. An existing old-N means the original still needs restoring.
// Finish removing installed entries before putting any originals back.
export function rollbackRestore(stage, current, { wanted, existing }) {
  if (!fs.existsSync(current)) fs.mkdirSync(current, {mode:0o700})
  const installing = safe(stage, 'installing')
  if (fs.existsSync(installing)) {
    for (let i = wanted.length - 1; i >= 0; i--) {
      const src = safe(stage, 'new-' + i)
      if (fs.existsSync(src)) continue
      const target = safe(current, wanted[i])
      if (!fs.existsSync(target)) continue
      check(!fs.statSync(target).isDirectory() || !fs.readdirSync(target).length, 409)
      fs.renameSync(target, src)
    }
    fs.unlinkSync(installing)
  }
  for (let i = existing.length - 1; i >= 0; i--) {
    const src = safe(stage, 'old-' + i)
    if (!fs.existsSync(src)) continue
    const target = safe(current, existing[i])
    check(!fs.existsSync(target), 409, 'Restore rollback conflict')
    fs.mkdirSync(path.dirname(target), {recursive:true, mode:0o700})
    fs.renameSync(src, target)
  }
  fs.unlinkSync(safe(stage, 'journal.json'))
}

async function restore(current, frozen, data, signal) {
  const stage = path.join(data, 'restore-' + randomUUID())
  fs.mkdirSync(stage, {mode:0o700})
  const journal = path.join(stage, 'journal.json')
  let record
  try {
    const wanted = [...walk(frozen)]
    for (const [i, entry] of wanted.entries()) {
      const src = path.join(stage, 'new-' + i)
      if (entry.directory) { fs.mkdirSync(src, {mode:0o700}); continue }
      const out = await fs.promises.open(src, 'wx', 0o600 | (entry.mode & 0o100))
      try {
        for await (const chunk of readChunks(safe(frozen, entry.relative), signal)) await out.writeFile(chunk)
        await out.sync()
      } finally { await out.close() }
    }
    const existing = [...walk(current)].reverse()
    const folders = new Set(wanted.filter(e => e.directory).map(e => e.relative))
    signal?.throwIfAborted()
    record = { id:path.basename(current), existing:existing.map(e=>e.relative), wanted:wanted.map(e=>e.relative) }
    const temp = path.join(stage, 'journal.tmp')
    fs.writeFileSync(temp, JSON.stringify(record), {flag:'wx', flush:true, mode:0o600})
    fs.renameSync(temp, journal)
    // Excluded entries and their enclosing directories stay in place.
    for (const [i, entry] of existing.entries()) {
      const target = safe(current, entry.relative)
      if (entry.directory && (folders.has(entry.relative) || fs.readdirSync(target).length)) continue
      fs.renameSync(target, path.join(stage, 'old-' + i))
    }
    fs.writeFileSync(path.join(stage, 'installing'), '', {flag:'wx', flush:true})
    for (const [i, entry] of wanted.entries()) {
      const target = safe(current, entry.relative)
      if (entry.directory && fs.existsSync(target)) continue
      check(!fs.existsSync(target), 409, 'Cannot replace protected directory')
      fs.renameSync(path.join(stage, 'new-' + i), target)
    }
    fs.unlinkSync(journal) // Commit before discarding any backups.
    return { ok:true }
  } catch (error) {
    if (fs.existsSync(journal)) {
      try { rollbackRestore(stage, current, record) }
      catch (cause) { throw new AggregateError([error, cause], 'Restore rollback failed, backup retained at ' + stage) }
    }
    throw error
  } finally {
    if (!fs.existsSync(journal)) fs.rmSync(stage, {recursive:true, force:true})
  }
}

export async function history(ctx, previews, id, action) {
  check(['diff','restore'].includes(action))
  const { snapshotId } = await ctx.json()
  check(typeof snapshotId === 'string')
  const frozen = previews.root(id, snapshotId), current = previews.ws.resolve(id)
  if (action === 'restore') return restore(current, frozen, previews.ws.data, ctx.signal)
  const files = root => new Set([...walk(root)].filter(e => !e.directory).map(e => e.relative))
  const before = files(frozen), after = files(current)
  const changes = []
  let budget = 512 * 1024
  for (const name of new Set([...before, ...after])) {
    const room = name.split('/').some(part => part.startsWith('.')) ? -1 : budget
    const left = await inspect(before.has(name) && safe(frozen,name), ctx.signal, room)
    const right = await inspect(after.has(name) && safe(current,name), ctx.signal, room - left.size)
    if (left.hash === right.hash) continue
    if (changes.length === 500) return { changes, truncated:true }
    const row = { path:name, kind:!left.hash ? 'added' : !right.hash ? 'deleted' : 'modified' }
    if (left.text !== undefined && right.text !== undefined) {
      budget -= left.size + right.size
      Object.assign(row, {before:left.text, after:right.text})
    }
    changes.push(row)
  }
  return {changes}
}
