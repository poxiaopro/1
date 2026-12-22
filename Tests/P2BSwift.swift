import Foundation

// The host uses a temporary root, an injected vault and a simulated iOS memory sample.
func dsh_root_install(_ root: String, _ bundle: String, _ home: String) -> Int32 { fatalError("host isolation") }
@MainActor private var simulatedAvailable = 0
@MainActor func os_proc_available_memory() -> Int { simulatedAvailable }

final class MockVault: ProfileVault, @unchecked Sendable {
    var legacy: Data?
    var items: [String:Data] = [:]
    var corruptSecondRead = false
    var deletionFails = false
    var beforePut: ((String?, Data?) throws -> Void)?
    var onRead: ((String) throws -> Void)?
    func read(_ id: String?) throws -> Data? {
        guard let id else { return legacy }
        try onRead?(id)
        return corruptSecondRead && items.count == 2 ? Data() : items[id]
    }
    func put(_ value: Data?, id: String?) throws {
        try beforePut?(id, value)
        if let id { items[id] = value }
        else if deletionFails { throw LabError.unavailable }
        else { legacy = value }
    }
}

@main
struct P2B {
    static func main() async throws {
        let fm = FileManager.default
        let directory = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? fm.removeItem(at:directory) }
        let vault = MockVault()
        let subject = KeychainProfiles(vault:vault,directory:directory)
        let row: JSON = ["id":"a","model":"a","key":"mock-a","address":"https://example.invalid/v1"]
        let other: JSON = ["id":"b","model":"b","key":"mock-b","address":"https://other.invalid/v1"]
        vault.legacy = try JSONEncoder().encode(JSON.object(["list":[row,other],"current":"b"]))
        vault.corruptSecondRead = true
        do { try await subject.prepare(); fatalError("corrupt read accepted") } catch {}
        precondition(vault.items.isEmpty && vault.legacy != nil)
        // Some macOS temporary volumes ignore backup exclusions. Probe the
        // same directory independently before checking the persisted flag.
        var probe = directory.appendingPathComponent("backup-probe")
        try Data().write(to:probe)
        var flags = URLResourceValues()
        flags.isExcludedFromBackup = true
        try probe.setResourceValues(flags)
        let supportsExclusion = try URL(fileURLWithPath:probe.path)
            .resourceValues(forKeys:[.isExcludedFromBackupKey]).isExcludedFromBackup == true
        if !supportsExclusion { print("Host volume cannot report backup exclusions") }
        let journalFlags = try directory.appendingPathComponent("profiles-migration.json")
            .resourceValues(forKeys:[.isExcludedFromBackupKey])
        if supportsExclusion { precondition(journalFlags.isExcludedFromBackup == true) }
        vault.corruptSecondRead = false
        vault.deletionFails = true
        do { try await subject.prepare(); fatalError("old item retained") } catch {}
        precondition(vault.items.isEmpty && vault.legacy != nil)
        vault.deletionFails = false
        let index = try await subject.loadProfile()
        let id = index.profiles[1].profileId
        precondition(index.currentProfileId == id && vault.items.count == 2 && vault.legacy == nil)
        let profileFlags = try directory.appendingPathComponent("profiles.json")
            .resourceValues(forKeys:[.isExcludedFromBackupKey])
        if supportsExclusion { precondition(profileFlags.isExcludedFromBackup == true) }
        let saved = try String(contentsOf:directory.appendingPathComponent("profiles.json"),encoding:.utf8)
        let bridge = try JSONEncoder().encode(index)
        for s in [saved,String(decoding:bridge,as:UTF8.self)] {
            precondition(!s.contains("mock-") && !s.contains("\"key\""))
        }
        _ = try await subject.storeProfile(["profileId":.string(id),"address":"https://other.invalid:443/new","model":"updated"])
        for url in ["https://new.invalid","http://other.invalid","https://other.invalid:8443"] {
            do {
                _ = try await subject.storeProfile(["profileId":.string(id),"address":.string(url),"model":"bad"])
                fatalError("credential crossed origin")
            } catch {}
        }
        let ephemeral = try await subject.storeProfile(["keep":false,"key":"mock-c","model":"session","address":"https://session.invalid"])
        let bytes = try await subject.resolve(ephemeral.required("profileId")).1
        precondition(bytes == Data("mock-c".utf8) && vault.items.count == 2)
        let disk = try String(contentsOf:directory.appendingPathComponent("profiles.json"),encoding:.utf8)
        precondition(!disk.contains("session"))
        _ = try await subject.storeProfile(["action":"select","profileId":.string(id)])
        _ = try await subject.storeProfile(["action":"delete","profileId":.string(id)])
        precondition(vault.items[id] == nil && vault.items.count == 1)
        let single = MockVault()
        single.legacy = try JSONEncoder().encode(row)
        try await KeychainProfiles(vault:single,directory:directory.appendingPathComponent("single")).prepare()
        precondition(single.items.count == 1 && single.legacy == nil)
        for key in ["", " bad", "\r", "密钥", "a\u{7f}"] {
            do { _ = try ModelEndpoint.secret(key); fatalError("invalid key") } catch {}
        }
        let http = "http://example.invalid/v1"
        for address in ["https://u:p@example.invalid/", "https://example.invalid/?api_key=bad","file:///tmp/mock"] {
            do { _ = try ModelEndpoint(address); fatalError("invalid URL") } catch {}
        }
        do { try ModelEndpoint(http).validateHTTP(http+"/"); fatalError("wrong confirmation") } catch {}
        try ModelEndpoint(http).validateHTTP(http)
        let body: JSON = ["key":"mock","address":.string(http),"confirmedHTTP":.string(http),"body":"{}"]
        let request = try await ModelGateway.request(body)
        precondition(request.url?.absoluteString == http && request.value(forHTTPHeaderField:"Authorization") == "Bearer mock")
        var mixed = body.object
        mixed["profileId"] = "test-id"
        do { _ = try await ModelGateway.request(.object(mixed)); fatalError("mixed request") } catch {}
        var b = EventBudget()
        try b.consume(Data(repeating:65,count:1<<20))
        for byte in "\r\n\r\n".utf8 { try b.consume(Data([byte])) }
        try b.consume(Data(repeating:65,count:1<<20))
        do { try b.consume(Data([1])); fatalError("unbounded event") } catch {}
        try await testStream()
        try await testRotation(directory, row)
        try await testBroker()
        try await testMiniApps(directory)
        try await testPipe(directory)
        let watchdog = MemoryWatchdog()
        for available in [0, 96 << 20, (96 << 20) - 1] {
            simulatedAvailable = available
            precondition(watchdog.sample(connected: true) == (available == (96 << 20) - 1 ? "available" : nil))
        }
        print("profile rotation, broker, MiniApp, gateway, socket TTL and watchdog boundaries passed")
    }
}

