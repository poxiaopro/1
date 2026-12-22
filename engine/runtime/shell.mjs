// PocketLab shell host commands, adapted from Fish Pocket.
import { scoped } from '../api/policy.mjs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { decodeBytesToUtf8, defineCommand } from 'just-bash';
import { BUILTINS, LOCAL_COMMANDS, createShell, normalizeWritable, writableKey } from './shell-core.mjs';
import { NODE_CLIS, readToEnd, parseNodeArgv, startNodeWorker } from './node-worker.mjs';
import { gitAvailable, gitCommand } from './git/index.mjs';
export const SHELLS = new Set(['bash', 'sh', 'dash', 'zsh']);
export const BIN = '/bin';

/** A JavaScript CLI as a shell command; `script` fixed for pnpm-like CLIs, parsed for node. */
function nodeLikeCommand(name, script, writable) {
  return defineCommand(name, (args, ctx) => runNode(script ? { script: script(), args } : undefined, args, ctx, writable));
}

/** Run a script (`parsed`), or a `node` argv, in a Node child of the shell's command. */
async function runNode(parsed, args, ctx, writable) {
  // just-bash can hand commands a root-relative cwd ("private/tmp/x").
  const cwd = scoped(writable, path.resolve('/', ctx.cwd));
  const input = decodeBytesToUtf8(ctx.stdin ?? '');
  parsed ??= parseNodeArgv(args, cwd);
  if (parsed.version) return { stdout: `${process.version}\n`, stderr: '', exitCode: 0 };
  // `node` with neither a script nor -e runs its stdin.
  if (parsed.script === undefined && parsed.code === undefined) parsed.code = input;
  const child = startNodeWorker({ ...parsed, onListener: ctx.onListener, cwd, writable, env: ctx.exportedEnv ?? Object.fromEntries(ctx.env), stdin: true });
  child.stdin.end(parsed.code === input ? '' : input);
  const stop = () => child.worker.terminate();
  const limit = 2 << 20;
  let truncated = false;
  function collect(stream) {
    let buffer;
    const decoder = ctx.onOutput && new StringDecoder('utf8');
    const type = stream === child.stdout ? 'stdout' : 'stderr';
    let size = 0;
    stream.on('data', chunk => {
      if (truncated) return;
      const take = Math.min(chunk.length, limit - size);
      if (decoder) {
        const text = decoder.write(chunk.subarray(0,take));
        if (text) ctx.onOutput(type, text);
        size += take;
        if (take < chunk.length) { truncated = true; void stop(); }
        return;
      }
      if (!buffer || buffer.length < size + take) {
        const next = Buffer.allocUnsafe(Math.min(limit, Math.max(size + take, buffer ? 2 * buffer.length : 4096)));
        buffer?.copy(next, 0, 0, size);
        buffer = next;
      }
      chunk.copy(buffer, size, 0, take);
      size += take;
      if (take < chunk.length) { truncated = true; void stop(); }
    });
    return () => decoder ? decoder.end() : buffer?.toString('utf8', 0, size) ?? '';
  }
  const stdout = collect(child.stdout), stderr = collect(child.stderr);
  ctx.signal?.addEventListener('abort', stop, { once: true });
  if (ctx.signal?.aborted) void stop();
  const [exitCode] = await Promise.all([child.exited, readToEnd(child.stdout), readToEnd(child.stderr)]);
  ctx.signal?.removeEventListener('abort', stop);
  return { stdout: stdout(), stderr: stderr() + (truncated ? '\n[output truncated]\n' : ''), exitCode: truncated ? 1 : exitCode };
}

function engineCommands(writable) {
  return [
    nodeLikeCommand('node', undefined, writable),
    ...Object.entries(NODE_CLIS).map(([name, script]) => nodeLikeCommand(name, script, writable)),
    // git writes through libgit2, not the interpreter's filesystem, so it gets the confinement itself.
    ...(gitAvailable() ? [gitCommand(defineCommand, decodeBytesToUtf8, writable)] : []),
  ];
}

const hosted = new Map();
export function evictShell(key) { hosted.delete(key); shells.delete(key); }

/** engineCommands() for one confinement, by name; built once per confinement. */
export function hostCommands(writable) {
  writable = normalizeWritable(writable);
  const key = writableKey(writable);
  let commands = hosted.get(key);
  if (!commands) {
    commands = new Map(engineCommands(writable).map((command) => [command.name, command]));
    hosted.set(key, commands);
  }
  return commands;
}

export const COMMANDS = new Set([
  ...BUILTINS, ...LOCAL_COMMANDS.map((c) => c.name), ...hostCommands().keys(),
]);

const shells = new Map();

/**
 * One interpreter per confinement, on the calling thread, with every command
 * of this world. The engine's own callers run scripts in shell workers instead
 * (shell-pool.mjs); a Node child's child_process and the spawnSync helper,
 * already threads of their own, use this.
 */
export function shell(writable) {
  writable = normalizeWritable(writable);
  const key = writableKey(writable);
  let bash = shells.get(key);
  if (!bash) {
    bash = createShell(writable, [...LOCAL_COMMANDS, ...hostCommands(writable).values()]);
    shells.set(key, bash);
  }
  return bash;
}

/**
 * Turn an argv into one shell invocation: `bash -c script`, `bash file`,
 * `bash` reading stdin, or a single command with its arguments.
 */
export function planArgv(argv, readFile) {
  const [file, ...args] = argv;
  const name = path.basename(file);
  if (SHELLS.has(name)) {
    // Like bash, options come first and may follow -c (`bash -c -l cmd`, as
    // Claude Code runs commands); the first operand is the command string
    // under -c, else a script file.
    let command = false;
    let i = 0;
    for (; i < args.length && /^[-+]./.test(args[i]); i++) {
      if (args[i] === '--') { i++; break; }
      if (/^-[a-z]*c[a-z]*$/i.test(args[i])) command = true;
      else if (args[i] === '-o' || args[i] === '+o' || args[i] === '-O' || args[i] === '+O') i++;
    }
    if (command) return { script: args[i] ?? '' };
    if (args[i] !== undefined) return { script: readFile(args[i]) };
    return { scriptFromStdin: true };
  }
  return { script: name, args };
}

/**
 * Environment values the interpreter accepts (strings only), with /bin first
 * on PATH: the interpreter's own commands (node, pnpm, rg…) live there, and a
 * caller's PATH may name host directories holding same-named scripts it would
 * otherwise try to interpret.
 */
export function stringEnv(env) {
  const result = Object.fromEntries(Object.entries(env ?? {}).filter(([, value]) => typeof value === 'string'));
  // The working directory is the caller's `cwd`; a shell sets these from it.
  delete result.ZCODE_CREDENTIAL_SECRET_FILE;
  delete result.POCKETLAB_ENGINE_TOKEN;
  delete result.PWD;
  delete result.OLDPWD;
  result.PATH = [BIN, ...(result.PATH ?? '').split(':').filter((entry) => entry && entry !== BIN)].join(':');
  return result;
}
