import Foundation

enum EnginePaths {
    static let home = "/home/dsh"
    static let temporary = "/tmp"
    static let shared = home + "/.ios"
    static let workspaces = home + "/workspaces"
    static let bundle = "/opt/dsh"
    static let script = bundle + "/nodejs-project/main.mjs"
    static let root = URL.applicationSupportDirectory.appending(path: "pocketlab/root", directoryHint: .isDirectory)
    static let state = real(shared + "/engine.json")
    static let recovery = real(shared + "/recovery-request.json")

    static func real(_ path: String) -> URL {
        if path == bundle || path.hasPrefix(bundle + "/") {
            return URL(fileURLWithPath: Bundle.main.bundlePath + path.dropFirst(bundle.count))
        }
        return root.appendingPathComponent(String(path.drop(while: { $0 == "/" })))
    }

    static func install() throws {
        let fm = FileManager.default
        // Validate every existing skeleton component before touching control files.
        try fm.createDirectory(at: root, withIntermediateDirectories: true)
        guard dsh_root_install(root.path, Bundle.main.bundlePath, NSHomeDirectory()) == 0 else {
            throw CocoaError(.fileWriteUnknown)
        }
        // Library sits outside DshRoot. Stage a read-only input for the
        // explicit migrate-legacy request, leaving the P1 library untouched.
        let library = URL.libraryDirectory.appending(path: "PocketLab-projects.json")
        if fm.fileExists(atPath: library.path) {
            let attrs = try fm.attributesOfItem(atPath: library.path)
            guard attrs[.type] as? FileAttributeType == .typeRegular else {
                throw CocoaError(.fileReadInvalidFileName)
            }
            var input = real(shared + "/pocketlab-legacy.json")
            try Data(contentsOf: library, options: .mappedIfSafe).write(to: input, options: .atomic)
            try fm.setAttributes([.posixPermissions: 0o400,
                                  .protectionKey: FileProtectionType.completeUntilFirstUserAuthentication],
                                 ofItemAtPath: input.path)
            var values = URLResourceValues()
            values.isExcludedFromBackup = true
            try input.setResourceValues(values)
        }
        for url in [state, recovery] where fm.fileExists(atPath: url.path) {
            try fm.removeItem(at: url)
        }
    }
}
