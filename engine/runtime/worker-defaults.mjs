// On iOS, Node's per-worker fd bookkeeping prints "opened in unmanaged mode
// twice" / "closed but not opened" warnings for every worker, flooding the
// engine's stderr and any captured child output. Workers created by the engine
// and by plugins get the bookkeeping off by default; an explicit option wins.
import { EventEmitter } from 'node:events';
import workerThreads from 'node:worker_threads';
import { syncBuiltinESMExports } from 'node:module';
import { PRELOAD } from './real-paths.mjs';

let installed = false;
export function installWorkerDefaults() {
  if (installed) return;
  installed = true;
  const Base = workerThreads.Worker;
  const confined = !!workerThreads.workerData?.writable;
  // Child processes and sync helpers use limitedWorker. A raw thread would
  // otherwise skip both the shared budget and the filesystem bootstrap.
  if (confined) {
    delete workerThreads.workerData.slots;
    delete workerThreads.workerData.owner;
  }
  workerThreads.Worker = class Worker {
    #thread;
    constructor(filename, options) {
      if (confined) throw Object.assign(Error('Use the managed Node subprocess API'), { code:'EACCES' });
      // A worker inherits execArgv, preload included; a given one replaces it.
      // startNodeWorker passes PRELOAD itself; it goes first once, and the
      // caller's own options stay as given, repeats included (`-r a -r b`).
      const execArgv = options?.execArgv && { execArgv: [...PRELOAD, ...options.execArgv.filter((arg) => !PRELOAD.includes(arg))] };
      EventEmitter.call(this);
      this.#thread = new Base(filename, { trackUnmanagedFds: false, ...options, ...execArgv });
      for (const event of ['online','message','messageerror','error','exit']) {
        this.#thread.on(event, (...args) => this.emit(event, ...args));
      }
    }
    get threadId() { return this.#thread.threadId; }
    get threadName() { return this.#thread.threadName; }
    get stdin() { return this.#thread.stdin; }
    get stdout() { return this.#thread.stdout; }
    get stderr() { return this.#thread.stderr; }
    get resourceLimits() { return this.#thread.resourceLimits; }
    get performance() { return this.#thread.performance; }
    postMessage(...args) { this.#thread.postMessage(...args); }
    terminate() { return this.#thread.terminate(); }
    ref() { this.#thread.ref(); }
    unref() { this.#thread.unref(); }
    getHeapSnapshot(...args) { return this.#thread.getHeapSnapshot(...args); }
    getHeapStatistics() { return this.#thread.getHeapStatistics(); }
    cpuUsage(...args) { return this.#thread.cpuUsage(...args); }
  };
  for (const name of Object.getOwnPropertyNames(EventEmitter.prototype)) {
    if (name !== 'constructor') Object.defineProperty(workerThreads.Worker.prototype, name,
      Object.getOwnPropertyDescriptor(EventEmitter.prototype, name));
  }
  syncBuiltinESMExports();
}
