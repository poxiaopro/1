import { Worker, workerData, MessageChannel } from 'node:worker_threads'
import { scoped } from '../api/policy.mjs'
import path from 'node:path'

// Each worker owns exactly one generation of one slot. Never clear siblings.
const BaseWorker = Worker
const slots = workerData?.slots ?? new Int32Array(new SharedArrayBuffer(5 * 4))
// Each managed thread keeps a private channel to the engine. Nested workers
// transfer their monitor directly to it, so parent termination cannot lose
// the only observer. A live child retains its own slot until its channel closes.
const monitor = workerData?.budgetMonitor
if (monitor) {
  delete workerData.budgetMonitor
  monitor.unref()
}
function observeLifetime({ port, slot, owner }) {
  port.on('message', observeLifetime)
  if (slot !== undefined) port.once('close', () => Atomics.compareExchange(slots, slot, owner, 0))
  port.unref()
}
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
  return reserveWorker(entry, options).worker
}

// Only the blocking caller needs to reclaim a completed helper before its
// event loop can deliver 'exit'. The generation check makes late exits safe.
export function limitedSyncHelper(options) {
  return reserveWorker(new URL('./sync-helper.mjs', import.meta.url), options)
}

function reserveWorker(entry, options) {
  let owner
  do { owner = (Atomics.add(slots, 4, 1) + 1) | 0 } while (!owner)
  let slot = 0
  while (slot < 4 && Atomics.compareExchange(slots, slot, 0, owner)) slot++
  if (slot === 4) throw Object.assign(Error('Node worker limit reached'), { code:'EAGAIN', status:429 })
  const release = () => {
    Atomics.compareExchange(slots, slot, owner, 0)
  }
  let channel
  try {
    channel = new MessageChannel()
    const { port1, port2 } = channel
    if (monitor) monitor.postMessage({ port:port1, slot, owner }, [port1])
    else observeLifetime({ port:port1 })
    const child = new BaseWorker(entry, {
      trackUnmanagedFds:false, ...options,
      transferList:[...(options.transferList ?? []), port2],
      workerData:{ ...options.workerData, slots, owner, budgetMonitor:port2 },
    })
    child.once('exit', release)
    return { worker:child, release }
  } catch (e) {
    channel?.port1.close()
    channel?.port2.close()
    release()
    throw e
  }
}
