import SwiftUI
import WebKit

struct PageView: View {
    let html: String
    @Environment(\.dismiss) private var dismiss
    @State private var source = false
    var body: some View {
        NavigationStack {
            Group {
                if source {
                    ScrollView([.horizontal, .vertical]) {
                        Text(verbatim: html).font(.system(.caption, design: .monospaced))
                            .textSelection(.enabled).padding()
                    }
                } else { LocalPage(html: html) }
            }
            .navigationTitle("index.html").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("完成") { dismiss() } }
                ToolbarItem(placement: .primaryAction) { Button(source ? "预览" : "源码") { source.toggle() } }
            }
        }
    }
}

struct LocalPage: UIViewRepresentable {
    let html: String
    final class Gate: NSObject, WKNavigationDelegate {
        var initial = true
        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                     decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
            let allow = initial && action.targetFrame?.isMainFrame == true &&
                action.request.url?.absoluteString == "about:blank"
            if allow { initial = false }
            decisionHandler(allow ? .allow : .cancel)
        }
    }
    func makeCoordinator() -> Gate { Gate() }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        let view = WKWebView(frame: .zero, configuration: config)
        view.navigationDelegate = context.coordinator
        view.allowsLinkPreview = false
        let rules = #"[{"trigger":{"url-filter":"^https?://"},"action":{"type":"block"}}]"#
        WKContentRuleListStore.default().compileContentRuleList(forIdentifier: "PocketLocal1", encodedContentRuleList: rules) { [weak view] list, _ in
            guard let view else { return }
            guard let list else {
                view.loadHTMLString("<h2>预览隔离规则加载失败</h2>", baseURL: nil)
                return
            }
            view.configuration.userContentController.add(list)
            let prefix = """
            <!doctype html><meta charset="utf-8">
            <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; connect-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'; worker-src 'none'">
            <meta name="referrer" content="no-referrer">
            """
            view.loadHTMLString(prefix + html, baseURL: nil)
        }
        return view
    }
    func updateUIView(_ view: WKWebView, context: Context) {}
    static func dismantleUIView(_ view: WKWebView, coordinator: Gate) {
        view.stopLoading()
        view.navigationDelegate = nil
    }
}
