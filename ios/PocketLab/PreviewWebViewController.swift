import UIKit
import WebKit

@MainActor
final class PreviewWebViewController: UIViewController, WKNavigationDelegate, WKUIDelegate {
    let session: PreviewSession
    private let server: MiniAppServer
    private let web: WKWebView

    init(session: PreviewSession, client: EngineControlClient, app: MiniApp? = nil) {
        self.session = session
        server = MiniAppServer(host:session.previewId,client:client,app:app)
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        config.setURLSchemeHandler(server, forURLScheme:"pocketapp")
        if let app {
            config.userContentController.addScriptMessageHandler(MiniAppSDK(app:app, host:session.previewId),
                                                                 contentWorld:.page, name:"miniData")
        }
        web = WKWebView(frame:.zero, configuration:config)
        super.init(nibName:nil, bundle:nil)
        web.navigationDelegate = self
        web.uiDelegate = self
    }

    required init?(coder: NSCoder) { nil }
    override func loadView() { view = web }

    func start(entry: String?) throws {
        var parts = URLComponents()
        if let port = session.devPort {
            parts.scheme = "http"
            parts.host = "127.0.0.1"
            parts.port = port
            parts.path = "/"
        } else {
            parts.scheme = "pocketapp"
            parts.host = session.previewId
            parts.path = "/" + (entry ?? "")
        }
        guard let url = parts.url, allowed(url) else { throw LabError.invalid }
        web.load(URLRequest(url:url))
    }

    func stop() {
        web.stopLoading()
        server.stop()
        web.configuration.userContentController.removeScriptMessageHandler(forName:"miniData",contentWorld:.page)
        willMove(toParent:nil)
        view.removeFromSuperview()
        removeFromParent()
    }

    private func allowed(_ url: URL?) -> Bool {
        guard let url, url.user == nil, url.password == nil else { return false }
        if let port = session.devPort {
            return url.scheme == "http" && url.host == "127.0.0.1" && url.port == port
        }
        return url.scheme == "pocketapp" && url.host == session.previewId && url.port == nil
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void) {
        guard action.targetFrame?.isMainFrame == true, allowed(action.request.url) else {
            decisionHandler(.cancel)
            return
        }
        guard session.devPort != nil else { decisionHandler(.allow); return }
        Task {
            let valid = try? await server.client.validateDeveloperPreview(session.previewId)
            decisionHandler(valid == true && parent != nil ? .allow : .cancel)
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse,
                 decisionHandler: @escaping @MainActor @Sendable (WKNavigationResponsePolicy) -> Void) {
        decisionHandler(response.isForMainFrame && allowed(response.response.url) ? .allow : .cancel)
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? { nil }
}
