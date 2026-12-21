import SwiftUI
import WebKit

struct RootWebView: UIViewRepresentable {
    func makeCoordinator() -> Studio { Studio() }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.userContentController.addScriptMessageHandler(context.coordinator, contentWorld: .page, name: "studio")
        let view = WKWebView(frame: .zero, configuration: config)
        view.navigationDelegate = context.coordinator
        view.scrollView.contentInsetAdjustmentBehavior = .never
        view.scrollView.bounces = false
        if let page = context.coordinator.page {
            view.loadFileURL(page, allowingReadAccessTo: page.deletingLastPathComponent())
        } else {
            view.loadHTMLString("<p>找不到随包工作台，请重新安装。</p>", baseURL: nil)
        }
        return view
    }

    func updateUIView(_ view: WKWebView, context: Context) {}
    static func dismantleUIView(_ view: WKWebView, coordinator: Studio) {
        view.configuration.userContentController.removeScriptMessageHandler(forName: "studio", contentWorld: .page)
    }

    // P1 supports the existing local workspace format. No engine credentials or
    // model profiles cross this boundary. Project previews stay in sandboxed frames.
    @MainActor
    final class Studio: NSObject, WKScriptMessageHandlerWithReply, WKNavigationDelegate {
        let page = Bundle.main.url(forResource: "studio", withExtension: "html", subdirectory: "WebUI")
        private let workspace = URL.libraryDirectory.appending(path: "PocketLab-projects.json")

        private func trusted(_ url: URL?) -> Bool {
            guard let page, let url, url.isFileURL else { return false }
            return url.standardizedFileURL == page.standardizedFileURL
        }

        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                     decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
            let allowed = action.targetFrame?.isMainFrame == false || trusted(action.request.url) ||
                (page == nil && action.request.url?.absoluteString == "about:blank")
            decisionHandler(allowed ? .allow : .cancel)
        }

        func userContentController(_ userContentController: WKUserContentController,
                                   didReceive message: WKScriptMessage,
                                   replyHandler: @escaping (Any?, String?) -> Void) {
            guard message.frameInfo.isMainFrame, trusted(message.frameInfo.request.url),
                  trusted(message.webView?.url), let body = message.body as? [String: Any],
                  let op = body["op"] as? String else {
                replyHandler(nil, "仅允许本机工作台操作")
                return
            }
            do {
                switch op {
                case "loadWorkspace":
                    let exists = FileManager.default.fileExists(atPath: workspace.path)
                    let value = exists ? try String(contentsOf: workspace, encoding: .utf8) : ""
                    if exists && value.isEmpty { throw CocoaError(.fileReadCorruptFile) }
                    replyHandler(value, nil)
                case "storeWorkspace":
                    guard let value = body["value"] as? String, !value.isEmpty, value.utf16.count <= 16_000_000 else {
                        replyHandler(nil, "工作区内容为空或超出容量")
                        return
                    }
                    try Data(value.utf8).write(to: workspace, options: .atomic)
                    replyHandler("saved", nil)
                case "read", "loadProfile": replyHandler("", nil)
                case "appearance":
                    message.webView?.overrideUserInterfaceStyle = body["style"] as? String == "light" ? .light : .dark
                    replyHandler("ok", nil)
                case "haptic":
                    UISelectionFeedbackGenerator().selectionChanged()
                    replyHandler("ok", nil)
                default: replyHandler(nil, "此功能尚未接入本地引擎")
                }
            } catch { replyHandler(nil, "无法读写本机项目库") }
        }
    }
}
