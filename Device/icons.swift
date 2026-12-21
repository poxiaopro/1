// Render the bundled SVG with Command Line Tools and the macOS system frameworks.
import AppKit
import ImageIO

guard let icon = NSImage(contentsOfFile: "icon.svg"),
      let rgb = CGColorSpace(name: CGColorSpace.sRGB) else { fatalError("Cannot load icon.svg") }

for argument in CommandLine.arguments.dropFirst() {
    let pair = argument.split(separator: "=", maxSplits: 1)
    let width = Int(pair[0])!
    let rect = CGRect(x: 0, y: 0, width: width, height: width)
    guard let context = CGContext(data: nil, width: width, height: width, bitsPerComponent: 8,
                                  bytesPerRow: 0, space: rgb, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)
    else { fatalError("Cannot create RGB bitmap") }
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(cgContext: context, flipped: false)
    icon.draw(in: rect, from: .zero, operation: .sourceOver, fraction: 1)
    NSGraphicsContext.restoreGraphicsState()
    let url = URL(fileURLWithPath: String(pair[1]))
    guard let image = context.makeImage(),
          let dest = CGImageDestinationCreateWithURL(url as CFURL, "public.png" as CFString, 1, nil)
    else { fatalError("Cannot prepare PNG") }
    CGImageDestinationAddImage(dest, image, nil)
    guard CGImageDestinationFinalize(dest) else { fatalError("Cannot write PNG") }
}
