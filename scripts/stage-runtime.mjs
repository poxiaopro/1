import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { build } from 'esbuild'
import { zipSync } from 'fflate'
import { audit, packCommonJS, packESM } from './pack-js.mjs'

const require = createRequire(import.meta.url)
const root = path.resolve(import.meta.dirname, '..')
const dest = path.resolve(process.argv[2])
const out = path.join(dest, 'node_modules')
const review = path.join(root, 'build/zcode')
const notices = path.join(dest, 'notices')
fs.mkdirSync(notices, { recursive: true })
const files = ['LICENSE','NOTICE.md','THIRD-PARTY-NOTICES.md']
fs.writeFileSync(path.join(notices,'zcode.zip'), zipSync(Object.fromEntries(files.map(name =>
  [name, fs.readFileSync(path.join(review, name))])), { mtime: new Date(2000,0,1) }))

function packageDir(name, meta) {
  const dir = path.join(out, name)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir,'package.json'), JSON.stringify({ name, private: true, ...meta }))
  return dir
}
for (const name of ['just-bash','fflate']) {
  fs.copyFileSync(path.join(root,'node_modules',name,'LICENSE'), path.join(notices,name+'.txt'))
}
const zip = packageDir('fflate', { type: 'module', exports: './index.mjs' })
fs.copyFileSync(path.join(root,'node_modules/fflate/esm/browser.js'), path.join(zip,'index.mjs'))

// Bundle only the Node JS interpreter. Deny all optional command chunks that
// require foreign runtimes. Dynamic imports to optional codecs fail closed.
const names = ['Bash','InMemoryFs','MountableFs','OverlayFs','ReadWriteFs','defineCommand',
  'getCommandNames','createCommandContext','decodeBytesToUtf8']
const result = await build({
  absWorkingDir: root, platform: 'node', target: 'node22', format: 'cjs', bundle: true,
  stdin: { contents: 'export { '+names.join(',')+' } from "just-bash"', resolveDir: root },
  write: false, minify: true, metafile: true, legalComments: 'none',
  banner: { js: "const entryURL=require('node:url').pathToFileURL(__filename).href;" },
  define: { 'import.meta.url': 'entryURL' },
  plugins: [{ name:'mobile-shell', setup(b) {
    const disabled = /^(?:\.\/chunks\/(?:sqlite3|js-exec|py\w+)-|@mongodb-js\/zstd|node-liblzma|run$|sql\.js$)/
    b.onResolve({ filter: disabled }, () => ({ path:'unavailable',namespace:'mobile' }))
    b.onLoad({ filter: /.*/, namespace:'mobile' }, () => ({ contents:'throw Error("Unavailable on iOS");module.exports={}' }))
  } }],
})
const shell = packageDir('just-bash', { exports:'./index.cjs' })
const js = audit(result)
fs.writeFileSync(path.join(review,'shell.json'),JSON.stringify(result.metafile))
fs.writeFileSync(path.join(review,'shell.cjs'),js)
packCommonJS(path.join(shell,'index.cjs'),js,'just-bash 3.6.5',names)

// pnpm 11 publishes a self-contained ESM CLI. Never copy its dependency tree,
// toolchain or native executables. Pin the version used by the worker tests.
const manifest = process.env.POCKETLAB_PNPM_DIR ? path.join(process.env.POCKETLAB_PNPM_DIR,'package.json') :
  require.resolve('pnpm', { paths:[root, path.dirname(process.execPath)] })
const pnpm = path.dirname(manifest)
const { version } = JSON.parse(fs.readFileSync(manifest))
if (version !== '11.25.0') throw Error('Expected pnpm 11.25.0')
const dir = packageDir('pnpm', { version, type:'module', exports:'./package.json', bin:{ pnpm:'bin/pnpm.mjs' } })
fs.mkdirSync(path.join(dir,'bin'),{recursive:true})
fs.mkdirSync(path.join(dir,'dist'),{recursive:true})
fs.copyFileSync(path.join(pnpm,'LICENSE'),path.join(notices,'pnpm.txt'))
for (const file of ['bin/pnpm.mjs','dist/pnpmrc']) fs.copyFileSync(path.join(pnpm,file),path.join(dir,file))
for (const file of ['dist/pnpm.mjs','dist/worker.js']) {
  const source = fs.readFileSync(path.join(pnpm,file))
  packESM(path.join(dir,file),source)
}
