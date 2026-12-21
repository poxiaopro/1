export const STOP_MESSAGE = 'stop';

/// In the worker: a stop request from main.mjs, raised as the SIGTERM DSH listens for (a
/// worker gets no signals of its own).
export function answerStop(port, target = process) {
  port?.on('message', (message) => {
    if (message?.type === STOP_MESSAGE) target.emit('SIGTERM');
  });
}

/// Ask `worker` to stop and wait until it has exited, for at most `grace` ms. Resolves to
/// `stopped` (with how long it took) or `late`, when it has not exited by then and is still to
/// be cut off. A worker that has already exited is `stopped` at once.
export async function stopWorker(worker, { grace }) {
  const asked = Date.now();
  // threadId turns -1 just before the worker's 'exit' is emitted: until then it is still to come.
  if (worker.threadId === -1) return { outcome: 'stopped', ms: 0 };
  const exited = new Promise((resolve) => worker.once('exit', () => resolve('stopped')));
  try {
    worker.postMessage({ type: STOP_MESSAGE });
  } catch {}
  let timer;
  const late = new Promise((resolve) => { timer = setTimeout(() => resolve('late'), grace); });
  const outcome = await Promise.race([exited, late]);
  clearTimeout(timer);
  return { outcome, ms: Date.now() - asked };
}
