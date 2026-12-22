import { routeParts } from '../relay.mjs'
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
    const [area, ...parts] = routeParts(ctx.pathname)
    const [id, , action] = parts
    const removing = ctx.method === 'DELETE' && area === 'workspaces' && parts.length === 1
    const session = id === 'sessions' && ctx.method === 'POST' && ['terminal','agent'].includes(area)
    const cancel = session && action === 'cancel'
    const longTask = session && action === (area === 'terminal' ? 'run' : 'turn')
    const writer = !removing && !cancel && !longTask && !['GET','HEAD'].includes(ctx.method)
    check(cancel || (!deleting && (!removing || writers === 0)), 409, 'Workspace operation in progress')
    if (removing) deleting = terminals.deleting = id
    if (writer) writers++
    try { return await handle(ctx, area, parts) }
    finally {
      if (removing) deleting = terminals.deleting = false
      if (writer) writers--
    }
  }
  async function handle(ctx, area, parts) {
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
          await Promise.all([terminals.stopProject(id), Promise.resolve(host).then(h => h?.releaseDirectory(root))])
          await pool.evict(root)
          const result = ws.remove(id, await ownedMiniapps(ws.home,id))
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
