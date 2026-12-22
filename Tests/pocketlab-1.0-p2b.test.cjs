const test=require('node:test')
const assert=require('node:assert/strict')
const fs=require('node:fs')
const path=require('node:path')
const os=require('node:os')
const {execFileSync}=require('node:child_process')
const {runInNewContext}=require('node:vm')
const {buildSync}=require('esbuild')
const YAML=require('yaml')
const root='ios/PocketLab'
const read=file=>fs.readFileSync(file,'utf8')
const swift=file=>read(root+'/'+file+'.swift')
const all=fs.readdirSync(root,{recursive:true}).map(file=>path.join(root,file)).filter(file=>fs.statSync(file).isFile())
const sources=all.filter(file=>file.endsWith('.swift'))

test('P2B parse all Swift and run Swift 6 vault, broker, MiniApp, SSE, watchdog and socket regressions',t=>{
 for(const name of ['MiniApp','MiniAppServer','MiniAppSDK','MiniAppData','MiniAppArchive','MiniAppBackground','MiniAppIconArt','MiniAppPublisher']){
  assert.ok(sources.includes(root+'/MiniApps/'+name+'.swift'))
 }
 execFileSync('swiftc',['-parse',...sources])
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'p2b-swift-'))
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
 const executable=path.join(dir,'policy')
 const host=['Core/JSON','KeychainProfiles','ModelGateway','NodeEngine','EnginePaths','EngineControlClient',
  'AgentModelPipe','MemoryWatchdog','BridgeContext','EngineBridge','TerminalBridge','MiniApps/MiniApp',
  'MiniApps/MiniAppData','MiniApps/MiniAppArchive','MiniApps/MiniAppPublisher','MiniApps/MiniAppSDK','MiniApps/MiniAppBackground']
 execFileSync('swiftc',['-D','POCKETLAB_HOST_TEST','-swift-version','6','-warnings-as-errors','-module-cache-path',path.join(os.tmpdir(),'pocketlab-swift-cache'),...host.map(f=>root+'/'+f+'.swift'),'Tests/P2BSwift.swift','-o',executable],{timeout:180000})
 const result=execFileSync(executable,{encoding:'utf8',timeout:30000}).trim()
 assert.match(result,/boundaries passed/)
 t.diagnostic(result)
 t.diagnostic(sources.length+' Swift files parsed')
})

