import { history } from './history.mjs'
import { Workspaces } from './workspaces.mjs'
import { files, check } from './fs.mjs'
import { Terminals } from './terminal.mjs'
import { git } from './git.mjs'
import { agent } from './agent.mjs'
import { Previews } from './previews.mjs'
import { miniapps, ownedMiniapps } from './miniapps.mjs'
import { exportProject } from './exports.mjs'

export function createAPI(home, pool) {
  const credentialFile = process.env.ZCODE_CREDENTIAL_SECRET_FILE
  delete process.env.ZCODE_CREDENTIAL_SECRET_FILE
  const ws = new Workspaces(home)
  const terminals = new Terminals(ws, pool, credentialFile)
  const previews = new Previews(ws, terminals)
  let host
  let deleting = false, writers = 0
  async function route(ctx) {
    const removing = ctx.method === 'DELETE' && /^\/v1\/workspaces\/[^/]+$/.test(decodeURIComponent(ctx.pathname))
    const writer = !removing && !['GET','HEAD'].includes(ctx.method) && !/^\/v1\/(?:agent\/sessions\/[^/]+\/turn|terminal\/sessions\/[^/]+\/run)$/.test(ctx.pathname)
    check(!deleting && (!removing || writers === 0), 409, 'Workspace operation in progress')
    if (removing) deleting = true
    if (writer) writers++
    try { return await handle(ctx) }
    finally {
      if (removing) deleting = false
      if (writer) writers--
    }
  }
  async function handle(ctx) {
    // Decode once, before normalization, so that encoded dot segments remain visible.
    const [, version, area, ...parts] = ctx.pathname.split('/').map(decodeURIComponent)
    check(version === 'v1' && !parts.some(p => p === '..' || /[\\/\0]/.test(p)), 403)
    const [id, op, sub] = parts
    const { method } = ctx
    switch (area) {
      case 'fs': return files(ctx, ws.resolve(ctx.query.projectId ?? ctx.query.workspaceId), id)
      case 'workspaces':
        if (!id && method === 'GET') return ws.list()
        if (!id && method === 'POST') return ws.create(await ctx.json())
        if (id === 'migrate-legacy' && method === 'POST') return ws.create(await ctx.json(), true)
        if (op === 'fs') return files(ctx, ws.resolve(id), sub)
        if (op === 'git' && sub === 'run') return git(ctx, ws.resolve(id))
        if (op === 'snapshots' && method === 'POST') return sub ? history(ctx, previews, id, sub) : previews.snapshot(id, ctx.signal)
        check(!op && id, 404)
        if (method === 'GET') return ws.get(id)
        if (method === 'PUT' || method === 'PATCH') return ws.update(id, await ctx.json())
        if (method === 'DELETE') {
          const root = ws.resolve(id)
          const opened = await host
          await opened?.releaseDirectory(root)
          for (const state of terminals.sessions.values()) if (state.projectId === id) state.abort?.abort()
          await pool.evict(root)
          const result = ws.remove(id, ownedMiniapps(ws.home,id))
          previews.forget(id)
          for (const [sid, state] of terminals.sessions) if (state.projectId === id) terminals.sessions.delete(sid)
          return result
        }
        break
      case 'terminal':
        check(id === 'sessions', 404)
        return terminals.route(ctx, op, sub)
      case 'agent':
        host ??= import('../zcode/host.mjs').then(({ PocketLabZCodeHost }) =>
          PocketLabZCodeHost.open({ home: ws.home, pool, credentialFile })
        ).catch(e => { host = undefined; throw e })
        return agent(ctx, ws, await host, ...parts)
      case 'previews': return previews.route(ctx, ...parts)
      case 'exports': return exportProject(ctx, previews)
      case 'miniapps': return miniapps(ctx, previews, ...parts)
    }
    check(false, 404)
  }
  return { route, async close() {
    try { await Promise.allSettled([Promise.resolve(host).then(h => h?.close()), pool.close()]) }
    finally { ws.db.close() }
  } }
}
