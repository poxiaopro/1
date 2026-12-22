import Foundation
import WebKit

@MainActor
final class EngineBridge: NSObject, WKScriptMessageHandlerWithReply {
    let context: BridgeContext
    init(_ context: BridgeContext) { self.context = context }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping @MainActor @Sendable (Any?, String?) -> Void) {
        guard message.frameInfo.isMainFrame, let input = try? context.parse(message) else {
            replyHandler(nil,"仅允许本机工作台操作")
            return
        }
        context.run(replyHandler) { try await self.handle(input) }
    }

    private func file(_ input: JSON) async throws -> JSON {
        let stream = try await context.client.read(input.required("projectId"), path: input.required("path"),
                                                   range: input["range"].string, head: input["head"].bool == true)
        defer { stream.bytes.task.cancel() }
        let length = stream.response.expectedContentLength
        let push = input["stream"].bool == true
        var chunk = Data()
        var seq = 0
        func deliver() async throws {
            try await context.send("fs", input, event: ["seq":.number(Double(seq)), "dataB64":.string(chunk.base64EncodedString())])
            seq += 1
            chunk.removeAll(keepingCapacity: true)
        }
        for try await byte in stream.bytes {
            chunk.append(byte)
            if push && chunk.count == 65536 { try await deliver() }
            if chunk.count > 1 << 20 { throw LabError.tooLarge }
        }
        if push && !chunk.isEmpty { try await deliver() }
        return ["size":.number(Double(length)), "dataB64":.string(chunk.base64EncodedString()),
                "range":.string(stream.response.value(forHTTPHeaderField: "Content-Range") ?? "")]
    }

    private func handle(_ input: JSON) async throws -> JSON {
        let c = context.client
        func project() throws -> String { try input.required("projectId") }
        func path() throws -> String { try input.required("path") }
        func sid() throws -> String { try input.required("sid") }
        func app() throws -> String { try input.required("id") }
        let op = try input.required("op")
        switch op {
        case "fs.list": return try await c.list(project(), path: input["path"].string ?? "")
        case "fs.stat": return try await c.stat(project(), path: input["path"].string ?? "")
        case "fs.read": return try await file(input)
        case "fs.write": return try await context.uploads.write(input, to: c)
        case "fs.mkdir": return try await c.mkdir(project(), path: path())
        case "fs.move": return try await c.move(project(), from: input.required("from"), to: input.required("to"))
        case "fs.delete": return try await c.delete(project(), path: path(), recursive: input["recursive"].bool == true)
        case "git.run":
            let args = try input["args"].decode([String].self)
            guard !args.contains(where: { $0.range(of: #"(?i)https?://[^/\s]*@"#, options:.regularExpression) != nil })
            else { throw LabError.invalid }
            return try await c.gitRun(project(), args: args, stdin: input["stdin"].string ?? "",
                                      broker: GitCredentialBroker(input["credentials"]))
        case "agent.sessions", "agent.list": return try await c.listAgents(projectId: input["projectId"].string)
        case "agent.create", "agent.resume":
            if !input["profileId"].isNull {
                let session = op == "agent.resume" ? try sid() : nil
                return try await AgentModelPipe.shared.open(input, sid: session, client: c)
            }
            let options = try input.decode(EngineControlClient.AgentOptions.self)
            if let profile = options.profile {
                guard profile["apiKey"].isNull else { throw LabError.invalid }
                try ModelEndpoint(profile.required("baseURL")).validateHTTP(input["confirmedHTTP"].string)
            }
            if op == "agent.resume" {
                let session = try sid()
                let result = try await c.resumeAgent(session, options: options)
                if options.profile != nil { AgentModelPipe.shared.revoke(session) }
                return result
            }
            return try await c.createAgent(options)
        case "agent.get": return try await c.getAgent(sid())
        case "agent.delete":
            let session = try sid()
            let result = try await c.deleteAgent(session)
            AgentModelPipe.shared.revoke(session)
            return result
        case "agent.turn":
            let ticket = try AgentModelPipe.shared.activate(sid())
            defer { AgentModelPipe.shared.end(ticket) }
            let format: EventFormat = input["format"].string == EventFormat.ndjson.rawValue ? .ndjson : .sse
            return try await c.turn(sid(), prompt: input.required("prompt"), format: format) { [context] event in
                try await context.send("agent", input, event: event)
            }
        case "agent.permission":
            guard let decision = EngineControlClient.Decision(rawValue: try input.required("decision")) else { throw LabError.invalid }
            return try await c.permission(sid(), requestId: input.required("requestId"), decision: decision)
        case "agent.cancel":
            let session = try sid()
            AgentModelPipe.shared.cancelSession(session)
            return try await c.cancelAgent(session)
        case "agent.subagents": return try await c.subagents(sid())
        case "agent.skills": return try await c.skills(project())
        case "agent.mcp", "agent.mcp.list", "agent.mcp.action":
            guard let raw = input["action"].string else { return try await c.mcp(sid()) }
            guard let action = EngineControlClient.Connection(rawValue: raw) else { throw LabError.invalid }
            return try await c.mcp(sid(), name: input.required("name"), action: action)
        case "snapshots.diff", "snapshots.restore":
            return try await c.history(project(), snapshotId: input.required("snapshotId"), restore: op == "snapshots.restore")
        case "snapshots.create": return try await c.snapshot(project())
        case "miniapps.list": return try await c.miniapps()
        case "miniapps.get": return try await .encode(c.miniapp(app()))
        case "miniapps.create", "miniapps.publish":
            let spec = try input.decode(EngineControlClient.Publication.self)
            return try await .encode(MiniAppPublisher.shared.publish(spec, updating: op == "miniapps.publish", client: c))
        case "miniapps.delete": return try await c.deleteMiniapp(app())
        default: throw LabError.invalid
        }
    }
}
