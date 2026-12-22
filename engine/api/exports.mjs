import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { Zip, ZipPassThrough } from 'fflate'
import { atomic, check, directory, safe, key } from './fs.mjs'
import { html } from './html.mjs'
import { walk } from './previews.mjs'

async function zip(root, put) {
  let error
  const pending = []
  const archive = new Zip((err, chunk) => {
    if (err) error = err
    else pending.push(chunk)
  })
  async function drain() {
    if (error) throw error
    for (const chunk of pending.splice(0)) await put(chunk)
  }
  for (const { relative, directory } of walk(root)) {
    const file = new ZipPassThrough(relative + (directory ? '/' : ''))
    archive.add(file)
    if (!directory) {
      for await (const chunk of fs.createReadStream(safe(root, relative), { flags: fs.constants.O_NOFOLLOW })) {
        file.push(chunk)
        await drain()
      }
    }
    file.push(new Uint8Array(), true)
    await drain()
  }
  archive.end()
  await drain()
}

export async function exportProject(ctx, previews) {
  check(ctx.method === 'POST', 405)
  const data = await ctx.json()
  const { format, snapshotId, entry = 'index.html' } = data
  check(['zip','html'].includes(format))
  const projectId = data.projectId ?? data.workspaceId
  let root = previews.root(projectId, snapshotId)
  if (data.miniappId !== undefined) {
    check(!snapshotId)
    const dir = safe(previews.ws.home, 'miniapps/' + key(data.miniappId))
    const manifest = JSON.parse(fs.readFileSync(safe(dir, 'manifest.json'), 'utf8'))
    check(manifest.projectId === projectId, 403)
    root = safe(dir, key(manifest.version))
  }
  const dir = directory(previews.ws.home, '.ios/exports')
  const exportId = randomUUID()
  const name = exportId + '.' + format
  const size = await atomic(dir, name, async put => {
    if (format === 'zip') return zip(root, put)
    check(/\.html$/i.test(entry))
    return html(root, entry, put)
  }, ctx.signal)
  return { exportId, format, size, path: path.join(dir, name) }
}
