import CryptoKit
import Foundation
import Combine
import Security
import NodeMobile

private final class NoRedirect: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest,
                    completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

@MainActor
final class NodeEngine: ObservableObject {
    static let shared = NodeEngine()
    private init() {}

    private struct Listener: Decodable {
        let mac: Data
        let port: Int
        let startedAt: Int64
    }

    private struct Health: Decodable {
        let ok, jitless, dshRootReady, dshGitReady: Bool
        let nodeVersion, workspaceRoot: String
        let port, generation: Int
    }

    @Published private(set) var status = "正在启动本地引擎…"
    @Published private(set) var healthy = false
    @Published private(set) var canRestart = false
    private var started = false
    private var exited = false
    private var pinnedPort: Int?
    private var generation = 0
    private var waitingForNewerThan = 0
    private var waitingSince = Date()
    private let session = URLSession(configuration: .ephemeral, delegate: NoRedirect(), delegateQueue: nil)

    func start() {
        guard !started else { return }
        started = true
        var bytes = [UInt8](repeating: 0, count: 32)
        guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else {
            status = "无法生成本机凭据"
            return
        }
        let token = bytes.map { String(format: "%02x", $0) }.joined()
        do {
            try EnginePaths.install()
            try EngineCredential.install()
        } catch {
            status = "无法准备本地工作区"
            return
        }
        // Foundation keeps its real HOME and TMPDIR. The Worker gets the virtual pair.
        guard setenv("DSH_IOS_HOME", EnginePaths.home, 1) == 0,
              setenv("DSH_IOS_DATA", EnginePaths.shared, 1) == 0,
              setenv("ZCODE_CREDENTIAL_SECRET_FILE", EngineCredential.file, 1) == 0,
              setenv("POCKETLAB_ENGINE_TOKEN", token, 1) == 0 else {
            status = "无法初始化引擎环境"
            return
        }
        let arguments = ["node", "--max-old-space-size=256", "--max-semi-space-size=4",
                         "--expose-internals", EnginePaths.script]
        let thread = Thread {
            let code = NodeEngine.runNode(arguments)
            Task { @MainActor in
                let engine = NodeEngine.shared
                engine.exited = true
                engine.canRestart = false
                engine.healthy = false
                engine.status = "Node 已退出（\(code)），请重新打开应用"
            }
        }
        thread.name = "PocketLab.Node"
        thread.stackSize = 16 * 1024 * 1024
        thread.start()
        waitingSince = Date()
        Task { await poll(token: token) }
    }

    func restart() {
        guard canRestart else { return }
        do {
            let data = try JSONEncoder().encode(["action": "restart"])
            try data.write(to: EnginePaths.recovery, options: .atomic)
            waitingForNewerThan = generation
            waitingSince = Date()
            healthy = false
            canRestart = false
            status = "引擎正在重启…"
        } catch { status = "重启请求写入失败" }
    }

    private func probe(token: String) async throws -> Health? {
        let decoder = JSONDecoder()
        if pinnedPort == nil {
            let listener = try decoder.decode(Listener.self, from: Data(contentsOf: EnginePaths.state))
            let message = Data("PocketLab:\(listener.port):\(listener.startedAt)".utf8)
            guard (1...65535).contains(listener.port),
                  HMAC<SHA256>.isValidAuthenticationCode(listener.mac, authenticating: message,
                      using: SymmetricKey(data: Data(token.utf8))) else { return nil }
            pinnedPort = listener.port
        }
        guard let port = pinnedPort,
              let url = URL(string: "http://127.0.0.1:\(port)/v1/engine/health") else { return nil }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 2)
        request.setValue("Bearer " + token, forHTTPHeaderField: "Authorization")
        let (data, response) = try await session.data(for: request)
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { return nil }
        let result = try decoder.decode(Health.self, from: data)
        guard result.ok, result.port == port, result.generation > waitingForNewerThan, result.generation >= generation,
              result.workspaceRoot == EnginePaths.workspaces else { return nil }
        return result
    }

    private func poll(token: String) async {
        while !exited {
            let result = try? await probe(token: token)
            if exited { return }
            if let result, result.generation > waitingForNewerThan {
                generation = result.generation
                healthy = result.dshRootReady && result.dshGitReady && result.jitless && result.nodeVersion == "24.24.0"
                let state = healthy ? "就绪" : "检查 " + [
                    result.dshRootReady ? "" : "DshRoot",
                    result.dshGitReady ? "" : "Git",
                    result.jitless ? "" : "JIT",
                    result.nodeVersion == "24.24.0" ? "" : "版本"
                ].filter { !$0.isEmpty }.joined(separator: " · ")
                status = "Node \(result.nodeVersion) · #\(generation) · \(state)"
                waitingSince = Date()
                canRestart = true
            } else if Date().timeIntervalSince(waitingSince) >= 20 {
                healthy = false
                status = "引擎响应超时"
                canRestart = true
            } else if healthy {
                healthy = false
                status = "正在重新连接…"
            }
            try? await Task.sleep(for: .milliseconds(result == nil ? 250 : 2000))
        }
    }

    // libuv needs writable, contiguous argv storage for the lifetime of Node.
    private nonisolated static func runNode(_ arguments: [String]) -> Int32 {
        // The process cwd may be outside the view.
        guard dsh_root_enter(EnginePaths.home) == 0 else { return -1 }
        defer { dsh_root_leave() }
        var storage = arguments.flatMap { Array($0.utf8CString) }
        return storage.withUnsafeMutableBufferPointer { buffer in
            var cursor = buffer.baseAddress!
            var argv: [UnsafeMutablePointer<CChar>?] = []
            for argument in arguments {
                argv.append(cursor)
                cursor += argument.utf8.count + 1
            }
            argv.append(nil)
            return argv.withUnsafeMutableBufferPointer { node_start(Int32(arguments.count), $0.baseAddress) }
        }
    }
}