// No external connection. URLSession delivers actual delegate callbacks
// including a split text/plain prefix and a delayed final network chunk.
final class StreamFixture: URLProtocol, @unchecked Sendable {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        let url = request.url!
        if url.path == "/hold" {
            let response = HTTPURLResponse(url:url,statusCode:200,httpVersion:nil,headerFields:["Content-Type":"text/event-stream"])!
            client?.urlProtocol(self,didReceive:response,cacheStoragePolicy:.notAllowed)
            client?.urlProtocol(self,didLoad:Data("data: ready\n\n".utf8))
            return
        }
        let status = url.path == "/unsupported" ? 422 : 200
        let response = HTTPURLResponse(url:url,statusCode:status,httpVersion:nil,headerFields:["Content-Type":"text/plain"])!
        client?.urlProtocol(self,didReceive:response,cacheStoragePolicy:.notAllowed)
        guard status == 200 else { client?.urlProtocolDidFinishLoading(self); return }
        let delivery = DispatchQueue(label: "pocketlab.stream.fixture")
        delivery.asyncAfter(deadline:.now()+0.05) { [self] in
            self.client?.urlProtocol(self,didLoad:Data("da".utf8))
            self.client?.urlProtocol(self,didLoad:Data(("ta: first\n\n:"+String(repeating:" ",count:4096)+"\n\n").utf8))
        }
        delivery.asyncAfter(deadline:.now()+0.5) { [self] in
            self.client?.urlProtocol(self,didLoad:Data("data: [DONE]\n\n".utf8))
            self.client?.urlProtocolDidFinishLoading(self)
        }
    }
    override func stopLoading() {}
}

