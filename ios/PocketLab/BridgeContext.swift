import Foundation
import WebKit

@MainActor
final class BridgeContext {
    static let page = Bundle.main.url(forResource: "studio", withExtension: "html", subdirectory: "WebUI")
    static func trusted(_ url: URL?) -> Bool {
        guard let page, let url, url.isFileURL else { return false }
        return url.absoluteString.split(separator:"#", maxSplits:1, omittingEmptySubsequences:false).first
            .map(String.init) == page.absoluteString
    }

    let client: EngineControlClient
    let gateway = ModelGateway()
    let uploads = UploadStore()
    weak var view: WKWebView? { didSet { gateway.view = view } }
    private var tasks: [UUID:Task<Void,Never>] = [:]
    init(_ client: EngineControlClient) { self.client = client }

    func parse(_ message: WKScriptMessage) throws -> JSON {
        guard let view, message.webView === view, Self.trusted(message.frameInfo.request.url),
              Self.trusted(view.url), let body = message.body as? [String:Any],
              JSONSerialization.isValidJSONObject(body) else { throw LabError.invalid }
        return try JSON.parse(JSONSerialization.data(withJSONObject: body))
    }

    func run(_ reply: @escaping @MainActor @Sendable (Any?, String?) -> Void,
             _ action: @escaping @MainActor () async throws -> JSON) {
        guard tasks.count < 48 else { reply(nil,"操作过多"); return }
        let id = UUID()
        tasks[id] = Task {
            defer { tasks[id] = nil }
            do {
                try Task.checkCancellation()
                let result = try await action()
                try Task.checkCancellation()
                reply(result.bridged,nil)
            } catch LabError.status(let code) { reply(nil,"引擎 HTTP \(code)") }
            catch { reply(nil,"操作未完成，请检查参数和引擎状态") }
        }
    }

    func send(_ channel: String, _ request: JSON, event: JSON) async throws {
        try Task.checkCancellation()
        guard let view, Self.trusted(view.url) else { throw LabError.cancelled }
        let payload: JSON = ["channel":.string(channel), "sid":request["sid"], "requestId":request["requestId"], "event":event]
        _ = try await view.callAsyncJavaScript("return window.PocketLabTransport && window.PocketLabTransport.receive(event);",
                                               arguments: ["event":payload.bridged], in: nil, contentWorld: .page)
    }

    func reset() {
        gateway.cancelAll()
        AgentModelPipe.shared.reset()
        for task in tasks.values { task.cancel() }
        uploads.clear()
    }
}

// Only opaque handles cross the bridge. The final PUT streams one file and
// commits it in a single engine transaction, even for a multi-message upload.
@MainActor
final class UploadStore {
    private struct Pending {
        let url: URL
        let id, path: String
        let createParents: Bool
        var size = 0
    }
    private var files: [String:Pending] = [:]

    func clear() {
        for file in files.values { try? FileManager.default.removeItem(at: file.url) }
        files.removeAll()
    }

    func write(_ input: JSON, to client: EngineControlClient) async throws -> JSON {
        let handle = input["uploadId"].string ?? UUID().uuidString
        var file: Pending
        if input["uploadId"].isNull {
            guard files.count < 4 else { throw LabError.tooLarge }
            file = Pending(url: FileManager.default.temporaryDirectory.appendingPathComponent(handle),
                           id: try input.required("projectId"), path: try input.required("path"),
                           createParents: input["createParents"].bool == true)
            guard FileManager.default.createFile(atPath: file.url.path, contents: nil, attributes: [.posixPermissions:0o600])
            else { throw LabError.unavailable }
        } else {
            guard let found = files.removeValue(forKey: handle) else { throw LabError.invalid }
            file = found
        }
        defer { if files[handle] == nil { try? FileManager.default.removeItem(at: file.url) } }
        if input["abort"].bool == true { return ["ok":true] }
        guard input["offset"].int ?? 0 == file.size else { throw LabError.invalid }
        let data: Data
        if let raw = input["dataB64"].string, let decoded = Data(base64Encoded: raw) { data = decoded }
        else if let text = input["content"].string { data = Data(text.utf8) }
        else { throw LabError.invalid }
        file.size += data.count
        guard data.count <= 1 << 20, file.size <= 64 << 20 else { throw LabError.tooLarge }
        do {
            let writer = try FileHandle(forWritingTo: file.url)
            defer { try? writer.close() }
            _ = try writer.seekToEnd()
            try writer.write(contentsOf: data)
        }
        if input["final"].bool == false {
            files[handle] = file
            return ["uploadId":.string(handle),"offset":.number(Double(file.size))]
        }
        return try await client.write(file.id, path: file.path, file: file.url, createParents: file.createParents)
    }
}
