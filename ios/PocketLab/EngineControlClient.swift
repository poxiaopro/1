import Foundation

struct EngineHealth: Decodable {
    let ok, jitless, dshRootReady, dshGitReady: Bool
    let nodeVersion, workspaceRoot: String
    let port, generation: Int
}

struct PreviewSession: Codable {
    let previewId: String
    let snapshotId: String?
    let url: String
    let devPort: Int?
}

struct ExportedFile: Decodable {
    enum Format: String, Codable { case html, zip }
    let exportId: String
    let format: Format
    let size: Int
    let path: String

    func localURL() throws -> URL {
        guard UUID(uuidString: exportId) != nil,
              path == EnginePaths.shared + "/exports/" + exportId + "." + format.rawValue else { throw LabError.invalid }
        let url = EnginePaths.real(path)
        try EnginePaths.verify(url, under: EnginePaths.real(EnginePaths.shared), size: size)
        return url
    }
}

enum EventFormat: String {
    case sse = "text/event-stream"
    case ndjson = "application/x-ndjson"
}

final class GitCredentialBroker: @unchecked Sendable {
    // The lock covers both decoding and erasure, including concurrent gitRun calls.
    private let lock = NSLock()
    private var credentials: Data?
    init(_ value: JSON) throws {
        guard !value.isNull else { return }
        let origin = try value.required("origin")
        guard let url = URLComponents(string: origin), url.scheme == "https", url.host?.isEmpty == false,
              url.user == nil, url.password == nil, url.query == nil, url.fragment == nil,
              ["","/"].contains(url.path) else { throw LabError.invalid }
        credentials = try JSONEncoder().encode(["origin": origin, "username": value.required("username"),
                                                "password": value.required("password")])
    }

    private func erase() {
        guard let range = credentials?.indices else { return }
        credentials?.resetBytes(in: range)
        #if POCKETLAB_HOST_TEST
        precondition(credentials!.allSatisfy { $0 == 0 })
        #endif
        credentials = nil
    }

    func take() throws -> JSON? {
        try lock.withLock {
            guard credentials != nil else { return nil }
            defer { erase() }
            return try JSON.parse(credentials!)
        }
    }

    deinit { erase() }
}

final class EngineControlClient: Sendable {
    private let port: Int
    private let authorization: String
    private let session: URLSession
    private let workspaces = "/v1/workspaces"
    private let terminals = "/v1/terminal/sessions"
    private let agents = "/v1/agent/sessions"
    private let previews = "/v1/previews"
    private let apps = "/v1/miniapps"

    init(pinnedPort: Int, authorization: String) {
        port = pinnedPort
        self.authorization = authorization
        let config = URLSessionConfiguration.ephemeral
        config.urlCache = nil
        config.httpCookieStorage = nil
        config.urlCredentialStorage = nil
        config.connectionProxyDictionary = [:]
        config.httpMaximumConnectionsPerHost = 16
        session = URLSession(configuration: config, delegate: NoRedirect(), delegateQueue: nil)
    }

    private func component(_ value: String) throws -> String {
        guard value.range(of: #"^[a-zA-Z0-9_-]{1,160}$"#, options: .regularExpression) != nil else {
            throw LabError.invalid
        }
        return "/" + value
    }

    private func workspace(_ id: String) throws -> String {
        guard id != "migrate-legacy" else { throw LabError.invalid }
        return try workspaces + component(id)
    }

    private func request(_ method: String, _ path: String, query: [String:String] = [:],
                         body: JSON? = nil, timeout: TimeInterval = 120) throws -> URLRequest {
        var parts = URLComponents()
        parts.scheme = "http"
        parts.host = "127.0.0.1"
        parts.port = port
        parts.path = path
        if !query.isEmpty {
            parts.queryItems = query.map { URLQueryItem(name: $0.key, value: $0.value) }
            parts.percentEncodedQuery = parts.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        }
        guard let url = parts.url, url.host == "127.0.0.1", url.port == port else { throw LabError.invalid }
        var r = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: timeout)
        r.httpMethod = method
        r.setValue("127.0.0.1:\(port)", forHTTPHeaderField: "Host")
        r.setValue(authorization, forHTTPHeaderField: "Authorization")
        if let body {
            r.httpBody = try JSONEncoder().encode(body)
            r.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        return r
    }

