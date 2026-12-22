import Darwin
import Foundation
import Security

struct ModelEndpoint {
    let address: String
    let url: URL
    let origin: String

    init(_ address: String) throws {
        guard address.utf8.count <= 4096, !address.contains("\\"),
              !address.unicodeScalars.contains(where: { CharacterSet.whitespacesAndNewlines.union(.controlCharacters).contains($0) }),
              let url = URL(string: address, encodingInvalidCharacters: false),
              let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let scheme = parts.scheme?.lowercased(), ["http","https"].contains(scheme),
              let host = url.host?.lowercased(), !host.isEmpty,
              parts.user == nil, parts.password == nil, parts.fragment == nil,
              !(parts.queryItems ?? []).contains(where: {
                  $0.name.range(of: #"^(api[-_]?key|access[-_]?token|token|key|authorization)$"#,
                                options: [.regularExpression,.caseInsensitive]) != nil
              }) else { throw LabError.invalid }
        let port = parts.port ?? (scheme == "https" ? 443 : 80)
        guard (1...65535).contains(port) else { throw LabError.invalid }
        self.address = address
        self.url = url
        origin = "\(scheme)://\(host):\(port)"
    }

    func validateHTTP(_ confirmedHTTP: String?) throws {
        if url.scheme?.lowercased() == "http", confirmedHTTP?.utf8.elementsEqual(address.utf8) != true {
            throw LabError.invalid
        }
    }

    static func secret(_ key: String) throws -> Data {
        guard (1...4096).contains(key.utf8.count), key.utf8.allSatisfy({ (0x21...0x7E).contains($0) }) else {
            throw LabError.invalid
        }
        return Data(key.utf8)
    }
}

struct Profile: Codable, Sendable {
    let profileId, name, address, model: String
    let keep: Bool
    var keyVersion: Int?
    var slot: String { keyVersion.map { "\(profileId).v\($0)" } ?? profileId }
}

struct ProfileIndex: Codable, Sendable {
    var profiles: [Profile] = []
    var currentProfileId: String?
}

protocol ProfileVault: Sendable {
    func read(_ id: String?) throws -> Data?
    func put(_ value: Data?, id: String?) throws
}

private struct SystemVault: ProfileVault {
    private func identity(_ profileId: String?) -> [String:Any] {
        var query: [String:Any] = [kSecClass as String:kSecClassGenericPassword]
        if let profileId {
            query[kSecAttrService as String] = "dev.pocketlab.profile"
            query[kSecAttrAccount as String] = "profile.\(profileId)"
        } else {
            query[kSecAttrService as String] = "PocketLab.model"
            query[kSecAttrAccount as String] = "active"
        }
        return query
    }

    func read(_ id: String?) throws -> Data? {
        var query = identity(id)
        query[kSecReturnData as String] = true
        var value: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &value)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let bytes = value as? Data else { throw LabError.unavailable }
        return bytes
    }

    func put(_ value: Data?, id: String?) throws {
        let item = identity(id)
        if let value {
            let fields: [String:Any] = [kSecValueData as String:value,
                kSecAttrAccessible as String:kSecAttrAccessibleWhenUnlockedThisDeviceOnly]
            let status = SecItemUpdate(item as CFDictionary, fields as CFDictionary)
            if status == errSecItemNotFound {
                guard SecItemAdd(item.merging(fields) { _, new in new } as CFDictionary, nil) == errSecSuccess
                else { throw LabError.unavailable }
            } else if status != errSecSuccess { throw LabError.unavailable }
        } else {
            let status = SecItemDelete(item as CFDictionary)
            guard status == errSecSuccess || status == errSecItemNotFound else { throw LabError.unavailable }
        }
    }
}