@MainActor
func testStream() async throws {
    let gateway = ModelGateway()
    gateway.testProtocol = StreamFixture.self
    defer { gateway.cancelAll() }
    var events = [[String:Any]]()
    var answers = [String]()
    gateway.observe = { events.append($0) }
    func ask(_ path:String, attempt: JSON = 0) throws {
        let payload:JSON = ["taskId":"t","requestId":"r","attempt":attempt,"stream":true,
                            "address":.string("https://test.invalid/"+path),"key":"mock","body":"{}"]
        try gateway.ask(payload) { result, error in answers.append(result as? String ?? error ?? "") }
    }
    try ask("stream")
    for _ in 0..<100 where events.last?["type"] as? String != "end" { try await Task.sleep(for:.milliseconds(20)) }
    precondition(answers == ["@pocket:streaming"])
    precondition(events.compactMap { $0["type"] as? String } == ["chunk","chunk","end"])
    precondition(events.compactMap { $0["seq"] as? Int } == [0,1,2])
    let first = Data(base64Encoded:events[0]["dataB64"] as! String)!
    precondition(first.starts(with: Data("data: first\n\n".utf8)) && !String(decoding:first,as:UTF8.self).contains("[DONE]"))
    try ask("unsupported")
    for _ in 0..<100 where answers.count < 2 { try await Task.sleep(for:.milliseconds(20)) }
    precondition(answers.last == "@pocket:stream_unsupported" && events.count == 3)
    try ask("cancel")
    try gateway.cancel(["taskId":"t","requestId":"r"])
    try await Task.sleep(for:.milliseconds(100))
    precondition(events.count == 3 && answers.count == 3)
    try ask("retry", attempt: 1)
    for stale: JSON in [0, .null, "1", 1.5] {
        try gateway.cancel(["taskId":"t","requestId":"r","attempt":stale])
        precondition(answers.count == 3)
    }
    try gateway.cancel(["taskId":"t","requestId":"r","attempt":1])
    precondition(answers.count == 4 && answers.last == "请求已取消")
}