    private func checked(_ response: URLResponse) throws -> HTTPURLResponse {
        guard let http = response as? HTTPURLResponse, http.url?.host == "127.0.0.1",
              http.url?.port == port else { throw LabError.invalid }
        guard (200...299).contains(http.statusCode) else { throw LabError.status(http.statusCode) }
        return http
    }

    private func json(_ method: String, _ path: String, _ body: JSON? = nil,
                      query: [String:String] = [:], timeout: TimeInterval = 120) async throws -> JSON {
        let (data, response) = try await session.data(for: request(method, path, query: query, body: body, timeout: timeout))
        _ = try checked(response)
        return try JSON.parse(data)
    }

    func health() async throws -> EngineHealth {
        try await json("GET", "/v1/engine/health", timeout: 2).decode(EngineHealth.self)
    }

    func listWorkspaces() async throws -> JSON { try await json("GET", workspaces) }
    func createWorkspace(_ meta: JSON) async throws -> JSON { try await json("POST", workspaces, meta) }
    func getWorkspace(_ id: String) async throws -> JSON { try await json("GET", workspace(id)) }
    func updateWorkspace(_ id: String, meta: JSON) async throws -> JSON {
        guard meta["files"].isNull else { throw LabError.invalid }
        return try await json("PATCH", workspace(id), meta)
    }
    func deleteWorkspace(_ id: String) async throws -> JSON { try await json("DELETE", workspace(id)) }

    func migrateLegacy() async throws -> JSON {
        let result = try await json("POST", "/v1/workspaces/migrate-legacy", [:])
        guard case .array(let ids) = result["projectIds"], ids.allSatisfy({ $0.string != nil }) else {
            throw LabError.invalid
        }
        let file = EnginePaths.legacy
        let fm = FileManager.default
        if fm.fileExists(atPath: file.path) {
            let copy = EnginePaths.real(EnginePaths.shared + "/pocketlab-legacy.json")
            guard fm.contentsEqual(atPath: file.path, andPath: copy.path) else { throw LabError.invalid }
            try fm.moveItem(at: file, to: file.appendingPathExtension("migrated-\(Int(Date().timeIntervalSince1970))"))
            try? fm.removeItem(at: copy)
        }
        return result
    }

    func list(_ id: String, path: String) async throws -> JSON {
        try await json("GET", workspace(id) + "/fs/list", query: ["path":path])
    }
    func stat(_ id: String, path: String) async throws -> JSON {
        try await json("GET", workspace(id) + "/fs/stat", query: ["path":path])
    }
    func mkdir(_ id: String, path: String) async throws -> JSON {
        try await json("POST", workspace(id) + "/fs/mkdir", ["path":.string(path)])
    }
    func move(_ id: String, from: String, to: String) async throws -> JSON {
        try await json("POST", workspace(id) + "/fs/move", ["from":.string(from),"to":.string(to)])
    }
    func delete(_ id: String, path: String, recursive: Bool) async throws -> JSON {
        try await json("POST", workspace(id) + "/fs/delete", ["path":.string(path),"recursive":.bool(recursive)])
    }
    func write(_ id: String, path: String, file: URL, createParents: Bool) async throws -> JSON {
        var q = ["path":path]
        if createParents { q["createParents"] = "true" }
        var r = try request("PUT", workspace(id) + "/fs/write", query: q)
        r.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
        let (data, response) = try await session.upload(for: r, fromFile: file)
        _ = try checked(response)
        return try JSON.parse(data)
    }

