import { check } from './fs.mjs'

export async function agent(ctx, ws, host, resource, sid, action) {
  const data = { ...ctx.query, ...await ctx.json() }
  const projectId = data.projectId ?? data.workspaceId
  const { method } = ctx
  if (resource === 'skills' && method === 'GET') return host.skills(ws.resolve(projectId))
  if (resource === 'mcp') {
    const { app, mode } = host.get(data.sessionId ?? data.sid)
    if (method === 'GET') return { servers: await app.listMcpServers() }
    check(method === 'POST' && ['connect','disconnect'].includes(data.action))
    check(mode !== 'plan' || data.action !== 'connect', 403, 'This session is read-only')
    host.validateMcpName(data.name)
    return data.action === 'connect' ? app.connectMcpServer(data.name) : app.disconnectMcpServer(data.name)
  }
  check(resource === 'sessions', 404)
  if (!sid && method === 'GET') return { sessions: await host.list(projectId ? ws.resolve(projectId) : undefined) }
  if (method === 'POST' && (!sid || action === 'resume' || action === 'restore')) {
    const sessionId = sid ?? data.sessionId
    const saved = sessionId && await host.store.getSession(sessionId)
    if (sessionId) check(saved, 404)
    const root = ws.resolve(projectId ?? saved?.directory.split('/').at(-1))
    const profile = data.profile ?? {}
    if (profile.baseURL) {
      const url = new URL(profile.baseURL)
      check(['http:', 'https:'].includes(url.protocol) && !url.username && !url.password)
    }
    const id = await host.create(root, { sessionId, profile:data.profile, servers: data.servers ?? data.mcp?.servers,
      title: data.title, mode: data.mode })
    return { sid: id, sessionId: id }
  }
  if (method === 'DELETE' && !action) return host.delete(sid)
  if (method === 'GET' && !action) {
    const { app, broker } = host.get(sid)
    return { sessionId: sid, transcript: await app.loadSessionTranscript(), permissions: broker.listPendingRequests() }
  }
  if (method === 'GET' && action === 'subagents') return host.get(sid).app.readSubagents()
  check(method === 'POST', 405)
  if (action === 'permission') return host.permission(sid, data.requestId, data.decision)
  if (action === 'cancel') return host.cancel(sid)
  check(action === 'turn', 404)
  const events = []
  const stream = data.stream || ctx.format !== 'json'
  if (stream && ctx.format === 'json') ctx.format = 'ndjson'
  let bytes = 0
  const emit = stream ? event => ctx.event(event) : event => {
    bytes += Buffer.byteLength(JSON.stringify(event))
    if (events.length >= 2048 || bytes > (4 << 20)) {
      host.cancel(sid)
      check(false, 413, 'Turn exceeds inline event limit')
    }
    events.push(event)
  }
  const { turnId, response, resultType } = await host.turn(sid, data.prompt ?? data.text, emit, ctx.signal)
  if (!stream) return { turnId, response, resultType, events }
}
