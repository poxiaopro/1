import Foundation
import WebKit
import JavaScriptCore
import UniformTypeIdentifiers

// Adapted from Fish Pocket. Each handler is bound to exactly one preview
// or to the version returned by the authenticated publication service.
@MainActor
final class MiniAppServer: NSObject, WKURLSchemeHandler {
    let host: String
    let client: EngineControlClient
    let app: MiniApp?
    private var jobs: [ObjectIdentifier:Task<Void,Never>] = [:]

    init(host: String, client: EngineControlClient, app: MiniApp?) {
        self.host = host
        self.client = client
        self.app = app
    }

    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        let key = ObjectIdentifier(task)
        jobs[key] = Task {
            defer { jobs[key] = nil }
            do {
                try Task.checkCancellation()
                let request = task.request
                guard let url = request.url, url.scheme == "pocketapp", url.host == host, url.user == nil,
                      url.password == nil, url.port == nil, ["GET","HEAD"].contains(request.httpMethod ?? "") else {
                    throw LabError.invalid
                }
                let path = String(url.path(percentEncoded:false).dropFirst())
                guard path.isEmpty || (!path.hasPrefix(".") && MiniAppArchive.validPath(path)) else { throw LabError.invalid }
                let head = request.httpMethod == "HEAD"
                if let app {
                    let (type, data) = try await Self.resource(app, path: path, module: url.query == "module")
                    try Task.checkCancellation()
                    try respond(task, url, 200, ["Content-Type":type,"Content-Length":String(data.count)])
                    if !head { task.didReceive(data) }
                } else {
                    let stream = try await client.previewFile(host, path: path,
                        range: request.value(forHTTPHeaderField:"Range"), head: head)
                    defer { stream.bytes.task.cancel() }
                    var headers: [String:String] = [:]
                    for name in ["Content-Type","Content-Length","Content-Range","Accept-Ranges"] {
                        headers[name] = stream.response.value(forHTTPHeaderField: name)
                    }
                    try Task.checkCancellation()
                    try respond(task,url,stream.response.statusCode,headers)
                    var buffer = Data()
                    for try await byte in stream.bytes {
                        buffer.append(byte)
                        if buffer.count >= 65536 {
                            try Task.checkCancellation()
                            task.didReceive(buffer)
                            buffer.removeAll(keepingCapacity:true)
                        }
                    }
                    try Task.checkCancellation()
                    if !buffer.isEmpty { task.didReceive(buffer) }
                }
                try Task.checkCancellation()
                task.didFinish()
            } catch {
                if !Task.isCancelled { task.didFailWithError(URLError(.cannotLoadFromNetwork)) }
            }
        }
    }

    func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {
        jobs.removeValue(forKey: ObjectIdentifier(task))?.cancel()
    }

    func stop() {
        for job in jobs.values { job.cancel() }
        jobs.removeAll()
    }

    private func respond(_ task: WKURLSchemeTask, _ url: URL, _ status: Int, _ fields: [String:String]) throws {
        var headers = fields
        headers["Cache-Control"] = "no-store"
        headers["X-Content-Type-Options"] = "nosniff"
        headers["Content-Security-Policy"] = "frame-src 'none'; object-src 'none'; base-uri 'self'"
        guard let response = HTTPURLResponse(url: url, statusCode: status, httpVersion:"HTTP/1.1", headerFields:headers)
        else { throw LabError.invalid }
        task.didReceive(response)
    }

    nonisolated static func jsString(_ value: String) -> String {
        String(decoding: (try? JSONEncoder().encode(value)) ?? Data("null".utf8), as: UTF8.self)
    }

    private nonisolated static func resource(_ app: MiniApp, path: String, module: Bool) async throws -> (String, Data) {
        func js(_ text: String) -> (String,Data) { ("text/javascript; charset=utf-8",Data(text.utf8)) }
        func page(_ html: String) -> (String,Data) {
            let extras = """
            <script type="importmap">{"imports":{"react":"/__runtime/miniapp-react.js","react-dom":"/__runtime/miniapp-react-dom.js","react-dom/client":"/__runtime/miniapp-react-dom-client.js","react/jsx-runtime":"/__runtime/miniapp-jsx-runtime.js","react/jsx-dev-runtime":"/__runtime/miniapp-jsx-runtime.js"}}</script>
            <script src="/__runtime/miniapp-sdk.js"></script>
            """
            if let range = html.range(of:"<head\\b[^>]*>",options:[.caseInsensitive,.regularExpression]) {
                return ("text/html; charset=utf-8",Data(html.replacingCharacters(in: range, with: String(html[range]) + extras).utf8))
            }
            return ("text/html; charset=utf-8",Data((extras + html).utf8))
        }
        if path.hasPrefix("__runtime/") {
            let name = String(path.dropFirst("__runtime/".count))
            guard name.range(of:#"^miniapp-[a-zA-Z0-9-]+\.js$"#,options:.regularExpression) != nil,
                  let url = Bundle.main.url(forResource: String(name.dropLast(3)), withExtension:"js",
                                            subdirectory: name == "miniapp-sdk.js" ? "SDK" : "Runtime")
            else { throw LabError.invalid }
            return ("text/javascript",try Data(contentsOf:url))
        }
        let file = try app.file(path.isEmpty ? app.entry : path)
        let ext = file.pathExtension.lowercased()
        if path.isEmpty, ["js","jsx","tsx","ts"].contains(ext) {
            let spec = jsString("/" + app.entry).replacingOccurrences(of:"<",with:"\\u003c")
            return page("""
            <!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head>
            <body style="margin:0"><div id="root"></div><script type="module">
            import {createElement} from 'react'; import {createRoot} from 'react-dom/client';
            import App from \(spec); createRoot(document.getElementById('root')).render(createElement(App));
            </script></body></html>
            """)
        }
        guard let size = try file.resourceValues(forKeys:[.fileSizeKey]).fileSize, size <= 32 << 20 else {
            throw LabError.tooLarge
        }
        let data = try Data(contentsOf:file, options:.mappedIfSafe)
        let text = { String(decoding:data, as:UTF8.self) }
        switch ext {
        case "html","htm": return page(text())
        case "css" where module:
            return js("const s=document.createElement('style');s.textContent=\(jsString(text()));document.head.appendChild(s);export default s.textContent;")
        case "json" where module: return js("export default JSON.parse(\(jsString(text())));")
        case "tsx","jsx","ts","js": return js(MiniAppCompiler.shared.module(text(),file:file.lastPathComponent))
        case "mjs": return js(text())
        default: return (UTType(filenameExtension:ext)?.preferredMIMEType ?? "application/octet-stream",data)
        }
    }
}
final class MiniAppCompiler: @unchecked Sendable {
    static let shared = MiniAppCompiler()

