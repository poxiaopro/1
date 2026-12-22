import { MessageChannel } from 'node:worker_threads'

export const JSON_LIMIT = 8 << 20
export const RAW_LIMIT = 64 << 20
export const RESPONSE_LIMIT = 8 << 20
let inflight = 0
const allowed = new Set(['content-type','content-length','content-range','accept-ranges'])

// Decode exactly once for each decision. Pass the original path across the relay.
export function routeParts(pathname, allowOther = false) {
  const parts = pathname.replace(/\/+$/, '').split('/').map(decodeURIComponent)
  if (allowOther && parts[1] !== 'v1') return []
  if (parts.shift() !== '' || parts.shift() !== 'v1' ||
      parts.some(p => !p || p === '.' || p === '..' || /[\\/\0]/.test(p)))
    throw Object.assign(Error('Invalid path'), { status:403 })
  const [area, id, op] = parts
  const max = area === 'previews' ? Infinity : area === 'exports' ? 1 :
    area === 'fs' ? 2 : area === 'miniapps' ? 3 :
    area === 'agent' && id !== 'sessions' ? 2 : 4
  if (parts.length > max || (area === 'workspaces' && op && !['fs','git','snapshots'].includes(op)))
    throw Object.assign(Error('Unknown route'), { status:404 })
  return parts
}

// One channel per authenticated request. Each side has one outstanding chunk.
// The request, socket, authorization and control-file proof stay in main.
export function relay(worker, active, req, res) {
  function reject(status) { req.resume(); res.writeHead(status).end() }
  if (active.size >= 32) return reject(503)
  const [pathname, search] = req.url.split(/\?(.*)/s)
  let parts
  try { parts = routeParts(pathname, true) } catch (e) { return reject(e.status ?? 400) }
  const jsonType = /^application\/json\b/i.test(req.headers['content-type'])
  const raw = !jsonType && (parts.length === 2 || (parts.length === 4 && parts[0] === 'workspaces')) &&
    parts.at(-2) === 'fs' && parts.at(-1) === 'write'
  const limit = raw ? RAW_LIMIT : JSON_LIMIT
  if (Number(req.headers['content-length']) > limit) return reject(413)
  let bytes = 0, reserved = 0, streaming = false, sent = 0
  const { port1: port, port2 } = new MessageChannel()
  const input = req.iterator({ destroyOnReturn: false })
  const finish = () => {
    if (!active.delete(fail)) return
    inflight -= reserved
    void input.return().catch(() => {})
    port.close()
    req.resume()
  }
  const fail = () => {
    finish()
    if (res.headersSent) res.destroy()
    else if (!res.destroyed) res.writeHead(503).end()
  }
  req.once('aborted', finish)
  res.once('close', finish)
  active.add(fail)
  port.once('close', () => { if (active.has(fail)) fail() })
  port.on('message', async message => {
    try {
      switch (message.type) {
        case 'pull': {
          const { done, value } = await input.next()
          if (!active.has(fail)) return
          if (!done) {
            bytes += value.length
            if (bytes > limit || (!raw && inflight + value.length > (32 << 20))) {
              finish()
              return res.writeHead(bytes > limit ? 413 : 503).end()
            }
            if (!raw) { inflight += value.length; reserved += value.length }
          }
          port.postMessage({ type: 'input', done, value })
          break
        }
        case 'head':
          streaming = message.streaming === true
          if (!streaming && Number(message.headers['content-length']) > RESPONSE_LIMIT) return fail()
          for (const [name, value] of Object.entries(message.headers)) if (allowed.has(name)) res.setHeader(name, value)
          res.setHeader('X-Content-Type-Options', 'nosniff')
          res.writeHead(message.status)
          res.flushHeaders()
          break
        case 'chunk': {
          const size = Buffer.byteLength(message.value)
          sent += size
          if (size > RESPONSE_LIMIT || (!streaming && sent > RESPONSE_LIMIT)) return fail()
          res.write(message.value, error => {
            if (error) return fail()
            try { port.postMessage({ type: 'ack' }) } catch { fail() }
          })
          break
        }
        case 'end': finish(); res.end(); break
        default: fail()
      }
    } catch { fail() }
  })
  try {
    worker.postMessage({ type: 'request', port: port2, method: req.method, pathname,
      query: Object.fromEntries(new URLSearchParams(search)), range: req.headers.range,
      jsonType, raw,
      format: req.headers.accept?.includes('text/event-stream') ? 'sse' :
        req.headers.accept?.includes('ndjson') ? 'ndjson' : 'json' }, [port2])
  } catch { fail() }
}
