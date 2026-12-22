import Foundation

// P2A atomically replaces manifest.json. An open page pins its immutable version.
struct MiniApp: Codable, Identifiable, Sendable {
    let id, name, projectId, version, entry: String
    let publishedAt: Int64
    var icon, color: String?
    static let root = EnginePaths.real("/home/dsh/miniapps")
    var folder: URL { Self.root.appendingPathComponent(id) }
    var dataDirectory: URL { folder.appendingPathComponent(".data") }

    func validate() throws {
        guard MiniAppArchive.validId(id), UUID(uuidString: version) != nil, !entry.hasPrefix("."),
              MiniAppArchive.validPath(entry) else { throw LabError.invalid }
    }

    // Inspect each directory itself, even if a link would resolve back inside the app.
    func verifyDirectory(_ directory: URL) throws {
        let base = EnginePaths.root.pathComponents
        let parts = directory.pathComponents
        guard parts.starts(with: folder.pathComponents), parts.starts(with: base) else { throw LabError.invalid }
        var current = EnginePaths.root
        let fm = FileManager.default
        guard try fm.attributesOfItem(atPath: current.path)[.type] as? FileAttributeType == .typeDirectory
        else { throw LabError.invalid }
        for part in parts.dropFirst(base.count) {
            current.appendPathComponent(part, isDirectory: true)
            let attrs = try fm.attributesOfItem(atPath: current.path)
            guard attrs[.type] as? FileAttributeType == .typeDirectory else { throw LabError.invalid }
        }
    }

    func file(_ path: String) throws -> URL {
        try validate()
        guard !path.hasPrefix("."), MiniAppArchive.validPath(path) else { throw LabError.invalid }
        let root = folder.appendingPathComponent(version)
        let url = root.appendingPathComponent(path)
        try verifyDirectory(url.deletingLastPathComponent())
        try EnginePaths.verify(url, under: root)
        return url
    }
}
