import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { atomic, check, directory, safe } from './fs.mjs'
import { walk } from './previews.mjs'

// Keep large files out of workspace metadata and WebKit messages. Compare
// bytes, returning a bounded text sample only for complete UTF-8 files.
async function digest(file, signal) {
  const hash = createHash('sha256')
  for await (const chunk of fs.createReadStream(file, { signal, flags: fs.constants.O_NOFOLLOW })) hash.update(chunk)
  return hash.digest('hex')
}
function entries(root) {
  return new Map([...walk(root)].filter(e => !e.directory).map(({ relative }) => [relative, safe(root, relative)]))
}
export async function history(ctx, previews, id, action) {
  check(['diff','restore'].includes(action))
  const { snapshotId } = await ctx.json()
  check(typeof snapshotId === 'string')
  const frozen = previews.root(id, snapshotId), current = previews.ws.resolve(id)
  const before = entries(frozen), after = entries(current)
  const changes = []
  let budget = 512 * 1024
  for (const name of new Set([...before.keys(), ...after.keys()])) {
    const a = before.get(name), b = after.get(name)
    if (a && b && await digest(a, ctx.signal) === await digest(b, ctx.signal)) continue
    const row = { path:name, kind:!a ? 'added' : !b ? 'deleted' : 'modified' }
    changes.push(row)
    if (action === 'restore') {
      if (!a) continue
      if (path.dirname(name) !== '.') directory(current, path.dirname(name))
      await atomic(current, name, async put => {
        for await (const chunk of fs.createReadStream(a, { flags:fs.constants.O_NOFOLLOW })) await put(chunk)
      }, ctx.signal)
    } else {
      const size = (a ? fs.statSync(a).size : 0) + (b ? fs.statSync(b).size : 0)
      if (size > budget || name.split('/').some(part => part.startsWith('.'))) continue
      budget -= size
      const decode = file => file ? new TextDecoder('utf-8',{fatal:true}).decode(fs.readFileSync(file)) : ''
      try {
        const left = decode(a), right = decode(b)
        if (!left.includes('\0') && !right.includes('\0')) Object.assign(row, {before:left, after:right})
      } catch (e) { if (!(e instanceof TypeError)) throw e }
    }
  }
  if (action === 'restore') {
    for (const {path:name, kind} of changes) if (kind === 'added') fs.unlinkSync(safe(current,name))
    return {ok:true}
  }
  return {changes}
}
