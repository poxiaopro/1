import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

struct Problem: LocalizedError {
    let message: String
    init(_ text: String) { message = text }
    var errorDescription: String? { message }
}

struct Workspace {
    let root: URL
    var file: URL { root.appendingPathComponent("index.html") }

    func read() throws -> String {
        guard FileManager.default.fileExists(atPath: file.path) else { return "" }
        return try String(contentsOf: file, encoding: .utf8)
    }

    func commit(_ html: String) throws {
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        try Data(html.utf8).write(to: file, options: .atomic)
    }
}

struct Step: Decodable {
    let request: String?
    let html: String?
    let log: [String]?
    let summary: String?
    let error: String?
}

func payload(_ object: Any) throws -> String {
    String(decoding: try JSONSerialization.data(withJSONObject: object), as: UTF8.self)
}

func modelRequest(_ address: String, key: String, body: String) throws -> URLRequest {
    guard let url = URL(string: address), url.scheme == "https", url.host != nil,
          url.user == nil, url.password == nil, url.fragment == nil, url.query == nil,
          !key.isEmpty, key.rangeOfCharacter(from: .newlines) == nil else {
        throw Problem("请填写完整的 HTTPS 接口地址和 API Key")
    }
    var request = URLRequest(url: url, timeoutInterval: 120)
    request.httpMethod = "POST"
    request.setValue("Bearer " + key, forHTTPHeaderField: "Authorization")
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.httpBody = Data(body.utf8)
    return request
}

final class NoRedirect: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

func ask(_ request: URLRequest) async throws -> String {
    let session = URLSession(configuration: .ephemeral, delegate: NoRedirect(), delegateQueue: nil)
    defer { session.invalidateAndCancel() }
    let (data, response) = try await session.data(for: request)
    guard let http = response as? HTTPURLResponse else { throw Problem("无法识别网络响应") }
    guard (200..<300).contains(http.statusCode) else {
        throw Problem("模型接口返回 HTTP \(http.statusCode)，请检查地址、模型和密钥。")
    }
    guard data.count <= 2_000_000 else { throw Problem("模型回复过大") }
    return String(decoding: data, as: UTF8.self)
}

func sampleReply(_ html: String, first: Bool) throws -> String {
    var message: [String: Any] = ["content": "示例已保存，可以滑动控制方向。"]
    if first {
        let fn = ["name": "write_html", "arguments": try payload(["html": html])]
        message = ["content": "", "tool_calls": [["id": "demo", "type": "function", "function": fn]]]
    }
    return try payload(["choices": [["message": message]]])
}
