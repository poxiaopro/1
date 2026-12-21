// The working directory of an emulated Node child (see worker-main.mjs).
// Workers share the process's real working directory and cannot chdir, so
// each worker keeps its own: process.cwd()/chdir() report and change it, which
// is what path.resolve() and most tools consult. fs, though, hands a relative
// path to libuv, which resolves it against the process's real directory — so
// every fs entry point that takes paths gets relative ones prefixed with the
// emulated cwd first. Prefixing (not path.resolve) keeps what the kernel would
// do from a real cwd: `..` is the physical parent and a trailing slash stays.
import { scoped, denied, privateName } from '../api/policy.mjs';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';

const ONE_PATH = [
  'access', 'appendFile', 'chmod', 'chown', 'createReadStream', 'createWriteStream', 'exists',
  'lchmod', 'lchown', 'lstat', 'lutimes', 'mkdir', 'mkdtemp', 'mkdtempDisposable', 'open',
  'openAsBlob', 'opendir', 'readdir', 'readFile', 'readlink', 'realpath', 'rm', 'rmdir', 'stat',
  'statfs', 'truncate', 'unlink', 'unwatchFile', 'utimes', fs.watchFile.name.replace(/File$/, ''), 'watchFile', 'writeFile',
];
/** Which arguments are paths, by name; the Sync and promises variants follow suit. */
const PATH_ARGS = {
  ...Object.fromEntries(ONE_PATH.map((name) => [name, [0]])),
  copyFile: [0, 1], cp: [0, 1], link: [0, 1], rename: [0, 1],
  // A symlink's target is stored as written, relative to the link itself.
  symlink: [1],
};

/** A path as libuv would resolve it from the emulated cwd; URLs, fds and absolute paths pass through. */
let workspace, cliRoot;
function absolute(target, op) {
  if (workspace && (typeof target === 'string' || target instanceof URL || Buffer.isBuffer(target))) {
    const file = path.resolve(target instanceof URL ? fileURLToPath(target) : String(target));
    // Module.runMain resolves the engine preload again for a script entry.
    if (/^(realpath|readFile|stat|lstat|exists|access)/.test(op) &&
        (file === path.join(import.meta.dirname,'real-paths.mjs') ||
         file === path.join(import.meta.dirname,'self-signal.cjs'))) return file;
    if (cliRoot && /^(realpath|readFile|stat|lstat|exists|access)$/.test(op) &&
        (file === cliRoot || file.startsWith(cliRoot + '/'))) return scoped([cliRoot],file);
    return scoped(workspace, file);
  }
  if (typeof target === 'string') {
    if (target === '' || path.isAbsolute(target)) return target;
    return `${process.cwd().replace(/\/$/, '')}/${target}`;
  }
  if (Buffer.isBuffer(target) && target.length > 0 && target[0] !== 0x2f) {
    return Buffer.concat([Buffer.from(`${process.cwd().replace(/\/$/, '')}/`), target]);
  }
  return target;
}

/** `fn` with the arguments at `positions` made absolute; its own properties (realpath.native, promisify.custom) carried over. */
function withAbsolutePaths(fn, positions, op) {
  const wrapped = function (...args) {
    if (workspace && /^(?:symlink|link|opendir|cp)(?:Sync)?$/.test(op)) denied();
    if (workspace && /^readdir/.test(op) && args[1]?.recursive) denied();
    for (const i of positions) if (i < args.length) args[i] = absolute(args[i], op);
    if (workspace && /^readdir/.test(op)) {
      const filter = list => list.filter(e => {
        const name = String(e.name ?? e);
        try { return !privateName(name) && scoped(workspace, path.join(args[0], name)); }
        catch { return false; }
      });
      if (typeof args.at(-1) === 'function') {
        const cb = args.at(-1);
        args[args.length - 1] = (err, list) => cb(err, list && filter(list));
      }
      const result = fn.apply(this, args);
      return result?.then ? result.then(filter) : result && filter(result);
    }
    return fn.apply(this, args);
  };
  Object.defineProperties(wrapped, Object.getOwnPropertyDescriptors(fn));
  if (typeof fn.native === 'function') wrapped.native = withAbsolutePaths(fn.native, positions, op);
  return wrapped;
}

/** glob's patterns are relative to `options.cwd`, which defaults to the real directory: default it to ours. */
function withCwdOption(fn) {
  const wrapped = function (pattern, options, ...rest) {
    if (typeof options === 'function') { rest.unshift(options); options = undefined; }
    if (workspace) denied();
    const cwd = options?.cwd instanceof URL ? options.cwd : absolute(options?.cwd ?? process.cwd());
    return fn.call(this, pattern, { ...options, cwd }, ...rest);
  };
  Object.defineProperties(wrapped, Object.getOwnPropertyDescriptors(fn));
  return wrapped;
}

let installed = false;
/** Give this worker its own working directory, starting at `initial`. */
export function emulateCwd(initial, writable, cli) {
  if (installed) return;
  workspace = writable?.slice();
  cliRoot = cli;
  installed = true;
  let cwd = initial;
  Object.defineProperty(process, 'cwd', { value: () => cwd, configurable: true, writable: true });
  process.chdir = (directory) => { cwd = scoped(workspace, path.resolve(cwd, String(directory))); };
  // What a shell sets for the commands it starts; some tools read it instead of cwd().
  process.env.PWD = cwd;

  for (const [name, positions] of Object.entries(PATH_ARGS)) {
    for (const [api, key] of [[fs, name], [fs, `${name}Sync`], [fs.promises, name]]) {
      if (typeof api[key] === 'function') api[key] = withAbsolutePaths(api[key], positions, name);
    }
  }
  for (const [api, key] of [[fs, 'glob'], [fs, 'globSync'], [fs.promises, 'glob']]) {
    if (typeof api[key] === 'function') api[key] = withCwdOption(api[key]);
  }
  // ESM named imports (`import { readFileSync } from 'node:fs'`) see the wrappers.
  syncBuiltinESMExports();
}