    typealias Stream = (bytes: URLSession.AsyncBytes, response: HTTPURLResponse)
    private func binary(_ path: String, query: [String:String] = [:], range: String?, head: Bool) async throws -> Stream {
        var r = try request(head ? "HEAD" : "GET", path, query: query)
        if let range {
            guard range.range(of: #"^bytes=([0-9]+-[0-9]*|-[0-9]+)$"#, options: .regularExpression) != nil else {
                throw LabError.invalid
            }
            r.setValue(range, forHTTPHeaderField: "Range")
        }
        let (bytes, response) = try await session.bytes(for: r)
        return (bytes, try checked(response))
    }
    func read(_ id: String, path: String, range: String?, head: Bool = false) async throws -> Stream {
        try await binary(workspace(id) + "/fs/read", query: ["path":path], range: range, head: head)
    }

    typealias Receiver = @MainActor @Sendable (JSON) async throws -> Void
    private func events(_ path: String, _ body: JSON, _ format: EventFormat, receive: Receiver) async throws -> JSON {
        var r = try request("POST", path, body: body, timeout: 600)
        r.setValue(format.rawValue, forHTTPHeaderField: "Accept")
        let (bytes, response) = try await session.bytes(for: r)
        defer { bytes.task.cancel() }
        guard try checked(response).mimeType == format.rawValue else { throw LabError.invalid }
        var last: JSON = .null
        for try await line in bytes.lines {
            try Task.checkCancellation()
            let raw = format == .sse ? String(line.dropFirst(5)) : line
            if line.isEmpty || (format == .sse && !line.hasPrefix("data:")) { continue }
            guard raw.utf8.count <= 8 << 20 else { throw LabError.tooLarge }
            last = try JSON.parse(Data(raw.utf8))
            try await receive(last)
            if last["type"].string == "error" { throw LabError.status(last["status"].int ?? 500) }
        }
        return last
    }

    func listTerminals() async throws -> JSON { try await json("GET", terminals) }
    func createTerminal(projectId: String, cwd: String, env: [String:String]) async throws -> JSON {
        try await json("POST", terminals, ["projectId":.string(projectId),"cwd":.string(cwd),"env":try .encode(env)])
    }
    func runTerminal(_ sid: String, command: String, receive: Receiver) async throws -> JSON {
        try await events(terminals + component(sid) + "/run", ["command":.string(command)], .ndjson, receive: receive)
    }
    func cancelTerminal(_ sid: String) async throws -> JSON { try await json("POST", terminals + component(sid) + "/cancel") }
    func closeTerminal(_ sid: String) async throws -> JSON { try await json("DELETE", terminals + component(sid)) }

    func gitRun(_ id: String, args: [String], stdin: String, broker: GitCredentialBroker) async throws -> JSON {
        var input: [String:JSON] = ["args":try .encode(args),"stdin":.string(stdin)]
        input["credentials"] = try broker.take()
        var payload = try JSONEncoder().encode(input)
        input.removeAll()
        defer { payload.resetBytes(in: payload.indices) }
        var r = try request("POST", workspace(id) + "/git/run")
        r.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let (data, response) = try await session.upload(for: r, from: payload)
        _ = try checked(response)
        return try JSON.parse(data)
    }

    struct AgentOptions: Codable {
        var projectId: String?
        var profile: JSON?
        var servers: JSON?
        var mode: String?
        var title: String?
    }
    enum Decision: String { case allow, deny }
    enum Connection: String { case connect, disconnect }

