import fs from 'node:fs'
import path from 'node:path'

// Preserve the original functions when Node installs its per-worker fs wrappers.
const { lstatSync, realpathSync } = fs
export const sensitive = name => /^\.(?:env(?:\.|-|$)|envrc$|netrc$)/i.test(name)
export const privateName = name => sensitive(name) || /^\.(ios|pocketlab|zcode)$/i.test(name)
export const regular = st => st.isDirectory() || (st.isFile() && st.nlink === 1)

export function visible(file) {
  try {
    return !file.split('/').some(sensitive) && regular(lstatSync(file)) && realpathSync(file) === file
  } catch { return false }
}

export function scoped(roots, target) {
  target = path.resolve(target)
  if (!roots) return target
  for (const root of roots) {
    if (target !== root && !target.startsWith(root + '/')) continue
    let cur = root
    if (realpathSync(root) !== root) break
    for (const part of path.relative(root, target).split('/')) {
      if (privateName(part) || part.includes('\\')) return denied()
      cur = path.join(cur, part)
      const st = lstatSync(cur, { throwIfNoEntry:false })
      if (st && !regular(st)) return denied()
    }
    return target
  }
  return denied()
}

export function denied() {
  throw Object.assign(new Error('EACCES: outside workspace or protected path'), { code:'EACCES', status:403 })
}
