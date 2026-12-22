import Foundation
import Darwin

// The Core sees an opaque per-session ticket as its provider's credential.
// Only an active turn can redeem it, at the exact endpoint approved in Swift.
// Neither the control bearer nor a provider key crosses this socket.
@MainActor
final class AgentModelPipe {
    static let shared = AgentModelPipe()
    private let gateway: ModelGateway
    private let profiles: KeychainProfiles
    private let lifetime: Duration
    private(set) var handle: FileHandle?
    private let output = DispatchQueue(label:"dev.pocketlab.model.output")
    private var input = Data()
    private var discardLine = false
    private struct Grant {
        let profile: Profile
        let confirmation: String?
        let expires: ContinuousClock.Instant
        let timer: Task<Void, Never>
        var active = false
    }
    private var grants: [String:Grant] = [:]
    private var tickets: [String:String] = [:]
    private final class Call {
        let ticket: String
        init(_ ticket: String) { self.ticket = ticket }
    }
    private var calls: [String:Call] = [:]

    init(profiles: KeychainProfiles = .shared, gateway: ModelGateway? = nil, lifetime: Duration = .seconds(900)) {
        self.profiles = profiles
        self.gateway = gateway ?? ModelGateway()
        self.lifetime = lifetime
    }

    func install() throws {
        guard handle == nil else { return }
        var fds = [Int32](repeating:-1,count:2)
        guard socketpair(AF_UNIX, SOCK_STREAM, 0, &fds) == 0 else { throw LabError.unavailable }
        let socket = FileHandle(fileDescriptor:fds[0], closeOnDealloc:true)
        var on: Int32 = 1
        guard setsockopt(fds[0], SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size)) == 0,
              setenv("POCKETLAB_MODEL_FD", String(fds[1]), 1) == 0 else {
            Darwin.close(fds[1])
            throw LabError.unavailable
        }
        connect(socket)
    }

    func connect(_ socket: FileHandle) {
        precondition(handle == nil)
        handle = socket
        let (stream, inputQueue) = AsyncStream<Data>.makeStream()
        socket.readabilityHandler = { file in
            let data = file.availableData
            if data.isEmpty {
                file.readabilityHandler = nil
                inputQueue.finish()
            } else {
                inputQueue.yield(data)
            }
        }
        Task { @MainActor [weak self] in
            for await data in stream {
                guard let self, self.handle === socket else { return }
                self.consume(data)
            }
            guard let self, self.handle === socket else { return }
            self.handle = nil
            self.input.removeAll()
            self.discardLine = false
            self.reset()
            self.output.async { socket.closeFile() }
        }
    }

    func open(_ body: JSON, sid: String?, client: EngineControlClient) async throws -> JSON {
        guard body["profile"].isNull, body["address"].isNull, body["key"].isNull else { throw LabError.invalid }
        let id = try body.required("profileId")
        let profile = try await profiles.resolve(id).0
        let confirmation = body["confirmedHTTP"].string
        try ModelEndpoint(profile.address).validateHTTP(confirmation)
        let ticket = UUID().uuidString.lowercased()
        var options = try body.decode(EngineControlClient.AgentOptions.self)
        options.profile = ["baseURL":"https://model.pocketlab.invalid/v1", "modelId":.string(profile.model),
                           "apiKey":.string(ticket), "apiFormat":"openai-chat-completions"]
        let result: JSON
        if let sid { result = try await client.resumeAgent(sid, options:options) }
        else { result = try await client.createAgent(options) }
        try Task.checkCancellation()
        bind(try result.required("sid"), ticket: ticket, profile: profile, confirmation: confirmation)
        return result
    }

    func bind(_ session: String, ticket: String, profile: Profile, confirmation: String?) {
        revoke(session)
        let expires = ContinuousClock.now.advanced(by: lifetime)
        let timer = Task { [weak self] in
            do { try await Task.sleep(until: expires, clock: .continuous) } catch { return }
            if self?.tickets[session] == ticket { self?.revoke(session) }
        }
        tickets[session] = ticket
        grants[ticket] = Grant(profile:profile, confirmation:confirmation, expires:expires, timer:timer)
    }

    func activate(_ sid: String) throws -> String? {
        guard let ticket = tickets[sid] else { return nil }
        guard let grant = grants[ticket], !grant.active, grant.expires > .now else { throw LabError.invalid }
        grants[ticket]?.active = true
        return ticket
    }

    func end(_ ticket: String?) {
        guard let ticket else { return }
        grants[ticket]?.active = false
        for (id, call) in calls where call.ticket == ticket { cancel(id) }
    }

    func cancelSession(_ sid: String) {
        end(tickets[sid])
    }

    func revoke(_ sid: String) {
        if let ticket = tickets.removeValue(forKey:sid) {
            end(ticket)
            grants.removeValue(forKey:ticket)?.timer.cancel()
        }
    }

    func reset() {
        for sid in Array(tickets.keys) { revoke(sid) }
        gateway.cancelAll()
    }

    private func cancel(_ id: String) {
        let call = calls.removeValue(forKey:id)
        reply(id, error:true)
        if let call { try? gateway.cancel(["taskId":.string(call.ticket),"requestId":.string(id)]) }
    }

    private func reply(_ id: String, chunk: String = "", end: Bool = false, error: Bool = false) {
        if end || error { calls[id] = nil }
        guard let handle, var data = try? JSONEncoder().encode(JSON.object([
            "id":.string(id), "dataB64":.string(chunk), "end":.bool(end), "error":.bool(error)
        ])) else { return }
        data.append(10)
        output.async { [data] in try? handle.write(contentsOf:data) }
    }

    private func consume(_ bytes: Data) {
        // Scan each byte once. Never rescan or retain a growing, oversized prefix.
        var start = bytes.startIndex
        while start < bytes.endIndex {
            let end = bytes[start...].firstIndex(of: 10) ?? bytes.endIndex
            if !discardLine {
                if end - start > (8 << 20) - input.count {
                    input.removeAll()
                    discardLine = true
                    reset()
                } else {
                    input.append(bytes[start..<end])
                }
            }
            guard end < bytes.endIndex else { return }
            start = end + 1
            if discardLine { discardLine = false; continue }
            let data = input
            input = Data()
            guard data.count <= 8 << 20 else { reset(); continue }
            guard let message = try? JSON.parse(data), let id = message["id"].string, UUID(uuidString:id) != nil else { continue }
            if message["cancel"].bool == true || calls[id] != nil { cancel(id); continue }
            guard let ticket = message["ticket"].string, let grant = grants[ticket], grant.active, grant.expires > .now,
                  let body = message["body"].string, body.utf8.count <= 3 << 20,
                  calls.count < 8 else { reply(id,error:true); continue }
            let call = Call(ticket)
            calls[id] = call
            Task { [self] in
                do {
                    guard calls[id] === call else { return } // Cancellation already sent the terminal frame.
                    let (profile,secret) = try await profiles.resolve(grant.profile.profileId)
                    guard calls[id] === call else { return }
                    guard grants[ticket]?.active == true, grant.expires > .now,
                          profile.address.utf8.elementsEqual(grant.profile.address.utf8),
                          profile.model == grant.profile.model else { throw LabError.invalid }
                    let payload: JSON = ["taskId":.string(ticket), "requestId":.string(id), "attempt":0,
                        "address":.string(profile.address),"key":.string(String(decoding:secret,as:UTF8.self)),
                        "confirmedHTTP":grant.confirmation.map(JSON.string) ?? .null, "body":.string(body),"stream":true]
                    try gateway.ask(payload, forward: { [weak self] event in
                        guard let self, calls[id] === call else { return }
                        let kind = event["type"] as? String
                        reply(id,chunk:event["dataB64"] as? String ?? "",end:kind == "end",error:kind == "error")
                    }) { [weak self] value,_ in
                        if self?.calls[id] === call, value as? String != "@pocket:streaming" { self?.reply(id,error:true) }
                    }
                } catch { if calls[id] === call { reply(id,error:true) } }
            }
        }
    }
}
