import Foundation

enum MiniAppIconArt {
    static func image(_ app: MiniApp) -> URL? {
        for name in [app.icon, "icon.svg", "icon.png"].compactMap({ $0 }) {
            guard let file = try? app.file(name), ["svg","png"].contains(file.pathExtension.lowercased()),
                  let size = try? file.resourceValues(forKeys:[.fileSizeKey]).fileSize, size <= 512 << 10 else { continue }
            return file
        }
        return nil
    }
}
