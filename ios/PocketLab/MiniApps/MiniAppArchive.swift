import Foundation

enum MiniAppArchive {
    static let fileExtension = "fishapp"
    static let format = "fishpocket.miniapp"
    /// Raised only when a field changes meaning or shape; fields are added without it. A file of a
    /// later version is refused rather than half read.
    static let version = 1
    /// Limit both the on-disk document and the decoded app.
    static let maxBytes = 48 << 20
    static let maxFiles = 4000
    /// The file names an app opens with, as `MiniApp.entry` looks for them.
    static let entries = ["index.html", "App.jsx", "App.tsx", "App.js", "App.ts"]

    struct File: Codable, Equatable {
        let path: String
        let data: Data
    }

    struct Contents: Equatable {
        /// The folder's name where it was made: the id it gets here unless that one is taken.
        let id: String?
        let name: String?
        let files: [File]

        var includesData: Bool { files.contains { $0.path.hasPrefix(".data/") } }
    }

    enum Failure: Error, Equatable {
        /// Not a Mini App file at all.
        case notArchive
        /// Made by a later Fish Pocket.
        case newerVersion(Int)
        case tooLarge
        /// A path that would leave the app's folder, or hide something in it.
        case unsafePath(String)
        /// Nothing to open: no `index.html` and no `App.jsx`.
        case notMiniApp
    }

    private struct Document: Codable {
        var format: String
        var version: Int
        var id: String?
        var name: String?
        var exportedAt: Date?
        var files: [File]
    }

    // MARK: Out

