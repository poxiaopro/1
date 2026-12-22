import UIKit
import WebKit

@MainActor
final class StudioBridge: NSObject, WKScriptMessageHandlerWithReply, UIDocumentPickerDelegate {
    let context: BridgeContext
    weak var host: UIViewController?
    private var overlay: PreviewWebViewController?
    private var revision = 0
    private var rectangle = CGRect.zero
    private var hidden = true
    private var picker: UIDocumentPickerViewController?
    private var pending: CheckedContinuation<JSON,Error>?
    private var exportURL: URL?

    init(_ context: BridgeContext) { self.context = context }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping @MainActor @Sendable (Any?, String?) -> Void) {
        guard message.frameInfo.isMainFrame, let input = try? context.parse(message),
              let op = input["op"].string else {
            replyHandler(nil,"仅允许本机工作台操作")
            return
        }
        do {
            switch op {
            case "ask": try context.gateway.ask(input,reply:replyHandler)
            case "cancel":
                try context.gateway.cancel(input)
                replyHandler("ok",nil)
            case "appearance":
                context.view?.overrideUserInterfaceStyle = input["style"].string == "light" ? .light : .dark
                replyHandler("ok",nil)
            case "haptic":
                UISelectionFeedbackGenerator().selectionChanged()
                replyHandler("ok",nil)
            case "previewClose": close(); replyHandler("ok",nil)
            case "previewLayout", "previewHide":
                layout(input, hide: op == "previewHide" || input["hidden"].bool == true)
                replyHandler("ok",nil)
            default: context.run(replyHandler) { try await self.perform(op,input) }
            }
        } catch { replyHandler(nil,"操作参数无效") }
    }

    private func perform(_ op: String, _ input: JSON) async throws -> JSON {
        let client = context.client
        let profiles = KeychainProfiles.shared
        switch op {
        case "read": return ""
        case "loadProfile": return try await .encode(profiles.loadProfile())
        case "storeProfile": return try await profiles.storeProfile(input)
        case "loadWorkspace", "workspaces.list": return try await client.listWorkspaces()
        case "workspaces.create": return try await client.createWorkspace(input["meta"])
        case "workspaces.get": return try await client.getWorkspace(input.required("projectId"))
        case "workspaces.delete": return try await client.deleteWorkspace(input.required("projectId"))
        case "storeWorkspace", "workspaces.update":
            let meta = input["meta"]
            return try await client.updateWorkspace(input["projectId"].string ?? meta.required("id"), meta:meta)
        case "previewOpen": return try await open(input)
        case "saveCopy":
            guard let format = ExportedFile.Format(rawValue:try input.required("format")) else { throw LabError.invalid }
            let file = try await client.export(projectId:input.required("projectId"),entry:input["entry"].string,
                                               snapshotId:input["snapshotId"].string,miniappId:input["miniappId"].string,format:format)
            return try await present(file, stem:input["stem"].string)
        default: throw LabError.invalid
        }
    }

    private func layout(_ body: JSON, hide: Bool) {
        let rect = body["rect"]
        if let x = rect["x"].double, let y = rect["y"].double,
           let w = rect["width"].double, let h = rect["height"].double {
            rectangle = CGRect(x:x,y:y,width:max(0,w),height:max(0,h))
        }
        hidden = hide
        refresh()
    }

    private func refresh() {
        guard let host, let view = overlay?.view else { return }
        let clipped = rectangle.intersection(host.view.bounds)
        view.isHidden = hidden || picker != nil || clipped.isEmpty
        if !clipped.isEmpty { view.frame = clipped }
    }

    private func open(_ input: JSON) async throws -> JSON {
        close()
        guard let host else { throw LabError.unavailable }
        rectangle = host.view.bounds
        layout(input,hide:input["hidden"].bool == true)
        let current = revision
        let client = context.client
        let session: PreviewSession
        let app: MiniApp?
        if let id = input["miniappId"].string {
            app = try await client.miniapp(id)
            try app?.validate()
            session = PreviewSession(previewId:UUID().uuidString.lowercased(),snapshotId:nil,url:"",devPort:nil)
        } else {
            app = nil
            session = try await client.openPreview(input.decode(EngineControlClient.PreviewOptions.self))
        }
        guard !Task.isCancelled, current == revision else {
            if app == nil { discard(session) }
            throw LabError.cancelled
        }
        let child = PreviewWebViewController(session:session,client:client,app:app)
        overlay = child
        host.addChild(child)
        host.view.addSubview(child.view)
        child.didMove(toParent:host)
        refresh()
        do { try child.start(entry: app == nil ? input["entry"].string : nil) }
        catch { close(); throw error }
        return ["previewId":.string(session.previewId), "snapshotId":session.snapshotId.map(JSON.string) ?? .null]
    }

    private func discard(_ session: PreviewSession) {
        if !session.url.isEmpty {
            Task { [client=context.client] in _ = try? await client.closePreview(session.previewId) }
        }
    }

    func close() {
        revision += 1
        guard let overlay else { return }
        overlay.stop()
        discard(overlay.session)
        self.overlay = nil
    }

    private func present(_ file: URL, stem: String?) async throws -> JSON {
        guard !Task.isCancelled, let host, host.presentedViewController == nil, picker == nil else {
            try? FileManager.default.removeItem(at:file)
            throw LabError.unavailable
        }
        var target = file
        if let stem, !stem.isEmpty, stem.count <= 60, !stem.hasPrefix("."),
           stem.range(of:#"[/\\:\x00-\x1F]"#,options:.regularExpression) == nil {
            let renamed = file.deletingLastPathComponent().appendingPathComponent(stem).appendingPathExtension(file.pathExtension)
            if (try? FileManager.default.moveItem(at:file,to:renamed)) != nil { target = renamed }
        }
        exportURL = target
        let dialog = UIDocumentPickerViewController(forExporting:[target],asCopy:true)
        dialog.delegate = self
        picker = dialog
        refresh()
        return try await withCheckedThrowingContinuation { continuation in
            pending = continuation
            host.present(dialog,animated:true)
        }
    }

    func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
        if picker === controller { finish(false) }
    }

    func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        if picker === controller { finish(!urls.isEmpty) }
    }

    private func finish(_ saved: Bool) {
        pending?.resume(returning:saved ? "saved" : "cancelled")
        pending = nil
        picker = nil
        if let exportURL { try? FileManager.default.removeItem(at:exportURL) }
        exportURL = nil
        refresh()
    }

    func reset() {
        close()
        picker?.dismiss(animated:false)
        finish(false)
        context.reset()
    }
}