    func listAgents(projectId: String?) async throws -> JSON {
        try await json("GET", agents, query: projectId.map { ["projectId": $0] } ?? [:])
    }
    func createAgent(_ options: AgentOptions) async throws -> JSON { try await json("POST", agents, .encode(options)) }
    func getAgent(_ sid: String) async throws -> JSON { try await json("GET", agents + component(sid)) }
    func resumeAgent(_ sid: String, options: AgentOptions) async throws -> JSON {
        try await json("POST", agents + component(sid) + "/resume", .encode(options))
    }
    func deleteAgent(_ sid: String) async throws -> JSON { try await json("DELETE", agents + component(sid)) }
    func turn(_ sid: String, prompt: String, format: EventFormat, receive: Receiver) async throws -> JSON {
        try await events(agents + component(sid) + "/turn", ["prompt":.string(prompt)], format, receive: receive)
    }
    func permission(_ sid: String, requestId: String, decision: Decision) async throws -> JSON {
        try await json("POST", agents + component(sid) + "/permission",
                       ["requestId":.string(requestId),"decision":.string(decision.rawValue)])
    }
    func cancelAgent(_ sid: String) async throws -> JSON { try await json("POST", agents + component(sid) + "/cancel") }
    func subagents(_ sid: String) async throws -> JSON { try await json("GET", agents + component(sid) + "/subagents") }
    func skills(_ projectId: String) async throws -> JSON {
        try await json("GET", "/v1/agent/skills", query: ["projectId":projectId])
    }
    func mcp(_ sid: String) async throws -> JSON { try await json("GET", "/v1/agent/mcp", query: ["sid":sid]) }
    func mcp(_ sid: String, name: String, action: Connection) async throws -> JSON {
        try await json("POST", "/v1/agent/mcp", ["sid":.string(sid),"name":.string(name),"action":.string(action.rawValue)])
    }

    struct PreviewOptions: Codable {
        let projectId: String
        var entry, snapshotId, mode: String?
        var devPort: Int?
    }
    func openPreview(_ options: PreviewOptions) async throws -> PreviewSession {
        if let devPort = options.devPort, !(1...65535).contains(devPort) { throw LabError.invalid }
        let session = try await json("POST", previews, .encode(options)).decode(PreviewSession.self)
        guard UUID(uuidString: session.previewId) != nil, session.url == previews + "/" + session.previewId + "/",
              options.devPort == session.devPort, session.devPort != port else { throw LabError.invalid }
        return session
    }
    func previewFile(_ id: String, path: String, range: String?, head: Bool) async throws -> Stream {
        try await binary(previews + component(id) + "/" + path, range: range, head: head)
    }
    func validateDeveloperPreview(_ id: String) async throws -> Bool {
        let (_, response) = try await session.data(for: request("HEAD", previews + component(id) + "/", timeout: 2))
        return try checked(response).statusCode == 204
    }
    func closePreview(_ id: String) async throws -> JSON { try await json("DELETE", previews + component(id)) }
    func history(_ id: String, snapshotId: String, restore: Bool) async throws -> JSON {
        let action = restore ? "restore" : "diff"
        return try await json("POST", workspace(id) + "/snapshots/" + action, ["snapshotId":.string(snapshotId)])
    }
    func snapshot(_ id: String) async throws -> JSON { try await json("POST", workspace(id) + "/snapshots") }
    func export(projectId: String, entry: String?, snapshotId: String?, miniappId: String? = nil, format: ExportedFile.Format) async throws -> URL {
        var values: [String:JSON] = ["projectId":.string(projectId),"format":.string(format.rawValue)]
        values["entry"] = entry.map(JSON.string)
        values["snapshotId"] = snapshotId.map(JSON.string)
        values["miniappId"] = miniappId.map(JSON.string)
        return try await json("POST", "/v1/exports", .object(values)).decode(ExportedFile.self).localURL()
    }

    struct Publication: Codable {
        var id, projectId, name, entry, snapshotId: String?
    }
    func miniapps() async throws -> JSON { try await json("GET", apps) }
    func miniapp(_ id: String) async throws -> MiniApp { try await json("GET", apps + component(id)).decode(MiniApp.self) }
    func createMiniapp(_ input: Publication) async throws -> MiniApp {
        try await json("POST", apps, .encode(input)).decode(MiniApp.self)
    }
    func publishMiniapp(_ id: String, input: Publication) async throws -> MiniApp {
        try await json("POST", apps + component(id) + "/publish", .encode(input)).decode(MiniApp.self)
    }
    func deleteMiniapp(_ id: String) async throws -> JSON { try await json("DELETE", apps + component(id)) }
}
