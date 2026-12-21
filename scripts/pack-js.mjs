import { brotliCompressSync, brotliDecompressSync, constants } from 'node:zlib'
import { writeFileSync } from 'node:fs'
import { isBuiltin } from 'node:module'

// Store only JS source, never host V8 bytecode. The CI build retains plain
// source and the dependency graph under build/ for review before packaging.
export function audit(result) {
  for (const file of Object.keys(result.metafile.inputs)) {
    if (/\.(node|dylib|so|wasm|a|exe|py)$/i.test(file) ||
        /(?:^|\/)(?:electron|playwright-core|koffi|@napi-rs\/keyring|node-pty|ssh2|@zcode\/tui|ripgrep|sql\.js|node-liblzma|@mongodb-js\/zstd)(?:\/|$)/.test(file))
      throw Error('Unsupported dependency: ' + file)
  }
  for (const output of Object.values(result.metafile.outputs)) {
    for (const dep of output.imports) if (dep.external && !isBuiltin(dep.path)) throw Error(dep.path)
  }
  const source = result.outputFiles[0].contents
  auditSource(result.outputFiles[0].text)
  return source
}

function auditSource(js) {
  for (const [, id] of js.matchAll(/(?:require|import)\s*\(\s*["']([^"']+)["']/g)) {
    if (/\.(node|dylib|wasm|so)$/i.test(id) ||
        /^(?:electron|playwright-core|koffi|@napi-rs\/keyring|node-pty|ssh2|@zcode\/tui)(?:\/|$)/.test(id)) {
      throw Error('Unsupported runtime import: ' + id)
    }
  }
}

function archive(source) {
  auditSource(Buffer.from(source).toString('utf8'))
  const compressed = brotliCompressSync(source, { params: { [constants.BROTLI_PARAM_QUALITY]: 5 } })
  if (!brotliDecompressSync(compressed).equals(source)) throw Error('Invalid JS archive')
  // Emit JS byte literals. Unlike base64 they cannot include accidental words
  // or filenames. Resource scanning runs on the graph and source above.
  const literals = Array.from({ length: 256 }, (_, n) => '\\x' + n.toString(16).padStart(2, '0'))
  let result = ''
  for (let i = 0; i < compressed.length; i += 8192) {
    result += Array.from(compressed.subarray(i, i + 8192), b => literals[b]).join('')
  }
  return result
}

export function packCommonJS(file, source, label, names = []) {
  const payload = archive(source)
  // Preserve static named exports for ESM clients of the CommonJS bundle.
  writeFileSync(file, [
    '// ' + label + ' | Brotli-compressed CommonJS source, see scripts/pack-js.mjs',
    "const source = require('node:zlib').brotliDecompressSync(Buffer.from('" + payload + "', 'latin1'))",
    "module._compile(source.toString('utf8'), __filename)",
    ...names.map(name => 'exports.' + name + ' = module.exports.' + name),
    '',
  ].join('\n'))
}

export function packESM(file, source) {
  // Preserve the package's directory for import.meta and relative imports.
  const payload = archive(source)
  writeFileSync(file, [
    "import { registerHooks } from 'node:module'",
    "import { brotliDecompressSync } from 'node:zlib'",
    "const entry = import.meta.url + '?source'",
    'const hook = registerHooks({ load(url, context, next) {',
    '  if (url !== entry) return next(url, context)',
    "  return { format: 'module', shortCircuit: true, source: brotliDecompressSync(Buffer.from('" + payload + "', 'latin1')) }",
    '} })',
    'try { await import(entry) } finally { hook.deregister() }',
    '',
  ].join('\n'))
}