    private static func boundedRead(_ url: URL, limit: Int) throws -> Data {
        var fresh = url
        fresh.removeAllCachedResourceValues()
        let values = try fresh.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey, .isSymbolicLinkKey])
        guard values.isRegularFile == true, values.isSymbolicLink != true else { throw Failure.notArchive }
        guard let size = values.fileSize, size <= limit else { throw Failure.tooLarge }
        let reader = try FileHandle(forReadingFrom: url)
        defer { try? reader.close() }
        let data = try reader.read(upToCount: size + 1) ?? Data()
        guard data.count == size else { throw Failure.tooLarge }
        return data
    }

    /// The file for the app in `folder`.
    static func pack(_ folder: URL, name: String?, includeData: Bool, date: Date = Date()) throws -> Data {
        var files: [File] = []
        var total = 0
        var quota = MiniAppQuota()
        func add(_ url: URL, as path: String) throws {
            guard files.count < maxFiles else { throw Failure.tooLarge }
            let isData = path.hasPrefix(".data/")
            let limit = min(maxBytes - total, isData ? MiniAppQuota.maxValue : maxBytes)
            let data = try boundedRead(url, limit: limit)
            if isData {
                do { try quota.add(data.count) } catch { throw Failure.tooLarge }
            }
            total += data.count
            files.append(File(path: path, data: data))
        }
        func walk(_ directory: URL, _ prefix: String) throws {
            let items = try FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: [.isDirectoryKey, .isRegularFileKey, .isSymbolicLinkKey])
                .sorted { $0.lastPathComponent < $1.lastPathComponent }
            for item in items {
                let name = item.lastPathComponent
                let values = try item.resourceValues(forKeys: [.isDirectoryKey, .isRegularFileKey, .isSymbolicLinkKey])
                // A link may lead out of the folder: never followed.
                if values.isSymbolicLink == true { continue }
                if name.hasPrefix(".") {
                    // Of the hidden, the app's data, when asked for: one JSON file per key, nothing deeper.
                    guard prefix.isEmpty, name == ".data", includeData, values.isDirectory == true else { continue }
                    let keys = try FileManager.default.contentsOfDirectory(at: item, includingPropertiesForKeys: [.isRegularFileKey, .isSymbolicLinkKey])
                        .sorted { $0.lastPathComponent < $1.lastPathComponent }
                    for key in keys where validPath(".data/\(key.lastPathComponent)") {
                        let kind = try key.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey])
                        if kind.isRegularFile == true, kind.isSymbolicLink != true { try add(key, as: ".data/\(key.lastPathComponent)") }
                    }
                    continue
                }
                let path = prefix + name
                if values.isDirectory == true {
                    try walk(item, path + "/")
                } else if values.isRegularFile == true, validPath(path) {
                    try add(item, as: path)
                }
            }
        }
        try walk(folder, "")
        guard files.contains(where: { entries.contains($0.path) }) else { throw Failure.notMiniApp }
        let id = folder.lastPathComponent
        let document = Document(format: format, version: version, id: validId(id) ? id : nil, name: name, exportedAt: date, files: files)
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        let data = try encoder.encode(document)
        guard data.count <= maxBytes else { throw Failure.tooLarge }
        return data
    }

    // MARK: In

    static func read(_ url: URL) throws -> Contents {
        try read(boundedRead(url, limit: maxBytes))
    }

    private static func validate(_ files: [File]) throws {
        guard files.count <= maxFiles else { throw Failure.tooLarge }
        var seen = Set<String>()
        var total = 0
        var quota = MiniAppQuota()
        for file in files {
            guard validPath(file.path), seen.insert(file.path.lowercased()).inserted else { throw Failure.unsafePath(file.path) }
            guard file.data.count <= maxBytes - total else { throw Failure.tooLarge }
            total += file.data.count
            if file.path.hasPrefix(".data/") {
                do { try quota.add(file.data.count) } catch { throw Failure.tooLarge }
            }
        }
        guard files.contains(where: { entries.contains($0.path) }) else { throw Failure.notMiniApp }
    }

    /// What a file holds, every path checked; nothing is written.
    static func read(_ data: Data) throws -> Contents {
        guard data.count <= maxBytes else { throw Failure.tooLarge }
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        // The format first, so a file of another kind reads as that and not as broken.
        struct Head: Decodable { var format: String?; var version: Int? }
        guard let head = try? decoder.decode(Head.self, from: data), head.format == format else { throw Failure.notArchive }
        if let version = head.version, version > Self.version { throw Failure.newerVersion(version) }
        guard let document = try? decoder.decode(Document.self, from: data) else { throw Failure.notArchive }
        try validate(document.files)
        let name = document.name?.trimmingCharacters(in: .whitespacesAndNewlines)
        return Contents(id: document.id.flatMap { validId($0) ? $0 : nil },
                        name: name.flatMap { $0.isEmpty ? nil : String($0.prefix(40)) },
                        files: document.files)
    }

    /// Writes `contents` as a new app in `root`, under its own id or the first free one after it
    /// (`habits-2`…): free in `root` and in every folder of `others` (the user's own apps, which win
    /// over an imported one of the same id). The whole folder appears at once, or nothing does.
    @discardableResult
    static func install(_ contents: Contents, into root: URL, others: [URL] = []) throws -> String {
        try validate(contents.files)
        let files = FileManager.default
        try files.createDirectory(at: root, withIntermediateDirectories: true)
        let taken = { (id: String) in ([root] + others).contains { files.fileExists(atPath: $0.appending(path: id).path) } }
        let id = freeId(contents.id ?? "imported-app", taken: taken)
        // Hidden while it is written: the app list skips hidden folders.
        let staging = root.appending(path: ".incoming-\(UUID().uuidString)", directoryHint: .isDirectory)
        do {
            try files.createDirectory(at: staging, withIntermediateDirectories: true)
            for file in contents.files {
                let target = staging.appending(path: file.path)
                try files.createDirectory(at: target.deletingLastPathComponent(), withIntermediateDirectories: true)
                try file.data.write(to: target)
            }
            try files.moveItem(at: staging, to: root.appending(path: id, directoryHint: .isDirectory))
        } catch {
            try? files.removeItem(at: staging)
            throw error
        }
        return id
    }

    /// `id`, or `id-2`, `id-3`… when it is taken; kept a valid id (63 characters at most).
    static func freeId(_ id: String, taken: (String) -> Bool) -> String {
        let base = validId(id) ? id : "imported-app"
        if !taken(base) { return base }
        var n = 2
        while true {
            let suffix = "-\(n)"
            let candidate = String(base.prefix(63 - suffix.count)).trimmingCharacters(in: CharacterSet(charactersIn: "-")) + suffix
            if !taken(candidate) { return candidate }
            n += 1
        }
    }

    // MARK: Rules

    /// A file inside the app's folder: relative, no `..`, nothing hidden but the data's own
    /// `.data/<key>.json` (a key as `MiniAppData.validKey` takes it), no backslash or NUL.
    static func validPath(_ path: String) -> Bool {
        guard !path.isEmpty, path.count <= 512, !path.hasPrefix("/"),
              !path.contains("\\"), !path.contains("\0") else { return false }
        let parts = path.split(separator: "/", omittingEmptySubsequences: false).map(String.init)
        guard parts.allSatisfy({ !$0.isEmpty && $0 != "." && $0 != ".." }) else { return false }
        if parts[0] == ".data" {
            guard parts.count == 2, parts[1].hasSuffix(".json") else { return false }
            return validKey(String(parts[1].dropLast(".json".count)))
        }
        return parts.allSatisfy { !$0.hasPrefix(".") }
    }

    /// As `MiniApp.validId`: a host name, lower-case letters, digits and hyphens.
    static func validId(_ id: String) -> Bool {
        guard (1...64).contains(id.count), id.first != "-" else { return false }
        return id.unicodeScalars.allSatisfy { ("a"..."z").contains($0) || ("0"..."9").contains($0) || $0 == "-" }
    }

    /// As `MiniAppData.validKey`.
    private static func validKey(_ key: String) -> Bool {
        guard (1...128).contains(key.count), let first = key.unicodeScalars.first, first != ".", first != "-" else { return false }
        return key.unicodeScalars.allSatisfy { ("a"..."z").contains($0) || ("A"..."Z").contains($0) || ("0"..."9").contains($0) || "_-.".unicodeScalars.contains($0) }
    }
}
