import Foundation

struct MiniAppQuota {
    static let maxValue = 1 << 20
    static let maxBytes = 8 << 20
    static let maxKeys = 256
    private var count = 0
    private var total = 0

    mutating func add(_ size: Int) throws {
        guard (0...Self.maxValue).contains(size), count < Self.maxKeys,
              total + size <= Self.maxBytes else { throw LabError.tooLarge }
        count += 1
        total += size
    }
}

// A page may access only its own .data/<key>.json. Never serve these as code.
actor MiniAppData {
    static let shared = MiniAppData()

    func perform(_ request: JSON, app: MiniApp) throws -> JSON {
        try app.validate()
        let fm = FileManager.default
        let manifest = app.folder.appendingPathComponent("manifest.json")
        try app.verifyDirectory(app.folder)
        try EnginePaths.verify(manifest, under: app.folder)
        let current = try JSONDecoder().decode(MiniApp.self, from: Data(contentsOf: manifest))
        guard current.id == app.id, current.version == app.version else { throw LabError.invalid }
        let directory = app.dataDirectory
        if !fm.fileExists(atPath: directory.path) {
            try fm.createDirectory(at: directory, withIntermediateDirectories: false)
        }
        try app.verifyDirectory(directory)
        func names() throws -> [String] {
            try fm.contentsOfDirectory(atPath: directory.path).filter { MiniAppArchive.validPath(".data/" + $0) }
        }
        let method = try request.required("method")
        if method == "keys" {
            let keys = try names().sorted().prefix(MiniAppQuota.maxKeys)
            return .array(try keys.map {
                try EnginePaths.verify(directory.appendingPathComponent($0), under: directory)
                return .string(String($0.dropLast(5)))
            })
        }
        let name = try request.required("key") + ".json"
        guard MiniAppArchive.validPath(".data/" + name) else { throw LabError.invalid }
        let file = directory.appendingPathComponent(name)
        // attributesOfItem sees dangling links too. Only ENOENT means a new key.
        let existing: [FileAttributeKey:Any]?
        do { existing = try fm.attributesOfItem(atPath: file.path) }
        catch CocoaError.fileReadNoSuchFile { existing = nil }
        if existing != nil { try EnginePaths.verify(file, under: directory) }
        switch method {
        case "get":
            guard let existing else { return .null }
            guard let size = existing[.size] as? Int, size <= MiniAppQuota.maxValue else { throw LabError.tooLarge }
            let reader = try FileHandle(forReadingFrom: file)
            defer { try? reader.close() }
            let data = try reader.read(upToCount: size + 1) ?? Data()
            guard data.count == size else { throw LabError.tooLarge }
            return try JSON.parse(data)
        case "set":
            let data = try JSONEncoder().encode(request["value"])
            var quota = MiniAppQuota()
            try quota.add(data.count)
            for other in try names() {
                let url = directory.appendingPathComponent(other)
                let attrs = try EnginePaths.verify(url, under: directory)
                // A case-insensitive volume may resolve two spellings to one key.
                if let inode = existing?[.systemFileNumber] as? UInt64,
                   inode == attrs[.systemFileNumber] as? UInt64 { continue }
                guard let size = attrs[.size] as? Int else { throw LabError.invalid }
                try quota.add(size)
            }
            try data.write(to: file, options: .atomic)
        case "remove": if existing != nil { try fm.removeItem(at: file) }
        default: throw LabError.invalid
        }
        return true
    }
}
