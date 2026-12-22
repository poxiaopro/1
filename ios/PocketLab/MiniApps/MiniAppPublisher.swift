import Foundation

actor MiniAppPublisher {
    static let shared = MiniAppPublisher()
    private var pending: Set<String> = []

    func publish(_ spec: EngineControlClient.Publication, updating: Bool, client: EngineControlClient) async throws -> MiniApp {
        let key = spec.id ?? UUID().uuidString
        guard pending.insert(key).inserted else { throw LabError.unavailable }
        defer { pending.remove(key) }
        let app: MiniApp
        if updating {
            guard let id = spec.id else { throw LabError.invalid }
            app = try await client.publishMiniapp(id, input: spec)
        } else {
            guard spec.projectId != nil else { throw LabError.invalid }
            app = try await client.createMiniapp(spec)
        }
        try app.validate()
        return app
    }
}