func testRotation(_ base: URL, _ legacy: JSON) async throws {
    let fm = FileManager.default
    let dir = base.appending(path:"rotate")
    let file = dir.appending(path:"profiles.json")
    let vault = MockVault()
    vault.legacy = try JSONEncoder().encode(legacy)
    let profiles = KeychainProfiles(vault:vault,directory:dir)
    let id = try await profiles.loadProfile().profiles[0].profileId
    let change: JSON = ["profileId":.string(id),"address":"https://next.invalid","model":"b","key":"mock-new"]
    let oldIndex = try Data(contentsOf:file)
    let oldItems = vault.items
    vault.corruptSecondRead = true
    do { _ = try await profiles.storeProfile(change); fatalError("readback skipped") } catch LabError.unavailable {}
    vault.corruptSecondRead = false
    let unchanged = try Data(contentsOf:file)
    precondition(oldItems == vault.items && unchanged == oldIndex)

    // Force the atomic write to fail after readback without touching the live index.
    let backup = base.appending(path:"saved-index")
    try fm.moveItem(at:file,to:backup)
    try fm.createDirectory(at:file,withIntermediateDirectories:false)
    do { _ = try await profiles.storeProfile(change); fatalError("persist should fail") } catch {}
    precondition(vault.items == oldItems)
    try fm.removeItem(at:file)
    try fm.moveItem(at:backup,to:file)

    // Snapshot both durable stores at the two possible crash boundaries.
    var snapshots: [(Data,[String:Data])] = []
    vault.onRead = { slot in
        if slot != id { snapshots.append((try Data(contentsOf:file),vault.items)) }
    }
    vault.beforePut = { slot, bytes in
        if slot == id && bytes == nil { snapshots.append((try Data(contentsOf:file),vault.items)) }
    }
    _ = try await profiles.storeProfile(change)
    vault.beforePut = nil
    vault.onRead = nil
    precondition(snapshots.count == 2 && vault.items.keys.sorted() == [id+".v1"])
    for (i,snapshot) in snapshots.enumerated() {
        let copy = base.appending(path:"restart-\(i)")
        try fm.createDirectory(at:copy,withIntermediateDirectories:true)
        try snapshot.0.write(to:copy.appending(path:"profiles.json"))
        let recovered = MockVault()
        recovered.items = snapshot.1
        let (profile, bytes) = try await KeychainProfiles(vault:recovered,directory:copy).resolve(id)
        precondition(recovered.items.count == 2)
        precondition(profile.address == (i == 0 ? "https://example.invalid/v1" : "https://next.invalid"))
        precondition(bytes == Data((i == 0 ? "mock-a" : "mock-new").utf8))
    }
    _ = try await profiles.storeProfile(["profileId":.string(id),"address":"https://third.invalid","model":"c","key":"mock-third"])
    precondition(vault.items.keys.sorted() == [id+".v2"])
    _ = try await profiles.storeProfile(["profileId":.string(id),"address":"https://third.invalid","model":"c","keep":false])
    let session = try await profiles.resolve(id)
    precondition(vault.items.isEmpty && session.1 == Data("mock-third".utf8))

    let rollback = base.appending(path:"rollback")
    let broken = MockVault()
    broken.legacy = try JSONEncoder().encode(legacy)
    broken.beforePut = { slot, _ in
        guard slot == nil else { return }
        let index = rollback.appending(path:"profiles.json")
        try fm.removeItem(at:index)
        try fm.createDirectory(at:index,withIntermediateDirectories:false)
        throw LabError.status(503)
    }
    do {
        try await KeychainProfiles(vault:broken,directory:rollback).prepare()
        fatalError("failed migration succeeded")
    } catch LabError.status(503) {}
    precondition(broken.items.isEmpty && broken.legacy != nil)
}

func testBroker() async throws {
    let input: JSON = ["origin":"https://test.invalid","username":"fixture","password":"mock-git"]
    let broker = try GitCredentialBroker(input)
    let results = try await withThrowingTaskGroup(of:JSON?.self) { group in
        for _ in 0..<16 { group.addTask { try broker.take() } }
        var values = [JSON]()
        for try await result in group { if let result { values.append(result) } }
        return values
    }
    precondition(results == [input])
    let other = try GitCredentialBroker(input)
    let client = EngineControlClient(pinnedPort:1,authorization:"fixture")
    for _ in 0..<2 {
        // Fail locally after payload construction, even this path consumes the broker.
        do {
            _ = try await client.gitRun("/",args:["fetch"],stdin:"",broker:other)
            fatalError("invalid workspace")
        } catch LabError.invalid {}
        let remaining = try other.take()
        precondition(remaining == nil)
    }
    _ = try GitCredentialBroker(input) // deinit without a take
}

