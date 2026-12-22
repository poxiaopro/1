import CryptoKit
import Foundation
import Combine
import Security
import os
#if !POCKETLAB_HOST_TEST
import NodeMobile
#endif

final class NoRedirect: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest,
                    completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

#if !POCKETLAB_HOST_TEST
@MainActor
final class NodeEngine: ObservableObject {
    static let shared = NodeEngine()
    private init() {}

    private struct Listener: Decodable {
        let mac: Data
        let port: Int
        let startedAt: Int64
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
    private(set) var client: EngineControlClient?
    private let watchdog = MemoryWatchdog()
    @Published private(set) var readyForUI = false
    private var lastProbeError = ""
    private static let logger = Logger(subsystem: "dev.pocketlab.app", category: "engine")

    private enum ProbeError: LocalizedError {
        case invalidListener
        case healthMismatch(String)
        var errorDescription: String? {
            switch self {
            case .invalidListener: return "engine.json HMAC/端口校验失败"
            case .healthMismatch(let detail): return "health 校验失败(\(detail))"
            }
        }
    }

    private func readDiag() -> String {
        let url = EnginePaths.real(EnginePaths.shared + "/engine-diag.txt")
        guard let text = try? String(contentsOf: url, encoding: .utf8) else { return "无 diag" }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? "空 diag" : String(trimmed.prefix(240))
    }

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
            try? FileManager.default.removeItem(at: EnginePaths.real(EnginePaths.shared + "/engine-diag.txt"))
            try EngineCredential.install()
        } catch {
            status = "无法准备本地工作区"
            return
        }
        // Foundation keeps its real HOME and TMPDIR. The Worker gets the virtual pair.
        guard setenv("ZCODE_RUNTIME_PLATFORM", "ios", 1) == 0,
              setenv("ZCODE_DATA_BASE_DIR", EnginePaths.home + "/.zcode", 1) == 0,
              setenv("DSH_IOS_HOME", EnginePaths.home, 1) == 0,
              setenv("DSH_IOS_DATA", EnginePaths.shared, 1) == 0,
              setenv("ZCODE_CREDENTIAL_SECRET_FILE", EngineCredential.file, 1) == 0,
              setenv("POCKETLAB_ENGINE_TOKEN", token, 1) == 0 else {
            status = "无法初始化引擎环境"
            return
        }
        // Allocate the socket pair only after the other environment writes succeed.
        do { try AgentModelPipe.shared.install() }
        catch { status = "无法初始化模型通道"; return }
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
        Task { try? await KeychainProfiles.shared.prepare() }
        Task { await poll(token: token) }
    }

    func restart() { restart(reason: "manual") }

    private func restart(reason: String) {
        guard generation > 0, !exited, waitingForNewerThan < generation else { return }
        do {
            try watchdog.request(generation: generation, reason: reason)
            waitingForNewerThan = generation
            waitingSince = Date()
            healthy = false
            canRestart = false
            status = "引擎正在重启…"
        } catch { status = "重启请求写入失败" }
    }

    private func probe(token: String) async throws -> EngineHealth? {
        let decoder = JSONDecoder()
        if pinnedPort == nil {
            let listener = try decoder.decode(Listener.self, from: Data(contentsOf: EnginePaths.state))
            let message = Data("PocketLab:\(listener.port):\(listener.startedAt)".utf8)
            guard (1...65535).contains(listener.port),
                  HMAC<SHA256>.isValidAuthenticationCode(listener.mac, authenticating: message,
                      using: SymmetricKey(data: Data(token.utf8))) else { throw ProbeError.invalidListener }
            pinnedPort = listener.port
        }
        guard let port = pinnedPort else { return nil }
        if client == nil {
            client = EngineControlClient(pinnedPort: port, authorization: "Bearer " + token)
        }
        guard let result = try await client?.health() else { return nil }
        guard result.ok, result.port == port, result.generation > waitingForNewerThan, result.generation >= generation,
              result.workspaceRoot == EnginePaths.workspaces else {
            throw ProbeError.healthMismatch("ok=\(result.ok) p=\(result.port)/\(port) g=\(result.generation)/\(waitingForNewerThan) ws=\(result.workspaceRoot)")
        }
        return result
    }

    private func describe(_ error: Error) -> String {
        switch error {
        case LabError.status(let code): return "HTTP \(code)"
        case let urlError as URLError: return "URLError(\(urlError.code.rawValue))"
        default: return String(describing: error).prefix(120).description
        }
    }

    private func poll(token: String) async {
        var lastLogged = ""
        while !exited {
            var result: EngineHealth?
            do {
                result = try await probe(token: token)
                lastProbeError = ""
            } catch {
                lastProbeError = describe(error)
                let diag = readDiag()
                let line = "probe fail: \(lastProbeError) | \(diag)"
                if line != lastLogged {
                    lastLogged = line
                    Self.logger.error("\(line, privacy: .public)")
                }
            }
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
                if !readyForUI, let client {
                    do {
                        if FileManager.default.fileExists(atPath: EnginePaths.legacy.path) {
                            _ = try await client.migrateLegacy()
                        }
                        readyForUI = true
                    } catch { status = "旧项目迁移失败，已保留原件，正在重试…" }
                }
            } else if Date().timeIntervalSince(waitingSince) >= 20 {
                healthy = false
                let diag = readDiag()
                status = "引擎响应超时 · \(lastProbeError.isEmpty ? "无响应" : lastProbeError) · \(diag)"
                canRestart = generation > waitingForNewerThan
            } else if healthy {
                healthy = false
                status = "正在重新连接…"
            }
            if generation > waitingForNewerThan, let reason = watchdog.sample(connected: result != nil) {
                restart(reason: reason)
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
#endif
