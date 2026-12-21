import { Worker, workerData } from 'node:worker_threads'
import { scoped } from '../api/policy.mjs'
import path from 'node:path'

// One shared table for the engine and all descendants. Mark slots with
// their top-level owner so a forced termination also recovers orphan slots.
const BaseWorker = Worker
const parentOwner = workerData?.owner
const slots = workerData?.slots ?? new Int32Array(new SharedArrayBuffer(5 * 4))
const inherited = workerData?.writable?.slice()
export function workspaceFor(cwd) {
  if (inherited) {
    scoped(inherited, cwd)
    return inherited
  }
  if (!workerData?.workspaceRoot) return [cwd]
  const base = workerData.workspaceRoot
  const first = path.relative(base, scoped([base], cwd)).split('/')[0]
  if (!first) throw Object.assign(Error('Workspace required'), { code:'EACCES' })
  return [path.join(base, first)]
}

export function limitedWorker(entry, options) {
  const owner = parentOwner ?? (Atomics.add(slots, 4, 1) + 1)
  let slot = 0
  while (slot < 4 && Atomics.compareExchange(slots, slot, 0, owner)) slot++
  if (slot === 4) throw Object.assign(Error('Node worker limit reached'), { code:'EAGAIN', status:429 })
  const release = () => {
    Atomics.compareExchange(slots, slot, owner, 0)
    if (!parentOwner) for (let i=0; i<4; i++) Atomics.compareExchange(slots, i, owner, 0)
  }
  try {
    const child = new BaseWorker(entry, { trackUnmanagedFds:false, ...options, workerData:{ ...options.workerData, slots, owner } })
    child.once('exit', release)
    return child
  } catch (e) { release(); throw e }
}
