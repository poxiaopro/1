import Foundation
import CryptoKit
import Security
import Darwin

// This encryption key is independent of the per-launch HTTP bearer. Only its
// virtual file path crosses the Node bootstrap boundary.
enum EngineCredential {
    static let file = EnginePaths.shared + "/credential-secret"

    private static func loadOrCreate() throws -> Data {
        let identity: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "dev.pocketlab.zcode",
            kSecAttrAccount as String: "credential-secret-v1"
        ]
        var lookup = identity
        lookup[kSecReturnData as String] = true
        var item: CFTypeRef?
        let status = SecItemCopyMatching(lookup as CFDictionary, &item)
        if status == errSecSuccess, let stored = item as? Data, stored.count == 32 {
            return stored
        }
        guard status == errSecItemNotFound else { throw CocoaError(.fileReadUnknown) }
        let data = SymmetricKey(size: .bits256).withUnsafeBytes { Data($0) }
        var insert = identity
        insert[kSecValueData as String] = data
        insert[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        guard SecItemAdd(insert as CFDictionary, nil) == errSecSuccess else {
            throw CocoaError(.fileWriteUnknown)
        }
        return data
    }

    private static func sync(_ url: URL, directory: Bool = false) throws {
        let fd = Darwin.open(url.path, directory ? O_RDONLY | O_DIRECTORY : O_RDWR)
        guard fd >= 0 else { throw CocoaError(.fileWriteUnknown) }
        defer { Darwin.close(fd) }
        guard Darwin.fsync(fd) == 0 else { throw CocoaError(.fileWriteUnknown) }
    }

    static func install() throws {
        let data = try loadOrCreate().base64EncodedData()
        let destination = EnginePaths.real(file)
        let temp = destination.deletingLastPathComponent().appendingPathComponent(UUID().uuidString)
        let fm = FileManager.default
        guard fm.createFile(atPath: temp.path, contents: data, attributes: [
            .posixPermissions: 0o600,
            .protectionKey: FileProtectionType.completeUntilFirstUserAuthentication
        ]) else { throw CocoaError(.fileWriteUnknown) }
        defer { try? fm.removeItem(at: temp) }
        var privateFile = temp
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try privateFile.setResourceValues(values)
        try sync(temp)
        guard Darwin.rename(temp.path, destination.path) == 0 else { throw CocoaError(.fileWriteUnknown) }
        try sync(destination.deletingLastPathComponent(), directory: true)
    }
}
