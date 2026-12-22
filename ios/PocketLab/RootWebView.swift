import SwiftUI
import WebKit

struct RootWebView: UIViewControllerRepresentable {
    let client: EngineControlClient
    func makeCoordinator() -> Coordinator { Coordinator(client) }

    func makeUIViewController(context: Context) -> UIViewController {
        let owner = UIViewController()
        let coordinator = context.coordinator
        let config = WKWebViewConfiguration()
        let handlers = config.userContentController
        handlers.addScriptMessageHandler(coordinator.studio,contentWorld:.page,name:"studio")
        handlers.addScriptMessageHandler(TerminalBridge(coordinator.context),contentWorld:.page,name:"terminal")
        handlers.addScriptMessageHandler(EngineBridge(coordinator.context),contentWorld:.page,name:"engine")
        let web = WKWebView(frame:.zero,configuration:config)
        web.navigationDelegate = coordinator
        web.scrollView.contentInsetAdjustmentBehavior = .never
        web.scrollView.bounces = false
        owner.view = web
        coordinator.context.view = web
        coordinator.studio.host = owner
        coordinator.load(web)
        return owner
    }

    func updateUIViewController(_ controller: UIViewController, context: Context) {}
    static func dismantleUIViewController(_ controller: UIViewController, coordinator: Coordinator) {
        coordinator.studio.reset()
        guard let web = coordinator.context.view else { return }
        web.navigationDelegate = nil
        for name in ["studio","terminal","engine"] {
            web.configuration.userContentController.removeScriptMessageHandler(forName:name,contentWorld:.page)
        }
    }

    @MainActor
    final class Coordinator: NSObject, WKNavigationDelegate {
        let context: BridgeContext
        let studio: StudioBridge
        init(_ client: EngineControlClient) {
            let context = BridgeContext(client)
            self.context = context
            studio = StudioBridge(context)
        }

        func load(_ view: WKWebView) {
            if let page = BridgeContext.page {
                view.loadFileURL(page,allowingReadAccessTo:page.deletingLastPathComponent())
            }
        }

        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                     decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void) {
            decisionHandler(action.targetFrame?.isMainFrame == true && BridgeContext.trusted(action.request.url) ? .allow : .cancel)
        }

        func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
            studio.reset()
        }

        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
            studio.reset()
            load(webView)
        }
    }
}
