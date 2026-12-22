import WebKit

@MainActor
final class TerminalBridge: NSObject, WKScriptMessageHandlerWithReply {
    let context: BridgeContext
    init(_ context: BridgeContext) { self.context = context }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping @MainActor @Sendable (Any?, String?) -> Void) {
        guard message.frameInfo.isMainFrame, let input = try? context.parse(message) else {
            replyHandler(nil,"仅允许本机工作台操作")
            return
        }
        context.run(replyHandler) { [context] in
            let client = context.client
            switch try input.required("op") {
            case "list": return try await client.listTerminals()
            case "create":
                let env = try input["env"].nonNull?.decode([String:String].self) ?? [:]
                return try await client.createTerminal(projectId: input.required("projectId"),
                                                       cwd: input["cwd"].string ?? "", env: env)
            case "run":
                return try await client.runTerminal(input.required("sid"), command: input.required("command")) {
                    try await context.send("terminal", input, event: $0)
                }
            case "cancel": return try await client.cancelTerminal(input.required("sid"))
            case "close", "delete": return try await client.closeTerminal(input.required("sid"))
            default: throw LabError.invalid
            }
        }
    }
}
