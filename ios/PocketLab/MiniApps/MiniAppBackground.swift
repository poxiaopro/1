import Foundation

// Only a page-owned Worker. No OS background modes or cross-app service.
enum MiniAppBackground {
    static func script(_ app: MiniApp) throws -> String {
        let path = try app.file("background.js")
        guard let size = try path.resourceValues(forKeys:[.fileSizeKey]).fileSize, size <= 512 << 10 else {
            throw LabError.tooLarge
        }
        return try String(contentsOf: path, encoding: .utf8)
    }
}