    struct Failure: Error { let message: String }

    private let lock = NSLock()
    private var context: JSContext?

    /// Loads Sucrase ahead of the first app: parsing it takes a moment the user would see.
    func warmUp() {
        DispatchQueue.global(qos: .utility).async { [self] in
            lock.lock()
            defer { lock.unlock() }
            if context == nil { _ = load() }
        }
    }

    /// The module WebKit runs for `source`: compiled, or one that throws the compiler's error, so
    /// the page reports it as any other.
    func module(_ source: String, file: String) -> String {
        switch compile(source, file: file) {
        case .success(let code): return code
        case .failure(let error):
            return "throw new SyntaxError(\(MiniAppServer.jsString("\(file): \(error.message)")));"
        }
    }

    func compile(_ source: String, file: String) -> Result<String, Failure> {
        lock.lock()
        defer { lock.unlock() }
        guard let context = context ?? load() else { return .failure(Failure(message: "compiler unavailable")) }
        let ext = (file as NSString).pathExtension.lowercased()
        let transforms = (ext == "ts" || ext == "tsx" ? ["jsx", "typescript"] : ["jsx"])
        let options: [String: Any] = ["transforms": transforms, "jsxRuntime": "automatic", "production": true, "filePath": file]
        context.exception = nil
        let result = context.objectForKeyedSubscript("sucrase")?.objectForKeyedSubscript("transform")?.call(withArguments: [source, options])
        if let exception = context.exception {
            context.exception = nil
            return .failure(Failure(message: exception.toString()))
        }
        guard let code = result?.objectForKeyedSubscript("code")?.toString() else { return .failure(Failure(message: "no output")) }
        return .success(Self.markAssetImports(code))
    }

    private func load() -> JSContext? {
        guard let url = Bundle.main.url(forResource: "miniapp-sucrase", withExtension: "js", subdirectory: "Runtime"),
              let script = try? String(contentsOf: url, encoding: .utf8), let context = JSContext() else { return nil }
        context.evaluateScript(script)
        guard context.exception == nil else { return nil }
        self.context = context
        return context
    }

    /// Relative `.css` and `.json` imports become modules the server writes (`?module`).
    static func markAssetImports(_ code: String) -> String {
        let pattern = #"((?:\bfrom|\bimport)\s*)(["'])(\.{1,2}/[^"'?]+\.(?:css|json))\2"#
        guard let regex = try? NSRegularExpression(pattern: pattern) else { return code }
        return regex.stringByReplacingMatches(in: code, range: NSRange(code.startIndex..., in: code), withTemplate: "$1$2$3?module$2")
    }
}
