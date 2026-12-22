import Foundation
import WebKit

@MainActor
final class MiniAppSDK: NSObject, WKScriptMessageHandlerWithReply {
    let app: MiniApp
    let host: String
    init(app: MiniApp, host: String) { self.app = app; self.host = host }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping @MainActor @Sendable (Any?, String?) -> Void) {
        guard message.frameInfo.isMainFrame, let url = message.frameInfo.request.url,
              url.scheme == "pocketapp", url.host == host, url.port == nil, url.user == nil, url.password == nil,
              message.webView?.url?.host == host, message.webView?.url?.scheme == "pocketapp",
              let body = message.body as? String, body.utf8.count <= (1 << 20) + 1024 else {
            replyHandler(nil,"无访问权限")
            return
        }
        Task {
            do {
                let input = try JSON.parse(Data(body.utf8))
                if input["method"].string == "background" {
                    replyHandler(try MiniAppBackground.script(app), nil)
                } else {
                    let value = try await MiniAppData.shared.perform(input, app: app)
                    replyHandler(value.bridged,nil)
                }
            } catch { replyHandler(nil,"应用数据访问失败") }
        }
    }
}
