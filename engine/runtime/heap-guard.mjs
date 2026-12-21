export const HEAP_LIMIT = 224 * 1024 * 1024
export const SAMPLE_MS = 250
export const GRACE_MS = 1000

export function retryDelay(failures) {
  return Math.min(30_000, 1000 * 2 ** (failures - 1))
}

export function shouldSample({ active, idle }, previousActive) {
  return idle >= 0 && active > previousActive
}

export function overLimit({ used_heap_size, external_memory = 0 }) {
  return used_heap_size + external_memory >= HEAP_LIMIT
}

// Observe from outside the isolate. At most one interrupt can be in flight.
export function observeHeap(worker, onLimit, { rssLimit = 768 * 1024 * 1024, rss = process.memoryUsage.rss } = {}) {
  let previous = 0
  let pending = false
  let stopped = false
  const timer = setInterval(async () => {
    if (rss() >= rssLimit) return onLimit()
    if (pending) return
    const usage = worker.performance.eventLoopUtilization()
    if (!shouldSample(usage, previous)) return
    previous = usage.active
    pending = true
    let stats
    try {
      stats = await worker.getHeapStatistics()
    } catch (error) {
      // Exit can race an outstanding sample.
      if (!stopped && error.code !== 'ERR_WORKER_NOT_RUNNING') console.error('Heap sample failed', error.code)
    } finally {
      pending = false
    }
    if (!stopped && stats && overLimit(stats)) onLimit()
  }, SAMPLE_MS)
  return () => { stopped = true; clearInterval(timer) }
}
