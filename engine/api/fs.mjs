import { sensitive, regular, visible } from './policy.mjs'
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

export function check(condition, status = 400, message = 'Invalid request') {
  if (!condition) throw Object.assign(new Error(message), { status })
}
export function key(id) {
  check(typeof id === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(id))
  return id
}

// Reject links (including dangling links) at every existing component. Validate
// the root itself as well, even if a terminal has replaced the project directory.
export function safe(root, name = '', allowRoot = false) {
  check(typeof name === 'string' && !path.isAbsolute(name) && !/[\\\0]/.test(name), 403)
  const parts = name.split('/').filter(p => p && p !== '.')
  check(allowRoot || parts.length, 403)
  check(!parts.some(p => p === '..' || sensitive(p)), 403)
  check(fs.realpathSync(root) === root, 403)
  let target = root
  for (const part of parts) {
    target = path.join(target, part)
    const st = fs.lstatSync(target, { throwIfNoEntry: false })
    if (st) check(regular(st) && fs.realpathSync(target) === target, 403)
  }
  return target
}

export function directory(root, name) {
  const dir = safe(root, name)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  return safe(root, name)
}

export async function atomic(root, name, write, signal) {
  const target = safe(root, name)
  const tmp = path.join(path.dirname(target), '.pending-' + randomUUID())
  const handle = await fs.promises.open(tmp, 'wx', fs.statSync(target, { throwIfNoEntry: false })?.mode ?? 0o600)
  let size = 0, committed = false
  try {
    try {
      await write(async data => {
        signal?.throwIfAborted()
        await handle.writeFile(data)
        size += Buffer.byteLength(data)
      })
      await handle.sync()
    } finally { await handle.close() }
    signal?.throwIfAborted()
    safe(root, path.relative(root, tmp))
    fs.renameSync(tmp, safe(root, name))
    committed = true
    return size
  } finally {
    if (!committed) {
      try { fs.unlinkSync(safe(root, path.relative(root, tmp))) } catch {}
    }
  }
}

// Pin the checked inode and bound reads even when a writer appends concurrently.
export async function* readChunks(file, signal, limit = 64 << 20) {
  signal?.throwIfAborted()
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    const st = fs.fstatSync(fd)
    check(st.isFile() && st.nlink === 1, 403)
    check(st.size <= limit, 413)
    for (let pos = 0; pos < st.size;) {
      signal?.throwIfAborted()
      const chunk = Buffer.allocUnsafeSlow(Math.min(65536, st.size - pos))
      const n = fs.readSync(fd, chunk, 0, chunk.length, pos)
      check(n, 409)
      yield chunk.subarray(0, n)
      pos += n
    }
    const end = fs.fstatSync(fd)
    check(end.size === st.size && end.nlink === 1 && end.mtimeMs === st.mtimeMs, 409)
  } finally { fs.closeSync(fd) }
}

export async function readBytes(file, limit, signal) {
  const chunks = []
  for await (const chunk of readChunks(file, signal, limit)) chunks.push(chunk)
  return Buffer.concat(chunks)
}

export async function sendFile(ctx, file, mime = 'application/octet-stream') {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    const st = fs.fstatSync(fd)
    check(st.isFile(), 404)
    check(st.nlink === 1, 403)
    const { size } = st
    let start = 0, end = size - 1
    const headers = { 'content-type': mime, 'accept-ranges': 'bytes' }
    if (ctx.range) {
      const range = /^bytes=(\d*)-(\d*)$/.exec(ctx.range)
      if (range?.[1]) {
        start = Number(range[1])
        if (range[2]) end = Math.min(end, Number(range[2]))
      } else if (range) start = Math.max(0, size - Number(range[2]))
      if (!range || !size || start > end) return ctx.head(416, { 'content-range': 'bytes */' + size })
      headers['content-range'] = 'bytes ' + start + '-' + end + '/' + size
    }
    ctx.head(ctx.range ? 206 : 200, { ...headers, 'content-length': end - start + 1 })
    if (ctx.method === 'HEAD') return
    for (let pos = start; pos <= end;) {
      const chunk = Buffer.allocUnsafeSlow(Math.min(65536, end + 1 - pos))
      const n = fs.readSync(fd, chunk, 0, chunk.length, pos)
      check(n, 409)
      await ctx.send(chunk.subarray(0, n))
      pos += n
    }
  } finally { fs.closeSync(fd) }
}

function info(file, name) {
  const st = fs.lstatSync(file)
  return { path: name, type: st.isDirectory() ? 'directory' : 'file', size: st.size, mtime: st.mtimeMs }
}
export async function files(ctx, root, op) {
  const { method, query } = ctx
  const reading = ['list','stat','read'].includes(op)
  check(reading ? ['GET','HEAD','POST'].includes(method) :
    ['POST','PUT','PATCH','DELETE'].includes(method), 405)
  const raw = op === 'write' && !ctx.jsonType
  const data = raw || method === 'GET' || method === 'HEAD' ? query : { ...query, ...await ctx.json() }
  const name = data.path ?? data.from ?? ''
  const file = safe(root, name, op === 'list' || op === 'stat')
  switch (op) {
    case 'list':
      return { files: fs.readdirSync(file).filter(n => visible(path.join(file,n))).map(n => {
        const child = path.join(name, n)
        return info(safe(root, child), child)
      }) }
    case 'stat': return info(file, name)
    case 'read': return sendFile(ctx, file)
    case 'write': {
      if (data.createParents) fs.mkdirSync(path.dirname(file), { recursive: true })
      const size = await atomic(root, name, async put => {
        if (raw) for await (const chunk of ctx.body) await put(chunk)
        else { check(typeof data.content === 'string'); await put(data.content) }
      }, ctx.signal)
      return { path: name, size }
    }
    case 'mkdir': fs.mkdirSync(file, { recursive: true }); break
    case 'move': fs.renameSync(file, safe(root, data.to)); break
    case 'delete': fs.rmSync(file, { recursive: data.recursive === true || data.recursive === 'true' }); break
    default: check(false, 404)
  }
  return { ok: true }
}
