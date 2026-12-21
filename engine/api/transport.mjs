import { JSON_LIMIT, RAW_LIMIT, RESPONSE_LIMIT } from '../relay.mjs'
import { check } from './fs.mjs'

export async function dispatch(message, route) {
  const { port } = message
  const abort = new AbortController()
  const pending = new Map()
  let started = false
  port.on('message', ({ type, ...rest }) => {
    pending.get(type)?.resolve(rest)
    pending.delete(type)
  })
  port.on('close', () => {
    abort.abort()
    for (const waiter of pending.values()) waiter.reject(abort.signal.reason)
    pending.clear()
  })
  function exchange(request, response) {
    abort.signal.throwIfAborted()
    const wait = Promise.withResolvers()
    pending.set(response, wait)
    port.postMessage(request)
    return wait.promise
  }
  async function* body() {
    let bytes = 0
    for (;;) {
      const { done, value } = await exchange({ type: 'pull' }, 'input')
      if (done) return
      bytes += value.length
      check(bytes <= (message.raw ? RAW_LIMIT : JSON_LIMIT), 413)
      yield value
    }
  }
  let output = Promise.resolve()
  const ctx = {
    ...message, signal: abort.signal, body: body(),
    async json() {
      const chunks = []
      let bytes = 0
      for await (const chunk of this.body) {
        bytes += chunk.length
        check(bytes <= JSON_LIMIT, 413)
        chunks.push(chunk)
      }
      const value = bytes ? JSON.parse(Buffer.concat(chunks).toString()) : {}
      check(value && typeof value === 'object' && !Array.isArray(value))
      return value
    },
    head(status, headers = {}, streaming = true) {
      check(!started, 500)
      started = true
      port.postMessage({ type: 'head', status, headers, streaming })
    },
    send(value) {
      check(Buffer.byteLength(value) <= RESPONSE_LIMIT, 413)
      output = output.then(() => exchange({ type: 'chunk', value }, 'ack'))
      output.catch(() => {})
      return output
    },
    event(value) {
      if (!started) this.head(200, { 'content-type': this.format === 'sse' ? 'text/event-stream' : 'application/x-ndjson' })
      const json = JSON.stringify(value)
      return this.send(this.format === 'sse' ? 'data: ' + json + '\n\n' : json + '\n')
    },
  }
  async function json(status, data) {
    const payload = JSON.stringify(data)
    const size = Buffer.byteLength(payload)
    check(size <= RESPONSE_LIMIT, 413)
    ctx.head(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': size }, false)
    if (ctx.method !== 'HEAD') await ctx.send(payload)
  }
  try {
    const result = await route(ctx)
    if (!started) await json(200, result ?? { ok: true })
    await output
    port.postMessage({ type: 'end' })
  } catch (e) {
    if (abort.signal.aborted) return
    const status = e.status || ({ ENOENT: 404, EEXIST: 409, ENOTEMPTY: 409, ELOOP: 403, EACCES: 403, ENOTDIR: 400 })[e.code] ||
      (e instanceof SyntaxError || e instanceof URIError || e instanceof TypeError ? 400 : 500)
    const error = { error: e.status ? e.message : status === 500 ? 'Engine operation failed' : 'Request rejected', status }
    if (started && ctx.format === 'json') port.postMessage({ type: 'fail' })
    else {
      if (started) await ctx.event({ type: 'error', ...error })
      else await json(status, error)
      port.postMessage({ type: 'end' })
    }
  } finally { port.close() }
}
