// A shell worker: one thread running just-bash for the engine (shell-pool.mjs),
// so a script that computes for seconds — sed over a large file, a long bash
// loop — holds this thread and not the engine's, and one conversation's
// command does not wait behind another's. The pool gives a worker one script
// at a time.
//
// Messages from the engine: { run: { id, script, options, writable } },
// { abort: id }, { hostResult: { call, result } }, { hostError: { call, message } }.
// To the engine: { ready: { heapMB } } once loaded, { host: { call, name, args,
// cwd, stdin, env, exportedEnv } }, { hostAbort: call }, { done: { id, result, heapMB } },
// { failed: { id, message, heapMB } }.
import { parentPort, workerData } from 'node:worker_threads';
import { defineCommand } from 'just-bash';
import { LOCAL_COMMANDS, createShell, writableKey } from './shell-core.mjs';
import { installSegmenter } from './intl-segmenter.mjs';
import { installTextDecoder } from './text-decoder.mjs';

function post(message) {
  try { parentPort.postMessage(message); }
  catch (error) { if (error.code !== 'ERR_CLOSED_MESSAGE_PORT') throw error; }
}

// What the engine's thread has (boot.mjs), for the commands that run here.
installSegmenter();
installTextDecoder();

/** This worker's heap, garbage included: the pool retires a worker that a script left large. */
const heapMB = () => {
  const { heapUsed, external } = process.memoryUsage();
  return (heapUsed + external) / 1048576;
};

let nextCall = 0;
const calls = new Map();
const runs = new Map();

/** A command run on the engine's thread: forwards the call, returns its result. */
function engineCommand(name) {
  return defineCommand(name, (args, ctx) => new Promise((resolve, reject) => {
    const call = nextCall++;
    const onAbort = () => post({ hostAbort: call });
    calls.set(call, {
      resolve: (result) => { ctx.signal?.removeEventListener('abort', onAbort); resolve(result); },
      reject: (error) => { ctx.signal?.removeEventListener('abort', onAbort); reject(error); },
    });
    ctx.signal?.addEventListener('abort', onAbort, { once: true });
    post({
      host: { call, name, args, cwd: ctx.cwd, stdin: ctx.stdin, env: Object.fromEntries(ctx.env), exportedEnv: ctx.exportedEnv },
    });
  }));
}

const engineCommands = (workerData?.hostNames ?? []).map(engineCommand);
const shells = new Map();

/** One interpreter per confinement, kept for the scripts that follow (as on the engine's thread before). */
function interpreter(writable) {
  const key = writableKey(writable);
  let bash = shells.get(key);
  if (!bash) {
    bash = createShell(writable, [...LOCAL_COMMANDS, ...engineCommands]);
    shells.set(key, bash);
  }
  return bash;
}

// just-bash accumulates a script's result. Only split independent, literal
// read-only statements. Preserve one execution scope for substitutions, pipes,
// assignments, compound commands and any other stateful shell syntax.
async function execute(bash, script, options, stream, id) {
  const parts = stream ? script.trim().split(/[;\n]/).map(s => s.trim()) : [];
  const simple = /^(?:echo|printf|pwd|sleep|ls|cat)(?:[ \t]+(?:[a-zA-Z0-9_./%:+-]+|'[^']*'|"[^"$\x60\\]*"))*(?:[ \t]+(?:1?>&2|2>&1))?$/;
  if (parts.length < 2 || parts.length > 32 || !parts.every(line => simple.test(line))) {
    return bash.exec(script,options);
  }
  let result, bytes = 0;
  for (const line of parts) {
    if (options.signal.aborted) return {stdout:'',stderr:'',exitCode:124};
    result = await bash.exec(line,options);
    const {stdout,stderr} = result;
    bytes += Buffer.byteLength(stdout) + Buffer.byteLength(stderr);
    if (bytes > 4 << 20) return {stdout:'',stderr:'output limit reached\n',exitCode:1};
    if (stdout || stderr) post({output:{id,stdout,stderr}});
  }
  return {...result,stdout:'',stderr:''};
}

async function run({ id, script, options, writable, stream }) {
  const abort = new AbortController();
  runs.set(id, abort);
  try {
    const result = await execute(interpreter(writable), script, { ...options, signal: abort.signal }, stream, id);
    const { stdout, stderr, exitCode, env } = result;
    post({ done: { id, result: { stdout, stderr, exitCode, env }, heapMB: heapMB() } });
  } catch (error) {
    post({ failed: { id, message: error?.message ?? String(error), heapMB: heapMB() } });
  } finally {
    runs.delete(id);
  }
}

parentPort.on('message', (message) => {
  if (message?.evict) shells.delete(message.evict);
  else if (message?.run) void run(message.run);
  else if (message?.abort !== undefined) runs.get(message.abort)?.abort();
  else if (message?.hostResult) {
    calls.get(message.hostResult.call)?.resolve(message.hostResult.result);
    calls.delete(message.hostResult.call);
  } else if (message?.hostError) {
    calls.get(message.hostError.call)?.reject(new Error(message.hostError.message));
    calls.delete(message.hostError.call);
  }
});

// Loaded: how long a cold start takes, and what one interpreter costs (shell-pool.mjs logs it).
post({ ready: { heapMB: heapMB() } });