test('C10 Swift navigation actors, model FIFO, FD setup and dev port bounds',()=>{
 for(const name of ['RootWebView','PreviewWebViewController'])
  assert.match(swift(name),/decisionHandler: @escaping @MainActor @Sendable \(WKNavigationActionPolicy\) -> Void/)
 assert.match(swift('PreviewWebViewController'),/decisionHandler: @escaping @MainActor @Sendable \(WKNavigationResponsePolicy\) -> Void/)
 assert.match(swift('AgentModelPipe'),/for await data in stream[\s\S]+data.count <= 8 << 20[\s\S]+JSON.parse\(data\)/)
 assert.match(swift('NodeEngine'),/setenv\("POCKETLAB_ENGINE_TOKEN"[\s\S]+AgentModelPipe\.shared\.install\(\)/)
 assert.match(swift('EngineControlClient'),/!\(1\.\.\.65535\)\.contains\(devPort\)/)
 const profiles=swift('KeychainProfiles')
 const persist=profiles.slice(profiles.indexOf('private func persist'),profiles.indexOf('func prepare()'))
 assert.match(persist,/write\(to: temp,[\s\S]*try protect\(temp\)[\s\S]*Darwin\.rename\(temp\.path, file\.path\)/)
 assert.doesNotMatch(persist,/protect\(file\)/)
 assert.match(profiles,/values\.isExcludedFromBackup = true[\s\S]*url\.setResourceValues\(values\)/)
 assert.match(profiles,/FileProtectionType\.completeUntilFirstUserAuthentication/)
 for(const target of ['file','journal'])assert.ok(profiles.includes('try protect('+target+')'))
})

test('P2B main actor replies, one-shot erasure and bounded file preflight',()=>{
 for(const file of ['StudioBridge','EngineBridge','TerminalBridge','MiniApps/MiniAppSDK']){
  assert.match(swift(file),/replyHandler: @escaping @MainActor @Sendable \(Any\?, String\?\) -> Void/)
 }
 assert.match(swift('ModelGateway'),/typealias Reply = @MainActor @Sendable \(Any\?, String\?\) -> Void/)
 assert.match(swift('BridgeContext'),/reply: @escaping @MainActor @Sendable \(Any\?, String\?\) -> Void/)
 assert.match(swift('NodeEngine'),/completionHandler: @escaping @Sendable \(URLRequest\?\) -> Void/)
 assert.match(swift('EngineControlClient'),/credentials\?\.resetBytes[\s\S]*credentials = nil[\s\S]*deinit \{ erase\(\) \}[\s\S]*defer \{ payload.resetBytes/)
 assert.match(swift('MiniApps/MiniAppArchive'),/values.fileSize, size <= limit[\s\S]*FileHandle\(forReadingFrom: url\)[\s\S]*read\(upToCount: size \+ 1\)/)
})

test('P2B forbidden surfaces across native sources, manifest, resources, SDK, runtime and target names',()=>{
 const denied=/widgetkit|miniappwidget|visionkit|musickit|weatherkit|eventkit|\bphotos(?:ui)?\b|avfoundation|mediaplayer|corelocation|healthkit|homekit|appgroups?|application-groups|signinwithapple|applesignin|appattest|devicecheck|ffmpeg|aec3|\bwatch\b|watchos|watchkit|watchconnectivity|liveactivit|activitykit|shareextension/i
 const hits=[]
 for(const file of ['ios/project.yml',...all]){
  const data=file.endsWith('.png')?'':read(file)
  // Bundled editor MIME strings and legacy help text do not ship an interpreter.
  const interpreter=file.includes('/Resources/WebUI/')?/import\s+python|python\s*:\s*true|python\.framework/i:/python/i
  if(denied.test(file+'\n'+data)||interpreter.test(file+'\n'+data))hits.push(file)
 }
 assert.deepEqual(hits,[])
})

test('P2B main frame, exact packaged page, isolation and fixed JavaScript dispatch',()=>{
 for(const name of ['StudioBridge','TerminalBridge','EngineBridge']){
  assert.match(swift(name),/guard message\.frameInfo\.isMainFrame,\s*let input = try\? context\.parse\(message\)/)
 }
 const shared=swift('BridgeContext')
 assert.match(shared,/trusted\(message.frameInfo.request.url\)[\s\S]*trusted\(view.url\)/)
 assert.match(shared,/split\(separator:\s*"#"/)
 const preview=swift('PreviewWebViewController')
 assert.match(preview,/websiteDataStore\s*=\s*\.nonPersistent\(\)/)
 assert.doesNotMatch(preview+swift('MiniApps/MiniAppServer')+swift('MiniApps/MiniAppSDK'),/name:\s*"(studio|terminal|engine)"/)
 assert.match(preview,/targetFrame\?\.isMainFrame == true/)
 assert.match(preview,/url\.host == session\.previewId/)
 assert.match(preview,/url\.host == "127.0.0.1" && url\.port == port/)
 const gateway=swift('ModelGateway')
 assert.match(gateway,/URLSessionDataDelegate/)
 assert.match(gateway,/willPerformHTTPRedirection[\s\S]*completionHandler\(nil\)/)
 assert.match(gateway,/validateHTTP\(input\["confirmedHTTP"\]\.string\)/)
 assert.match(gateway,/callAsyncJavaScript\("return window\.PocketLabTransport && window\.PocketLabTransport\.receive\(event\);",\s*arguments:\s*\["event":\s*event\]/)
 assert.match(gateway,/call\.closed = true[\s\S]*task\.cancel\(\)/)
 const profiles=swift('KeychainProfiles')
 assert.doesNotMatch(profiles,/kSecAttrAccessGroup/)
 assert.match(profiles,/kSecAttrAccessibleWhenUnlockedThisDeviceOnly/)
 assert.match(profiles,/func loadProfile\(\) throws -> ProfileIndex/)
 assert.doesNotMatch(profiles.slice(profiles.indexOf('struct Profile:'),profiles.indexOf('protocol ProfileVault')),/\bkey\b|secret|password/i)
 for(const file of sources.filter(f=>!f.endsWith('/NodeEngine.swift')))assert.doesNotMatch(read(file),/POCKETLAB_ENGINE_TOKEN/)
 assert.match(swift('EngineControlClient'),/127\.0\.0\.1:\\\(port\)", forHTTPHeaderField: "Host"/)
 assert.match(swift('MemoryWatchdog'),/phys_footprint[\s\S]*misses >= 3[\s\S]*640 << 20[\s\S]*available = os_proc_available_memory\(\)[\s\S]*available > 0 && available < 96 << 20/)
})

test('P2B XcodeGen two targets, resource roots, ATS and entitlements',()=>{
 const {targets}=YAML.parse(read('ios/project.yml'))
 assert.deepEqual(Object.keys(targets),['PocketLab','DshRoot'])
 assert.deepEqual(targets.PocketLab.dependencies.slice(0,3).map(d=>[d.target||path.basename(d.framework),d.embed]),
  [['DshRoot',true],['NodeMobile.xcframework',true],['Libgit2.xcframework',false]])
 for(const folder of ['Runtime','SDK']){
  const dir='MiniApps/'+folder
  assert.ok(targets.PocketLab.sources.find(s=>s.path==='PocketLab').excludes.includes(dir))
  assert.ok(targets.PocketLab.sources.some(s=>s.path==='PocketLab/'+dir&&s.type==='folder'&&s.buildPhase==='resources'))
  assert.ok(all.some(file=>file.startsWith(root+'/'+dir+'/')&&file.endsWith('.js')))
 }
 const plist=name=>JSON.parse(execFileSync('plutil',['-convert','json','-o','-',root+'/'+name]))
 assert.deepEqual(plist('PocketLab.entitlements'),{})
 assert.deepEqual(plist('Info.plist').NSAppTransportSecurity,{NSAllowsArbitraryLoads:true})
 assert.deepEqual(plist('Info.plist').UIApplicationSceneManifest,{UIApplicationSupportsMultipleScenes:false,UISceneConfigurations:{}})
})

test('P2B iOS adapter waits for EOF, ignores late packets, retries unsupported stream only once',async()=>{
 const calls=[]
 const studio={async postMessage(input){calls.push(input);return '@pocket:streaming'}}
 const window={webkit:{messageHandlers:{studio,engine:{},terminal:{}}}}
 const source=buildSync({entryPoints:['Device/ios-bridge.js'],bundle:true,write:false,format:'iife'}).outputFiles[0].text
 runInNewContext(source,{window,crypto:require('node:crypto').webcrypto,atob,Uint8Array})
 const controller=new AbortController()
 const ask=window.PocketLabNative.model('t','p','',controller.signal)
 const chunks=[]
 const done=ask('{}',data=>chunks.push(Buffer.from(data).toString()))
 const event={...calls[0],version:1,type:'chunk',seq:0,dataB64:btoa('one')}
 const receive=window.PocketLabTransport.receive
 receive({...event,taskId:'old'})
 receive({...event,attempt:1})
 receive(event)
 receive({...event,type:'end',seq:1})
 assert.equal(await done,'@pocket:streaming')
 receive(event)
 assert.deepEqual(chunks,['one'])
 assert.equal('key' in calls[0]||'address' in calls[0],false)
 studio.postMessage=async input=>{calls.push(input);return input.stream?'@pocket:stream_unsupported':'complete'}
 assert.equal(await ask('{"stream":true}',()=>{}),'complete')
 assert.deepEqual(calls.slice(1).map(c=>[c.attempt,c.stream,JSON.parse(c.body).stream]),[[0,true,true],[1,false,false]])
 studio.postMessage=async input=>{
  calls.push(input)
  if(input.attempt===0)return '@pocket:stream_unsupported'
  if(input.op==='ask')controller.abort()
 }
 await assert.rejects(ask('{}',()=>{}),{name:'AbortError'})
 assert.equal(calls.at(-1).op,'cancel')
 assert.equal(calls.at(-1).attempt,1)
 assert.equal(calls.at(-1).requestId,calls.at(-2).requestId)
})

test('P2B preview options cannot override the operation, project, mode or measured layout',async()=>{
 const calls=[]
 const studio={async postMessage(m){calls.push(m)}}
 const window={webkit:{messageHandlers:{studio,engine:{},terminal:{}}}}
 class Observer{observe(){} disconnect(){}}
 const document={body:{},querySelector(){},addEventListener(){},removeEventListener(){}}
 runInNewContext(buildSync({entryPoints:['Device/ios-bridge.js'],bundle:true,write:false,format:'iife'}).outputFiles[0].text,
  {window,document,ResizeObserver:Observer,MutationObserver:Observer})
 const rect={x:1,y:2,width:3,height:4}
 await window.PocketLabNative.preview('current',{getBoundingClientRect:()=>rect},async()=>{},
  {projectId:'other',op:'storeProfile',mode:'other',hidden:true,rect:{},devPort:4321,entry:'a.html'})
 assert.deepEqual(JSON.parse(JSON.stringify(calls.at(-1))),
  {projectId:'current',op:'previewOpen',mode:'dev',hidden:false,rect,devPort:4321,entry:'a.html'})
 window.PocketLabNative.close()
})

test('P2B lazy project load, atomic file handoff, publication, Core turns and approvals use the mounted handlers',async()=>{
 const calls=[]
 const studio={async postMessage(m){
  calls.push(m)
  if(m.op==='loadWorkspace')return {schema:2,activeProjectId:'p',projects:[{id:'p',name:'A'},{id:'other'}]}
  return {ok:true}
 }}
 const engine={async postMessage(m){
  calls.push(m)
  switch(m.op){
   case 'fs.list':return {files:[{type:'file',path:'index.html',size:2},{type:'file',path:'image.png',size:22}]}
   case 'fs.read':return {dataB64:btoa('ok')}
   case 'fs.write':return {size:3}
   case 'snapshots.create':return {snapshotId:'frozen'}
   case 'miniapps.create':return {id:'app1',snapshotId:m.snapshotId}
   case 'agent.create':case 'agent.resume':return {sid:'s1'}
   case 'agent.permission':return {ok:true}
   case 'agent.turn':{
    const emit=(type,payload)=>window.PocketLabTransport.receive({channel:'agent',requestId:m.requestId,sid:m.sid,event:{type,payload}})
    await emit('permission.request',{requestId:'permission',toolName:'Write'})
    await emit('model.streaming',{kind:'text_delta',delta:'text'})
    await emit('turn.completed',{response:'ready'})
    return {}
   }
   default:throw Error(m.op)
  }
 }}
 const window={webkit:{messageHandlers:{studio,engine,terminal:{}}}}
 runInNewContext(buildSync({entryPoints:['Device/ios-bridge.js'],bundle:true,write:false,format:'iife'}).outputFiles[0].text,
  {window,TextDecoder,atob,crypto:require('node:crypto').webcrypto,Uint8Array})
 const ios=window.PocketLabNative
 const db=await ios.load()
 const project=db.projects[0]
 assert.equal(project.files['index.html'],'ok')
 assert.equal(db.projects[1].files,undefined)
 assert.equal(calls.filter(m=>m.op==='fs.read').length,1)
 project.files['index.html']='new'
 await ios.save(db)
 assert.equal(calls.find(m=>m.op==='fs.write').content,'new')
 assert.equal('files' in calls.find(m=>m.op==='storeWorkspace').meta,false)
 assert.equal((await ios.publish(project,'name')).snapshotId,'frozen')
 const output=[]
 project.threadId='t'
 for(let i=0;i<2;i++){
  const response=await ios.agent({project,profileId:'metadata-id',confirmedHTTP:'',prompt:'test',signal:new AbortController().signal,
   approve:async()=>i?'allow':'deny',onText:text=>output.push(text)})
  assert.equal(response,'ready')
 }
 assert.deepEqual(output,['text','text'])
 assert.deepEqual(calls.filter(m=>m.op==='agent.permission').map(m=>m.decision),['deny','allow'])
 assert.equal(calls.find(m=>m.op==='agent.resume').sid,'s1')
 assert.ok(calls.every(m=>!('key' in m)&&!('address' in m)))
})
