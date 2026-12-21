import { createHash } from 'node:crypto'
import { build } from 'esbuild'
import { execFileSync } from 'node:child_process'
import { audit, packCommonJS } from './pack-js.mjs'
import { createRequire } from 'node:module'
import { readFileSync, writeFileSync, existsSync, mkdirSync, copyFileSync, readdirSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { pathToFileURL } from 'node:url'

const revision = '82a618d43999f50b22115cfba5d602ec2c6b9e8b'
const source = resolve(process.env.ZCODE_SOURCE_DIR || join(process.env.HOME,
  '.gemini/antigravity/brain/744a9fcf-55ee-4335-b327-d0083c5bf5a4/scratch/refs/ZCode'))
const cli = join(source, 'apps/zcode-cli/packages')
const directory = resolve(import.meta.dirname, '../engine/zcode')
const read = path => readFileSync(path, 'utf8')
if (execFileSync('git', ['-C', source, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() !== revision ||
    JSON.parse(read(join(source, 'package.json'))).version !== '4.2.0') throw Error('Expected ZCode 4.2.0 @ ' + revision)

// Use the pinned CLI's version-aware resolver. Keep v3 exports separate from v4.
const { createZodDedupePlugin, readZodBuildVersion } = await import(pathToFileURL(join(cli, 'cli/scripts/build.mjs')))
const aliases = new Map()
for (const root of [cli, join(source, 'packages')]) {
  for (const name of readdirSync(root)) {
    const file = join(root, name, 'package.json')
    if (!existsSync(file)) continue
    const pkg = JSON.parse(read(file))
    for (const [key, item] of Object.entries(pkg.exports ?? {})) {
      const target = typeof item === 'string' ? item : item?.import
      if (!target?.startsWith('./dist/')) continue
      const path = join(root, name, target.replace('./dist/', './src/').replace(/\.js$/, '.ts'))
      if (existsSync(path)) aliases.set(pkg.name + key.slice(1), path)
    }
  }
}
const disabled = /^(?:@zcode\/tui|playwright-core|koffi|@napi-rs\/keyring|node-pty|ssh2|electron|ripgrep|bufferutil|utf-8-validate)(?:\/|$)/
const ios = {
  name: 'pocketlab-ios',
  setup(builder) {
    // Concurrent esbuild resolution otherwise chooses a different first Jimp
    // consumer on each build. Keep the v3 package separate from shared v4.
    const jimp = join(source, 'node_modules/@jimp')
    const v3 = readdirSync(jimp).sort().map(name => join(jimp, name, 'node_modules/zod'))
      .find(dir => existsSync(join(dir,'package.json')))
    builder.onResolve({ filter: /^zod$/ }, args => {
      if (!v3 || !args.importer.startsWith(jimp + '/')) return
      const local = join(jimp, args.importer.slice(jimp.length+1).split('/')[0], 'node_modules/zod/package.json')
      if (!existsSync(local)) return
      if (JSON.parse(read(local)).version !== JSON.parse(read(join(v3,'package.json'))).version) throw Error('Jimp Zod version drift')
      return { path: join(v3, args.kind === 'require-call' ? 'index.cjs' : 'index.js') }
    })
    // Dynamic workflow compilation is disabled on mobile. Only AST constants
    // are referenced at module initialization. Keep the compiler out of V8.
    builder.onResolve({ filter: /^typescript$/ }, args => {
      if (args.importer.includes('/dynamic-workflow/')) return { path: 'constants', namespace: 'workflow' }
    })
    builder.onResolve({ filter: /libs\.generated\.js$/ }, () => ({ path: 'libs', namespace: 'workflow' }))
    builder.onLoad({ filter: /.*/, namespace: 'workflow' }, ({ path }) => {
      if (path === 'libs') return { contents: 'export const TS_LIBS = {}' }
      const ts = createRequire(join(cli, 'dynamic-workflow/package.json'))('typescript')
      const constants = Object.fromEntries(Object.entries(ts).filter(([name, value]) =>
        /(?:Flags|Kind|Hint|Target)$/.test(name) && typeof value === 'object'))
      return { contents: 'export default ' + JSON.stringify(constants) }
    })
    // os.homedir() in a Worker can consult the native process environment.
    // Keep upstream "~" expansion in the host's virtual home as well.
    builder.onResolve({ filter: /^(node:)?os$/ }, args => {
      if (args.namespace !== 'ios-os') return { path: 'os', namespace: 'ios-os' }
    })
    builder.onLoad({ filter: /.*/, namespace: 'ios-os' }, () => ({
      contents: "import os from 'node:os'; export * from 'node:os'; export const homedir = () => iosHome || process.env.HOME || os.homedir(); export default { ...os, homedir }"
    }))
    builder.onResolve({ filter: disabled }, () => ({ path: 'disabled', namespace: 'ios' }))
    builder.onLoad({ filter: /.*/, namespace: 'ios' }, () => ({
      contents: 'throw new Error("Unavailable on iOS"); module.exports = {}'
    }))
    builder.onResolve({ filter: /^@zcode\// }, ({ path }) => {
      if (aliases.has(path)) return { path: aliases.get(path) }
    })
    builder.onResolve({ filter: /^pocketlab-policy$/ }, () => ({ path: resolve(directory, '../api/policy.mjs') }))
    builder.onLoad({ filter: /adapters\/src\/fs\/index\.ts$/ }, ({ path }) => {
      let code = read(path)
      for (const [before, after] of [
        ['const mapped = entries', '$&.filter(entry => visible(join(path, entry.name)))'],
        ['const childPath = join(current, entry.name);', '$& if (!visible(childPath)) continue;'],
        ['const content = await readFile(candidate.path, "utf8");', `if (!visible(candidate.path)) continue;
          const fd = await open(candidate.path, constants.O_RDONLY | constants.O_NOFOLLOW);
          let content;
          try {
            const st = await fd.stat();
            if (!st.isFile() || st.nlink !== 1) continue;
            content = await fd.readFile("utf8");
          } finally { await fd.close(); }`],
        ['if (this.adapterOptions.textSearchEngine === "javascript")', 'if (true)'],
      ]) {
        if (!code.includes(before)) throw Error('Unexpected filesystem source: ' + before)
        code = code.replace(before, after)
      }
      return { contents: 'import { visible } from "pocketlab-policy";\n' + code, loader:'ts' }
    })
    // These patches exist only in memory. Fail if the pinned seams drift.
    function patch(filter, before, after) {
      builder.onLoad({ filter }, ({ path }) => {
        const code = read(path)
        if (!code.includes(before)) throw Error('Unexpected source in ' + path)
        return { contents: code.replace(before, after), loader: 'ts' }
      })
    }
    builder.onLoad({ filter: /adapters\/src\/mcp\/process-tree\.ts$/ }, () => ({
      contents: 'export async function terminateMcpStdioProcessTree() {}', loader:'ts'
    }))
    patch(/adapters\/src\/mcp\/index\.ts$/, 'await terminateMcpStdioProcessTree(pid);', 'return;')
    patch(/adapters\/src\/context\/index\.ts$/, 'const shellPath = this.env.SHELL',
      `if (this.env.ZCODE_RUNTIME_PLATFORM === "ios" || process.env.ZCODE_RUNTIME_PLATFORM === "ios")
        return { cwd:workingDirectory, platform:"ios", shell:effectiveShellDisplayName ?? "bash", osVersion:"ios arm64", nodeVersion:process.version };
      $&`)
    patch(/bootstrap\/src\/runtime-platform-headers\.ts$/, 'createRuntimePlatformHeaders(): Record<string, string> {',
      `createRuntimePlatformHeaders(env = process.env): Record<string, string> {
        if (env.ZCODE_RUNTIME_PLATFORM === "ios" || process.env.ZCODE_RUNTIME_PLATFORM === "ios")
          return { "X-Platform":"ios-arm64", "X-Os-Category":"ios" };`)
    patch(/bootstrap\/src\/model-config\.ts$/, '...createRuntimePlatformHeaders()', '...createRuntimePlatformHeaders(env)')
    patch(/shared\/src\/sqlite-migrations\/backup-volumes\.ts$/, 'let roots: string[] = [];',
      'if (process.env.ZCODE_RUNTIME_PLATFORM === "ios") return []; $&')
    builder.onLoad({ filter: /adapters\/src\/exec\/process-tree\.ts$/ }, () => ({
      contents: 'export const BASH_SIGTERM_TO_SIGKILL_MS=500; export async function signalPosixProcessTree() {} export function terminateGenericPosixProcessGroup(child){child.kill("SIGTERM")}', loader:'ts'
    }))
    patch(/adapters\/src\/exec\/node-execution-adapter-process\.ts$/, 'process.kill(-rootPid, "SIGKILL");', 'child.kill("SIGKILL");')
    patch(/dynamic-workflow\/src\/compiler\/compile\.ts$/, '): WorkflowProgram {',
      '): WorkflowProgram { throw new Error("Dynamic workflow compilation is unavailable on iOS");')
    patch(/core\/src\/embedded-search\/capability\.ts$/, 'ENABLE_EMBEDDED_SEARCH_BRANCH = true', 'ENABLE_EMBEDDED_SEARCH_BRANCH = false')
    patch(/adapters\/src\/context\/git-snapshot\.ts$/, 'function resolveGitExecutable(): Promise<string | undefined> {',
      '$& return Promise.resolve("git");')
    patch(/adapters\/src\/mcp\/stdio-transport\.ts$/, 'await terminateMcpStdioProcessTree(pid);', 'this.childProcess?.kill("SIGKILL");')
  }
}
const entry = `
export function setIosHome(home) { iosHome = home }
export { createSystemCredentialCipher } from '@zcode/shared/credential-security'
export { createModel } from '@zcode/adapters/model'
export { createRuntimeAiSdkModelExecutionConfig } from '@zcode/bootstrap'
export { mapSessionEventForProtocol } from './src/zcode-protocol/session-mapper'
export { createZCodeApp, createModelAdapter, listZCodeSessions, listZCodeSkills, mapSessionEvent } from '@zcode/bootstrap'
export { SqliteSessionStore } from '@zcode/adapters/storage'
export { createNodeFileSystemAdapter } from '@zcode/adapters/fs'
export { createNodeSkillAdapter } from '@zcode/adapters/skills'
export { createMcpAdapter, createMcpAdapterConnectionPool } from '@zcode/adapters/mcp'
export { AgentRuntime, PermissionService, createManualPermissionBroker, createDenyPermissionBroker,
  registerMcpTools, createExploreSubagentPort } from '@zcode/core'
export { createNodeContextSourceAdapter } from '../adapters/src/context/index'
export { createRuntimePlatformHeaders } from './src/runtime-platform-headers'
export { createFileSystemError, SessionEventType } from '@zcode/contracts'
export * as provider from '@zcode/provider'
`
const result = await build({
  absWorkingDir: source, stdin: { contents: entry, resolveDir: join(cli, 'bootstrap'), loader: 'ts' },
  bundle: true, platform: 'node', format: 'cjs', target: 'node22', metafile: true,
  tsconfigRaw: { compilerOptions: { alwaysStrict: true } },
  minify: true, keepNames: true, write: false, legalComments: 'none',
  define: { __CLI_VERSION__: '"4.2.0"' },
  plugins: [ios, createZodDedupePlugin({ expectedV4Version: await readZodBuildVersion() })],
  banner: { js: '// ZCode 4.2.0 @ ' + revision + ' | PocketLab iOS build (Apache-2.0)\nlet iosHome;' }
})
const bytes = audit(result)
if (/process\.kill\(-|["']-axo["']|["']pgrep["'],\s*\[/.test(result.outputFiles[0].text)) throw Error('Unsafe process tree termination')
const review = resolve(import.meta.dirname, '../build/zcode')
mkdirSync(directory, { recursive: true })
mkdirSync(review, { recursive: true })
writeFileSync(join(review, 'zcode-core.cjs'), bytes)
writeFileSync(join(review, 'graph.json'), JSON.stringify(result.metafile))
for (const name of ['LICENSE','NOTICE.md','THIRD-PARTY-NOTICES.md']) copyFileSync(join(source, name), join(review, name))
const label = 'ZCode 4.2.0 @ ' + revision + ' (Apache-2.0) • PocketLab iOS'
const names = [...entry.matchAll(/export \{ ([^}]+) \}/g)].flatMap(m => m[1].split(',').map(x => x.trim()))
packCommonJS(join(directory, 'zcode-core.cjs'), bytes, label, [...names,'setIosHome','provider'])
const digestFiles = ['engine/zcode/zcode-core.cjs','engine/api/policy.mjs','scripts/build-zcode-core.mjs','scripts/pack-js.mjs']
writeFileSync(join(review,'sha256'), digestFiles.map(file =>
  createHash('sha256').update(readFileSync(resolve(import.meta.dirname,'..',file))).digest('hex') + '  ' + file + '\n').join(''))
console.log('ZCode', revision, bytes.length, 'uncompressed JS bytes')
