import Foundation
import WebKit

// Count bytes between empty lines, including across arbitrary network splits.
// A trailing CR may be the first byte of a CRLF pair.
struct EventBudget {
    private var inLine = false
    private var cr = false
    private var count = 0
    private var delimiter = 0
    mutating func consume(_ data: Data) throws {
        for byte in data {
            if byte == 10 && cr {
                cr = false
                if delimiter > 0 { delimiter += 1 }
                continue
            }
            cr = byte == 13
            if cr || byte == 10 {
                if inLine { delimiter = 1 }
                else { count = 0; delimiter = 0 }
                inLine = false
            } else {
                count += delimiter + 1
                delimiter = 0
                guard count <= 1 << 20 else { throw LabError.tooLarge }
                inLine = true
            }
        }
    }
}

@MainActor
final class ModelGateway: NSObject, @preconcurrency URLSessionDataDelegate {
    struct ID: Hashable {
        let taskId, requestId: String
        init(_ body: JSON) throws {
            taskId = try body.required("taskId")
            requestId = try body.required("requestId")
        }
    }
    typealias Reply = @MainActor @Sendable (Any?, String?) -> Void

    @MainActor private final class Call {
        let id: ID
        let attempt: Int
        let wantsStream: Bool
        var forward: (([String:Any]) -> Void)?
        var reply: Reply?
        var task: URLSessionDataTask?
        var timer: Task<Void,Never>?
        var closed = false
        var streaming = false
        var sniff = false
        var buffer = Data()
        var total = 0
        var seq = 0
        var budget = EventBudget()
        init(id: ID, attempt: Int, stream: Bool, reply: @escaping Reply) {
            self.id = id
            self.attempt = attempt
            wantsStream = stream
            self.reply = reply
        }
        func answer(_ value: Any?, error: String? = nil) {
            let send = reply
            reply = nil
            send?(value,error)
        }
    }

    weak var view: WKWebView?
    #if POCKETLAB_HOST_TEST
    var testProtocol: URLProtocol.Type?
    var observe: (([String:Any]) -> Void)?
    #endif
    private var calls: [ID:Call] = [:]
    private var running: [Int:Call] = [:]
    private var connection: URLSession?
    private func session() -> URLSession {
        if let connection { return connection }
        let config = URLSessionConfiguration.ephemeral
        #if POCKETLAB_HOST_TEST
        if let testProtocol { config.protocolClasses = [testProtocol] }
        #endif
        config.urlCache = nil
        config.httpCookieStorage = nil
        config.urlCredentialStorage = nil
        config.timeoutIntervalForRequest = 120
        let session = URLSession(configuration: config, delegate: self, delegateQueue: .main)
        connection = session
        return session
    }

    nonisolated func urlSession(_ session: URLSession, task: URLSessionTask,
                      willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                      completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
        completionHandler(nil)
    }

    static func request(_ input: JSON) async throws -> URLRequest {
        let endpoint: ModelEndpoint
        let secret: Data
        if input.object["profileId"] != nil {
            guard input.object["address"] == nil, input.object["key"] == nil else { throw LabError.invalid }
            let (profile,bytes) = try await KeychainProfiles.shared.resolve(input.required("profileId"))
            endpoint = try ModelEndpoint(profile.address)
            secret = bytes
        } else {
            endpoint = try ModelEndpoint(input.required("address"))
            secret = try ModelEndpoint.secret(input.required("key"))
        }
        try endpoint.validateHTTP(input["confirmedHTTP"].string)
        let body = input["body"]
        let data: Data
        if let raw = body.string { data = Data(raw.utf8) }
        else { data = try JSONEncoder().encode(body) }
        guard data.count <= 3 << 20, try JSONSerialization.jsonObject(with: data) is [String:Any] else {
            throw LabError.invalid
        }
        var request = URLRequest(url: endpoint.url)
        request.httpMethod = "POST"
        request.httpBody = data
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue(input["stream"].bool == true ? "text/event-stream" : "application/json", forHTTPHeaderField: "Accept")
        request.setValue("Bearer " + String(decoding: secret, as: UTF8.self), forHTTPHeaderField: "Authorization")
        return request
    }

    func ask(_ body: JSON, forward: (([String:Any]) -> Void)? = nil, reply: @escaping Reply) throws {
        let id = try ID(body)
        guard calls[id] == nil, calls.count < 12, let attempt = body["attempt"].int, attempt >= 0,
              let stream = body["stream"].bool else { throw LabError.invalid }
        let call = Call(id: id, attempt: attempt, stream: stream, reply: reply)
        call.forward = forward
        calls[id] = call
        Task {
            do {
                let request = try await Self.request(body)
                guard !call.closed else { return }
                let task = session().dataTask(with: request)
                running[task.taskIdentifier] = call
                call.task = task
                task.resume()
            } catch { finish(call, error: "模型请求参数或凭据无效") }
        }
    }

