'use strict';
// A Node child is a worker thread of the app (node-worker.mjs), so its
// process.pid is the app's, and a program that signals itself would signal the
// whole app: billion-context's event-loop watchdog SIGKILLs its proxy's own pid
// once the proxy has been silent for five minutes, which a suspended app always
// is, and the app vanished. As on Unix, such a signal reaches only the
// program's own process: a signal it listens for is emitted, one ignored by
// default does nothing, and any other ends the child, which its parent sees
// killed by that signal (node-worker.mjs does the ending).
//
// Every worker requires this (PRELOAD in real-paths.mjs; a worker started from
// a string, as that watchdog is, skips --import but inherits --require). Only a
// child's threads carry DSH_IOS_PROCESS; the engine's own process is the app's.
const { BroadcastChannel } = require('node:worker_threads');
const { constants } = require('node:os');

/** Where a child's threads ask the thread that started it to end it. */
const CHANNEL = 'dsh-ios:process-signal';
const IGNORED_BY_DEFAULT = new Set(['SIGCHLD', 'SIGCONT', 'SIGURG', 'SIGWINCH']);

const name = (signal) => (typeof signal === 'number'
  ? Object.keys(constants.signals).find((key) => constants.signals[key] === signal)
  : signal);

const token = process.env.DSH_IOS_PROCESS;
if (token) {
  const selfPid = process.pid;
  const kill = process.kill.bind(process);
  const nativeKill = process._kill.bind(process);
  function deny() {
    throw Object.assign(Error('Operation not permitted'), { code:'EPERM', syscall:'kill' });
  }
  // Node's public kill also dispatches through the mutable process._kill.
  Object.defineProperty(process, '_kill', {
    configurable: false, writable: false,
    value(pid, signal) {
      if (pid !== selfPid || !(selfPid > 0) || signal !== 0) deny();
      return nativeKill(selfPid, 0);
    },
  });
  process.kill = function (pid, signal) {
    if (pid !== selfPid || !(selfPid > 0)) deny();
    if (signal === 0) return kill(selfPid, 0);
    const sig = name(signal ?? 'SIGTERM');
    if (typeof sig !== 'string' || !Object.hasOwn(constants.signals, sig))
      throw Object.assign(Error('Unknown signal'), { code:'ERR_UNKNOWN_SIGNAL' });
    if (sig !== 'SIGKILL' && sig !== 'SIGSTOP' && process.listenerCount(sig) > 0) {
      process.emit(sig, sig);
    } else if (!IGNORED_BY_DEFAULT.has(sig)) {
      const channel = new BroadcastChannel(CHANNEL);
      channel.postMessage({ process: token, signal: sig });
      channel.close();
    }
    return true;
  };
}

module.exports = { CHANNEL };