func testMiniApps(_ base: URL) async throws {
    let fm = FileManager.default
    defer { try? fm.removeItem(at:EnginePaths.root) }
    let app = MiniApp(id:"demo",name:"demo",projectId:"p",version:UUID().uuidString,entry:"index.html",publishedAt:0)
    let version = app.folder.appending(path:app.version)
    try fm.createDirectory(at:version,withIntermediateDirectories:true)
    try JSONEncoder().encode(app).write(to:app.folder.appending(path:"manifest.json"))
    try Data("ok".utf8).write(to:version.appending(path:"index.html"))
    _ = try app.file("index.html")
    try fm.createSymbolicLink(at:version.appending(path:"alias"),withDestinationURL:version)
    do { _ = try app.file("alias/index.html"); fatalError("linked component") } catch LabError.invalid {}
    let sibling = app.folder.appending(path:"other-version")
    try fm.moveItem(at:version,to:sibling)
    try fm.createSymbolicLink(at:version,withDestinationURL:sibling)
    do { _ = try app.file("index.html"); fatalError("linked version") } catch LabError.invalid {}
    try fm.removeItem(at:version)
    try fm.moveItem(at:sibling,to:version)
    let store = MiniAppData()
    @discardableResult func perform(_ method: String, _ key: String = "k", _ value: JSON = true) async throws -> JSON {
        try await store.perform(["method":.string(method),"key":.string(key),"value":value],app:app)
    }
    try fm.createSymbolicLink(at:app.dataDirectory,withDestinationURL:version)
    do { try await perform("set"); fatalError("linked .data") } catch LabError.invalid {}
    try fm.removeItem(at:app.dataDirectory)
    let empty = try await perform("get")
    precondition(empty.isNull)
    let key = app.dataDirectory.appending(path:"k.json")
    try fm.createSymbolicLink(at:key,withDestinationURL:version.appending(path:"missing"))
    do { try await perform("set"); fatalError("dangling key link") } catch LabError.invalid {}
    try fm.removeItem(at:key)
    let mib = 1 << 20
    let value = JSON.string(String(repeating:"a",count:mib-2))
    for i in 0..<8 { try await perform("set","v\(i)",value) }
    try await perform("set","v0",value)
    let roundtrip = try await perform("get","v0")
    precondition(roundtrip == value)
    do { try await perform("set"); fatalError("aggregate overflow") } catch LabError.tooLarge {}
    try await perform("remove","v0")
    try await perform("remove","v1")
    do { try await perform("set","k",.string(String(repeating:"a",count:mib))); fatalError("single overflow") }
    catch LabError.tooLarge {}
    try Data(repeating:32,count:mib+1).write(to:key)
    do { try await perform("get"); fatalError("oversized read") } catch LabError.tooLarge {}
    try await perform("remove")
    for i in 2..<8 { try await perform("remove","v\(i)") }
    for i in 0..<255 { try Data("0".utf8).write(to:app.dataDirectory.appending(path:"n\(i).json")) }
    try await perform("set")
    try await perform("set","k",false)
    do { try await perform("set","extra"); fatalError("key overflow") } catch LabError.tooLarge {}
    try Data("0".utf8).write(to:app.dataDirectory.appending(path:"old.json"))
    let names = try await perform("keys")
    precondition(names.array.count == 256)
    let other = MiniApp.root.appending(path:"other-app")
    try fm.moveItem(at:app.folder,to:other)
    try fm.createSymbolicLink(at:app.folder,withDestinationURL:other)
    do { try await perform("get"); fatalError("linked app folder") } catch LabError.invalid {}
    do { _ = try app.file("index.html"); fatalError("linked app folder") } catch LabError.invalid {}

    let url = base.appending(path:"import.fishapp")
    try Data().write(to:url)
    let sparse = try FileHandle(forWritingTo:url)
    try sparse.truncate(atOffset:UInt64((48 << 20)+1))
    try sparse.close()
    do { _ = try MiniAppArchive.read(url); fatalError("oversized document") } catch MiniAppArchive.Failure.tooLarge {}
    func archive(_ sizes:[Int]) throws -> Data {
        var files = [MiniAppArchive.File(path:"index.html",data:Data())]
        for (i,size) in sizes.enumerated() {
            files.append(.init(path:".data/n\(i).json",data:Data(repeating:49,count:size)))
        }
        let encoded = try JSONEncoder().encode(files)
        return Data(#"{"format":"fishpocket.miniapp","version":1,"files":"#.utf8) + encoded + Data("}".utf8)
    }
    for sizes in [[mib+1], Array(repeating:mib,count:8)+[1], Array(repeating:1,count:257)] {
        do { _ = try MiniAppArchive.read(archive(sizes)); fatalError("archive quota") } catch MiniAppArchive.Failure.tooLarge {}
    }
    try archive([mib]).write(to:url)
    let valid = try MiniAppArchive.read(url)
    precondition(valid.includesData)
    let invalid = MiniAppArchive.Contents(id:"bad",name:nil,files:valid.files + [.init(path:".data/big.json",data:Data(count:mib+1))])
    do { try MiniAppArchive.install(invalid,into:base); fatalError("install quota") } catch MiniAppArchive.Failure.tooLarge {}
}

@MainActor
func testPipe(_ base: URL) async throws {
    let profiles = KeychainProfiles(vault:MockVault(),directory:base.appending(path:"pipe"))
    let stored = try await profiles.storeProfile(["key":"mock","address":"https://test.invalid/hold","model":"demo"])
    let profile = try await profiles.resolve(stored.required("profileId")).0
    let gateway = ModelGateway()
    gateway.testProtocol = StreamFixture.self
    let pipe = AgentModelPipe(profiles:profiles,gateway:gateway,lifetime:.seconds(2))
    func pair() throws -> FileHandle {
        var fds:[Int32] = [-1,-1]
        guard socketpair(AF_UNIX,SOCK_STREAM,0,&fds) == 0 else { throw LabError.unavailable }
        pipe.connect(FileHandle(fileDescriptor:fds[0],closeOnDealloc:true))
        return FileHandle(fileDescriptor:fds[1],closeOnDealloc:true)
    }
    var peer = try pair()
    var input = Data()
    let ticket = UUID().uuidString
    func request(_ id: String, cancel: Bool = false) throws -> Data {
        let message: JSON = ["id":.string(id),"ticket":.string(ticket),"body":"{}","cancel":.bool(cancel)]
        return try JSONEncoder().encode(message) + Data([10])
    }
    func expect(_ id: String, error: Bool = true) async throws {
        for _ in 0..<300 {
            if let end = input.firstIndex(of:10) {
                let frame = try JSON.parse(input.prefix(upTo:end))
                input.removeSubrange(...end)
                precondition(frame["id"].string == id && frame["error"].bool == error)
                if !error { precondition(frame["dataB64"].string?.isEmpty == false) }
                return
            }
            var bytes = [UInt8](repeating:0,count:4096)
            let n = recv(peer.fileDescriptor,&bytes,bytes.count,MSG_DONTWAIT)
            if n > 0 { input.append(contentsOf:bytes.prefix(n)) }
            else { try await Task.sleep(for:.milliseconds(10)) }
        }
        fatalError("missing model reply")
    }
    pipe.bind("sid",ticket:ticket,profile:profile,confirmation:nil)
    let inactive = UUID().uuidString
    try peer.write(contentsOf:request(inactive))
    try await expect(inactive)
    _ = try pipe.activate("sid")
    let early = UUID().uuidString
    try peer.write(contentsOf:request(early) + request(early,cancel:true))
    try await expect(early)
    let streaming = UUID().uuidString
    try peer.write(contentsOf:request(streaming))
    try await expect(streaming,error:false)
    pipe.end(ticket)
    try await expect(streaming)
    _ = try pipe.activate("sid")
    let cancelled = UUID().uuidString
    try peer.write(contentsOf:request(cancelled))
    try await expect(cancelled,error:false)
    try peer.write(contentsOf:request(cancelled,cancel:true))
    try await expect(cancelled)
    let expiring = UUID().uuidString
    try peer.write(contentsOf:request(expiring))
    try await expect(expiring,error:false)
    try await expect(expiring)
    let expired = try pipe.activate("sid")
    precondition(expired == nil)
    let denied = UUID().uuidString
    try peer.write(contentsOf:request(denied))
    try await expect(denied)
    try peer.write(contentsOf:Data("partial".utf8))
    try peer.close()
    for _ in 0..<100 where pipe.handle != nil { try await Task.sleep(for:.milliseconds(10)) }
    precondition(pipe.handle == nil)
    peer = try pair()
    // A large line must be discarded through its newline, including a valid
    // JSON tail. The next fragmented requests must arrive in exact FIFO order.
    let flood = Data(repeating:32,count:(8 << 20) + 1) + (try request(UUID().uuidString))
    let writer = peer
    try await Task.detached { try writer.write(contentsOf:flood) }.value
    let ordered = (0..<40).map { _ in UUID().uuidString }
    for id in ordered {
        let bytes = try request(id)
        try peer.write(contentsOf:bytes.prefix(11))
        try peer.write(contentsOf:bytes.dropFirst(11))
    }
    for id in ordered { try await expect(id) }
    try peer.write(contentsOf:request(denied))
    try await expect(denied)
    try peer.close()
    for _ in 0..<100 where pipe.handle != nil { try await Task.sleep(for:.milliseconds(10)) }
    precondition(pipe.handle == nil)
}
