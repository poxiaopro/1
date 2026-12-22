const {test} = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const {execFileSync, spawnSync} = require('node:child_process')
const {createHash} = require('node:crypto')
const YAML = require('yaml')

const read = file => fs.readFileSync(file, 'utf8')
const digest = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex')
const workflow = '.github/workflows/build-ipa.yml'
const app = 'ios/PocketLab'
const job = YAML.parse(read(workflow)).jobs.ipa
function plist(name) {
  const file = path.join(app, name)
  execFileSync('plutil', ['-lint', file])
  return JSON.parse(execFileSync('plutil', ['-convert', 'json', '-o', '-', file]))
}

test('P1 shell scripts and all workflow run blocks parse with bash -n', () => {
  const scripts = fs.readdirSync('scripts').filter(file => file.endsWith('.sh'))
  for (const required of ['build-engine', 'fetch-nodejs-mobile', 'build-nodejs-mobile', 'build-libgit2',
    'build-git-addon', 'check-root-imports', 'package-ipa']) assert.ok(scripts.includes(required + '.sh'))
  for (const file of scripts) execFileSync('bash', ['-n', 'scripts/' + file])
  for (const {run} of job.steps) if (run) execFileSync('bash', ['-n'], {input:run})
  execFileSync(process.execPath, ['--check', 'scripts/sync-webui.mjs'])
})

test('P1 XcodeGen has two targets, ordered framework linkage and arm64 unsigned settings', () => {
  const {targets, settings} = YAML.parse(read('ios/project.yml'))
  assert.deepEqual(Object.keys(targets).sort(), ['DshRoot', 'PocketLab'])
  const {PocketLab, DshRoot} = targets
  assert.equal(PocketLab.type, 'application')
  assert.equal(DshRoot.type, 'framework')
  assert.equal(settings.base.ARCHS, 'arm64')
  assert.ok(settings.base.GCC_PREPROCESSOR_DEFINITIONS.includes('DSH_GIT_LINKED=1'))
  for (const key of ['CODE_SIGNING_ALLOWED', 'CODE_SIGNING_REQUIRED', 'CODE_SIGN_INJECT_BASE_ENTITLEMENTS']) {
    assert.equal(settings.base[key], 'NO')
  }
  assert.equal(PocketLab.settings.base.PRODUCT_BUNDLE_IDENTIFIER, 'dev.pocketlab.app')
  assert.equal(DshRoot.settings.base.PRODUCT_BUNDLE_IDENTIFIER, 'dev.pocketlab.runtime.dshroot')
  assert.ok(DshRoot.settings.base.OTHER_LDFLAGS.includes('-Wl,-reexport-lSystem'))
  assert.ok(PocketLab.settings.base.LD_RUNPATH_SEARCH_PATHS.includes('@executable_path/Frameworks'))
  assert.deepEqual(PocketLab.dependencies.slice(0, 3).map(d => [d.target ?? d.framework,d.embed]), [
    ['DshRoot',true], ['../vendor/nodejs-mobile/rooted/NodeMobile.xcframework',true],
    ['../vendor/libgit2/Libgit2.xcframework',false],
  ])
  assert.deepEqual(PocketLab.sources.filter(s => s.type === 'folder').map(s => s.path),
    ['PocketLab/Resources/WebUI', 'PocketLab/MiniApps/Runtime', 'PocketLab/MiniApps/SDK', 'build/nodejs-project'])
  assert.equal(read(app + '/PocketLab-Bridging-Header.h').trim(), '#include "root.h"')
})

test('P1 empty entitlements, ATS single key, privacy manifest and five opaque RGB icons', () => {
  assert.deepEqual(plist('PocketLab.entitlements'), {})
  assert.match(read(app + '/PocketLab.entitlements'), /<dict\s*\/>/)
  const info = plist('Info.plist')
  assert.deepEqual(info.UIApplicationSceneManifest, {
    UIApplicationSupportsMultipleScenes:false, UISceneConfigurations:{},
  })
  assert.deepEqual(info.NSAppTransportSecurity, {NSAllowsArbitraryLoads:true})
  assert.equal(info.ITSAppUsesNonExemptEncryption,false)
  assert.ok(info.NSLocalNetworkUsageDescription)
  assert.equal(plist('PrivacyInfo.xcprivacy').NSPrivacyTracking,false)
  const dir = app + '/Assets.xcassets/AppIcon.appiconset/'
  const sizes = JSON.parse(read(dir+'Contents.json')).images.map(icon => {
    const data = fs.readFileSync(dir + icon.filename)
    const width = parseFloat(icon.size) * parseInt(icon.scale)
    assert.equal(data.toString('ascii',1,4), 'PNG')
    assert.equal(data.readUInt32BE(16),width)
    assert.equal(data.readUInt32BE(20),width)
    assert.deepEqual([...data.subarray(24,26)], [8,2])
    for (let i=8; i<data.length; i+=data.readUInt32BE(i)+12) assert.notEqual(data.toString('ascii',i+4,i+8),'tRNS')
    return width
  })
  assert.deepEqual(sizes.sort((a,b)=>a-b),[120,152,167,180,1024])
})