    func cancel(_ input: JSON) throws {
        guard let call = calls[try ID(input)],
              input.object["attempt"] == nil || input["attempt"].int == call.attempt else { return }
        finish(call, error: "请求已取消", notify: false)
    }

    func cancelAll() {
        for call in Array(calls.values) { finish(call, error: "请求已取消", notify: false) }
        connection?.invalidateAndCancel()
        connection = nil
    }

    private func find(_ task: URLSessionTask) -> Call? {
        guard let call = running[task.taskIdentifier], call.task === task, !call.closed else { return nil }
        return call
    }

    private func emit(_ call: Call, type: String, data: Data = Data(), error: String? = nil) {
        let event: [String:Any] = ["version":1, "type":type, "taskId":call.id.taskId, "requestId":call.id.requestId,
            "attempt":call.attempt, "seq":call.seq, "dataB64":data.base64EncodedString(),
            "code":error == nil ? "" : "model_error", "message":error ?? ""]
        call.seq += 1
        if let forward = call.forward { forward(event); return }
        #if POCKETLAB_HOST_TEST
        if let observe { observe(event); return }
        #endif
        guard let view, BridgeContext.trusted(view.url) else { return }
        view.callAsyncJavaScript("return window.PocketLabTransport && window.PocketLabTransport.receive(event);",
                                 arguments: ["event":event], in: nil, in: .page, completionHandler: nil)
    }

    private func flush(_ call: Call) {
        call.timer?.cancel()
        call.timer = nil
        while !call.buffer.isEmpty {
            let size = min(32 << 10, call.buffer.count)
            emit(call, type: "chunk", data: call.buffer.prefix(size))
            call.buffer.removeFirst(size)
        }
    }

    private func finish(_ call: Call, result: String? = nil, error: String? = nil, notify: Bool = true) {
        guard !call.closed else { return }
        call.closed = true
        calls[call.id] = nil
        call.timer?.cancel()
        if let task = call.task {
            running[task.taskIdentifier] = nil
            task.cancel()
            call.task = nil
        }
        if call.streaming && notify {
            if error == nil { flush(call) }
            emit(call, type: error == nil ? "end" : "error", error: error)
        }
        call.answer(result, error: error)
    }

    private func beginStream(_ call: Call) {
        call.sniff = false
        call.streaming = true
        call.answer("@pocket:streaming")
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                    completionHandler: @escaping @Sendable (URLSession.ResponseDisposition) -> Void) {
        guard let call = find(dataTask), let http = response as? HTTPURLResponse else {
            completionHandler(.cancel)
            return
        }
        let status = http.statusCode
        guard (200...299).contains(status) else {
            if call.wantsStream, call.seq == 0, [400,406,415,422].contains(status) {
                finish(call, result: "@pocket:stream_unsupported")
            } else { finish(call, error: "模型服务 HTTP \(status)") }
            completionHandler(.cancel)
            return
        }
        if http.mimeType == "text/event-stream" { beginStream(call) }
        else { call.sniff = http.mimeType == "text/plain" }
        completionHandler(.allow)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        guard let call = find(dataTask) else { return }
        call.total += data.count
        guard call.total <= 4 << 20 else { return finish(call, error: "模型流超过 4 MiB") }
        call.buffer.append(data)
        var part = data
        if call.sniff {
            let prefix = String(decoding: call.buffer.prefix(8192), as: UTF8.self)
            if prefix.range(of: #"^\uFEFF?\s*(data:|event:|id:|retry:|:)"#, options: .regularExpression) != nil {
                beginStream(call)
                part = call.buffer
            } else if call.total >= 8192 { call.sniff = false }
        }
        guard call.streaming else {
            if call.total > 2 << 20 { finish(call, error: "模型响应超过 2 MiB") }
            return
        }
        do { try call.budget.consume(part) }
        catch { return finish(call, error: "模型事件超过 1 MiB") }
        if call.buffer.count >= 8 << 10 { flush(call) }
        else if call.timer == nil {
            call.timer = Task { [weak self, weak call] in
                do { try await Task.sleep(for: .milliseconds(50)) } catch { return }
                if let call, !call.closed { self?.flush(call) }
            }
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard let call = find(task) else { return }
        if error != nil { finish(call, error: "模型连接中断") }
        else if call.streaming { finish(call) }
        else if let response = String(data: call.buffer, encoding: .utf8) { finish(call, result: response) }
        else { finish(call, error: "模型响应编码错误") }
    }
}