actor KeychainProfiles {
    static let shared = KeychainProfiles(vault: SystemVault(), directory: URL.applicationSupportDirectory.appending(path: "pocketlab"))
    private let vault: any ProfileVault
    private let file, journal: URL
    private var index = ProfileIndex()
    private var session: [String:Data] = [:]
    private var prepared = false

    init(vault: any ProfileVault, directory: URL) {
        self.vault = vault
        file = directory.appending(path: "profiles.json")
        journal = directory.appending(path: "profiles-migration.json")
    }

    private func protect(_ location: URL) throws {
        var url = location
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try url.setResourceValues(values)
        try FileManager.default.setAttributes([.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication],
                                              ofItemAtPath: location.path)
    }

    private func persist(_ value: ProfileIndex) throws {
        let saved = value.profiles.filter(\.keep)
        let active = saved.first { $0.profileId == value.currentProfileId } ?? saved.first
        let disk = ProfileIndex(profiles: saved, currentProfileId: active?.profileId)
        let temp = file.deletingLastPathComponent().appending(path: ".profiles-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: temp) }
        try JSONEncoder().encode(disk).write(to: temp, options: [.withoutOverwriting, .completeFileProtectionUntilFirstUserAuthentication])
        try protect(temp)
        // This is the commit point. No throwing work may follow it.
        guard Darwin.rename(temp.path, file.path) == 0 else { throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }
    }

    func prepare() throws {
        guard !prepared else { return }
        let fm = FileManager.default
        try fm.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        if fm.fileExists(atPath: file.path) {
            try protect(file)
            index = try JSONDecoder().decode(ProfileIndex.self, from: Data(contentsOf: file))
        }
        if let original = try vault.read(nil) {
            let old = try JSON.parse(original)
            let rows = old["list"].isNull ? [old] : old["list"].array
            guard !rows.isEmpty else { throw LabError.invalid }
            let pending = fm.fileExists(atPath: journal.path)
            let ids = pending ? try JSONDecoder().decode([String].self, from: Data(contentsOf: journal))
                              : rows.map { _ in UUID().uuidString.lowercased() }
            guard ids.count == rows.count, Set(ids).count == ids.count else { throw LabError.invalid }
            var next = index
            var entries: [(String,Data)] = []
            for (id,row) in zip(ids,rows) {
                let address = try ModelEndpoint(row.required("address")).address
                let model = try row.required("model")
                let secret = try ModelEndpoint.secret(row.required("key"))
                let profile = Profile(profileId: id, name: row["name"].string ?? model, address: address, model: model, keep: true)
                if !next.profiles.contains(where: { $0.profileId == id }) { next.profiles.append(profile) }
                if next.currentProfileId == nil || (!old["current"].isNull && row["id"] == old["current"]) {
                    next.currentProfileId = id
                }
                entries.append((id,secret))
            }
            // The journal contains only generated IDs. A crash before removing
            // the old item replays the same writes, even after metadata commit.
            try JSONEncoder().encode(ids).write(to: journal, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
            try protect(journal)
            do {
                for (id,secret) in entries {
                    try vault.put(secret, id: id)
                    guard try vault.read(id) == secret else { throw LabError.unavailable }
                }
                try persist(next)
                try vault.put(nil, id: nil)
                index = next
            } catch {
                _ = try? persist(index)
                for id in ids where !index.profiles.contains(where: { $0.profileId == id }) {
                    try? vault.put(nil, id: id)
                }
                throw error
            }
        }
        if fm.fileExists(atPath: journal.path) { try fm.removeItem(at: journal) }
        prepared = true
    }

    func loadProfile() throws -> ProfileIndex {
        try prepare()
        return index
    }

    func resolve(_ id: String) throws -> (Profile, Data) {
        try prepare()
        guard let profile = index.profiles.first(where: { $0.profileId == id }),
              let bytes = try (profile.keep ? vault.read(profile.slot) : session[id]) else { throw LabError.unavailable }
        return (profile, bytes)
    }

    func storeProfile(_ input: JSON) throws -> JSON {
        try prepare()
        let action = input["action"].string ?? "save"
        let id = input["profileId"].string ?? UUID().uuidString.lowercased()
        let old = index.profiles.first { $0.profileId == id }
        guard old != nil || (action == "save" && input["profileId"].isNull) else { throw LabError.invalid }
        var next = index
        if action == "select" {
            next.currentProfileId = id
            if old?.keep == true { try persist(next) }
            index = next
            return ["profileId":.string(id)]
        }
        var bytes: Data?
        var newSlot: String?
        next.profiles.removeAll { $0.profileId == id }
        switch action {
        case "save":
            let address = try ModelEndpoint(input.required("address"))
            let model = try input.required("model")
            let keep = input["keep"].bool ?? old?.keep ?? false
            if let key = input["key"].string, !key.isEmpty {
                bytes = try ModelEndpoint.secret(key)
            } else {
                guard let old, try ModelEndpoint(old.address).origin == address.origin,
                      let previous = try (old.keep ? vault.read(old.slot) : session[id]) else {
                    throw LabError.invalid
                }
                bytes = previous
            }
            var profile = Profile(profileId: id, name: input["name"].string ?? model,
                                  address: address.address, model: model, keep: keep)
            if keep {
                let version = old?.keyVersion ?? 0
                guard version >= 0, version < Int.max else { throw LabError.invalid }
                profile.keyVersion = version + 1
                newSlot = profile.slot
            }
            next.profiles.append(profile)
            next.currentProfileId = id
        case "delete":
            if next.currentProfileId == id { next.currentProfileId = next.profiles.first?.profileId }
        default: throw LabError.invalid
        }
        // The atomic index replacement commits the address and slot together.
        // Until then a restart must still resolve the old pair.
        if newSlot != nil || old?.keep == true {
            do {
                if let newSlot, let bytes {
                    try vault.put(bytes, id: newSlot)
                    guard try vault.read(newSlot) == bytes else { throw LabError.unavailable }
                }
                try persist(next)
            } catch {
                if let newSlot { try? vault.put(nil, id: newSlot) }
                throw error
            }
        }
        session[id] = newSlot == nil ? bytes : nil
        index = next
        if let old, old.keep { try? vault.put(nil, id: old.slot) }
        return ["profileId":.string(id)]
    }
}