test('P1 CI, source recipe, fetch and static library pins match exactly', () => {
  const {env} = job
  assert.match(job['runs-on'], /^macos-26(?:-intel)?$/)
  assert.equal(env.DEVELOPER_DIR, '/Applications/Xcode_26.6.app/Contents/Developer')
  const recipe = 'scripts/build-nodejs-mobile.sh'
  const fetch = 'scripts/fetch-nodejs-mobile.sh'
  const lib = 'scripts/build-libgit2.sh'
  const value = (file, key) => read(file).match(new RegExp('^'+key+'="([^"]+)"$', 'm'))[1]
  assert.equal(env.NODE_VERSION, '24.24.0')
  assert.equal(env.NODE_MOBILE_VERSION, env.NODE_VERSION)
  assert.equal(value(recipe,'version'),env.NODE_VERSION)
  assert.equal(env.NODE_MOBILE_INPUTS,'5e64b3d8')
  assert.equal(digest(recipe).slice(0,8),env.NODE_MOBILE_INPUTS)
  assert.equal(value(fetch,'inputs'),env.NODE_MOBILE_INPUTS)
  assert.equal(env.NODE_MOBILE_SHA256,'f0d6932e6d1037c4923e3c333b00e38ec1821e32c1ff33a1353657db50771716')
  assert.equal(value(fetch,'sha256'),env.NODE_MOBILE_SHA256)
  assert.match(read(fetch), /plutil -replace CFBundleIdentifier -string dev\.pocketlab\.runtime\.nodemobile/)
  assert.equal(env.LIBGIT2_VERSION,'1.9.7')
  assert.equal(value(lib,'version'),env.LIBGIT2_VERSION)
  assert.equal(env.LIBGIT2_SHA256,'1a4fbe7589e814777ae76b64734ad80f4ecad22cd33a22682a2aaea4ae5375e7')
  assert.equal(value(lib,'sha256'),env.LIBGIT2_SHA256)
  assert.match(read(lib), /#define & dsh_git_&/)
  assert.doesNotMatch(read(workflow), /secrets\.|legacy\/|\bApp\/.*xcodeproj/)
  assert.ok(!fs.existsSync('.github/workflows/build.yml'))
  assert.ok(job.steps.some(s => s.run === 'bash scripts/package-ipa.sh'))
  assert.match(read('scripts/package-ipa.sh'), /codesign --verify --deep --strict/)
})

test('Forbidden surface scan covers all P1 sources, file names and staged resources', () => {
  const forbiddenPath = /(?:^|\/)(?:watch|share|widgets?|python\d*|ffmpeg|aec3|ios-native|plugins)(?:[./_-]|$)|\.(?:appex|py|pyc|node|wasm)$/i
  const runtime = /libpython|cpython|python\.framework|site-packages|pyodide|ffmpeg|aec3|Dsh(?:Watch|Share|AppGroup)|watchkit|watchos|watchconnectivity|liveactivit|activitykit|widgetkit|miniappwidget|shareextension|healthkit|homekit|weatherkit|signInWithApple|appattest|aps-environment|com\.apple\.(?:security\.application-groups|developer\.(?:devicecheck|applesignin|pushkit))|ios-(?:call|speech|voice-message)|storekit|fish_pocket_/i
  const hits = []
  function scan(file) {
    if (forbiddenPath.test(file) || runtime.test(file)) hits.push(file)
    if (fs.statSync(file).isDirectory()) {
      for (const name of fs.readdirSync(file)) scan(path.join(file,name))
      return
    }
    if (file.endsWith('.png')) return
    const source = read(file)
    // This immutable, host-only source recipe uses build tools absent from the app.
    if (file === 'scripts/build-nodejs-mobile.sh') {
      assert.equal(digest(file),'5e64b3d88287b0d32a91e7fa02f0c8f6ff7c6c0639f1ca9be7a64bb2e11c3bf7')
      assert.doesNotMatch(source,runtime)
      return
    }
    const generated = file.startsWith(app+'/Resources/WebUI/') || file.startsWith('ios/build/nodejs-project/notices/')
    for (const line of source.split('\n')) {
      // Negative assertions in the packaging gate name prohibited artifacts.
      if (file === 'scripts/package-ipa.sh' && /^  (unexpected="\$\(find|if grep -E )/.test(line)) continue
      // MIME descriptions and editor widgets in the existing bundled UI are not linked capabilities.
      const forbidden = generated ? /python\s*:\s*true|import\s+python|python[\d.]*\.zip/i : /python|\bWatch\b|\bWidget\b|\bShareExtension\b/i
      if (runtime.test(line) || forbidden.test(line)) { hits.push(file); break }
    }
  }
  for (const dir of ['ios','native','engine','scripts','.github/workflows']) scan(dir)
  assert.deepEqual(hits,[])
})

test('IPA gate requires device LC_BUILD_VERSION, minos <= 17.0 and DshRoot first', () => {
  const script = read('scripts/package-ipa.sh')
  assert.match(script, /check_machos\(\)[\s\S]*otool -l "\$binary"[\s\S]*LC_BUILD_VERSION[\s\S]*PLATFORM_IOS/)
  assert.match(script, /system='\/usr\/lib\/libSystem\.B\.dylib'/)
  assert.match(script, /system_line=.*id="\$system"/)
  for (const lib of ['node','system']) assert.ok(script.includes('test "$dsh_line" -lt "$'+lib+'_line"'))
  const awk = script.match(/awk '(\n[^']*LC_BUILD_VERSION[^']*)' "\$scratch\/commands"/)[1]
  const record = (platform, minos) => 'cmd LC_BUILD_VERSION\nplatform '+platform+'\nminos '+minos+'\nsdk 26.6\n'
  for (const [platform, minos, pass] of [['2','17.0',true],['IOS','16.6.1',true],
    ['7','16.0',false],['IOSSIMULATOR','17.0',false],['2','17.0.1',false],
    ['2','17.10',false],['2','18',false],['2','bad',false]]) {
    assert.equal(spawnSync('awk',[awk],{input:record(platform,minos)}).status,pass ? 0 : 1)
  }
  assert.equal(spawnSync('awk',[awk],{input:'cmd LC_VERSION_MIN_IPHONEOS\n'}).status,1)
})

test('corrupt vendor caches retry once, never publish invalid downloads, licenses required separately', t => {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'pocket-cache-'))
  t.after(() => fs.rmSync(dir, {recursive:true,force:true}))
  for (const [file, name] of [['fetch-nodejs-mobile','zip'], ['build-libgit2','tarball']]) {
    const script = read('scripts/'+file+'.sh')
    const block = script.slice(script.indexOf('if [ -f "$'+name+'" ]')).split('\nrm -rf')[0]
    const archive = path.join(dir,name)
    const cmd = 'set -euo pipefail\n'+name+'='+name+'\nsha256='+createHash('sha256').update('good').digest('hex')+
      '\ntag=test\nversion=test\ncurl() { echo retry >> calls; printf %s "$1" > "$'+name+'.part"; }\n'+block
    for (const payload of ['bad','good']) {
      fs.writeFileSync(archive,'corrupt')
      fs.writeFileSync(path.join(dir,'calls'),'')
      const result = spawnSync('bash',['-c',cmd.replace('curl -fL','curl '+payload+' -fL')],{cwd:dir})
      assert.equal(result.status,payload === 'bad' ? 1 : 0, String(result.stderr))
      assert.equal(fs.readFileSync(path.join(dir,'calls'),'utf8'),'retry\n')
      assert.equal(fs.existsSync(archive),payload === 'good')
      assert.ok(!fs.existsSync(archive+'.part'))
    }
  }
  assert.match(read(workflow), /! printf .*LIBGIT2_SHA256.*shasum -a 256 -c -; then\s+bash scripts\/build-libgit2.sh/)
  const engine = read('scripts/build-engine.sh')
  for (const name of ['node','git']) assert.ok(engine.includes('[ -s "$'+name+'_license" ] ||'))
})

test('Swift authenticates the single port publication before attaching the bearer', () => {
  const swift = read(app+'/NodeEngine.swift')
  assert.equal(swift.match(/Data\(contentsOf: EnginePaths\.state\)/g)?.length, 1)
  assert.equal(swift.match(/pinnedPort\s*=(?!=)/g)?.length, 1)
  assert.match(swift, /if pinnedPort == nil \{[\s\S]*EnginePaths\.state[\s\S]*HMAC<SHA256>\.isValidAuthenticationCode[\s\S]*pinnedPort = listener\.port[\s\S]*guard let port = pinnedPort[\s\S]*"Bearer "/)
  assert.match(swift, /willPerformHTTPRedirection[\s\S]*completionHandler\(nil\)/)
  assert.doesNotMatch(read('engine/boot.mjs'), /POCKETLAB_ENGINE_TOKEN|\.listen\(/)
})
