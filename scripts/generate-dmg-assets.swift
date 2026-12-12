import Cocoa

let windowSize = CGSize(width: 700, height: 420)
let retinaScale: CGFloat = 2
let pixelWidth = Int(windowSize.width * retinaScale)
let pixelHeight = Int(windowSize.height * retinaScale)

let colorSpace = CGColorSpace(name: CGColorSpace.sRGB)!
guard let context = CGContext(
    data: nil,
    width: pixelWidth,
    height: pixelHeight,
    bitsPerComponent: 8,
    bytesPerRow: pixelWidth * 4,
    space: colorSpace,
    bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
) else {
    fatalError("Could not create installer artwork context")
}
NSGraphicsContext.current = NSGraphicsContext(cgContext: context, flipped: false)
context.scaleBy(x: retinaScale, y: retinaScale)

// A dusk sky and low ridges keep the middle clear for Finder’s live icons.
func color(_ rgb: Int, alpha: CGFloat = 1) -> CGColor {
    NSColor(srgbRed: CGFloat(rgb >> 16) / 255,
            green: CGFloat((rgb >> 8) & 255) / 255,
            blue: CGFloat(rgb & 255) / 255, alpha: alpha).cgColor
}

let sky = CGGradient(colorsSpace: colorSpace,
                     colors: [color(0x0b141b), color(0x1c3437), color(0x42615a)] as CFArray,
                     locations: [0, 0.66, 1])!
context.drawLinearGradient(sky, start: CGPoint(x: 0, y: windowSize.height), end: .zero, options: [])

let glow = CGGradient(colorsSpace: colorSpace,
                      colors: [color(0xffbe6b, alpha: 0.46), color(0xe9a45c, alpha: 0)] as CFArray,
                      locations: [0, 1])!
let horizon = CGPoint(x: 65, y: 45)
context.drawRadialGradient(glow, startCenter: horizon, startRadius: 0,
                           endCenter: horizon, endRadius: 300, options: [])

func ridge(_ rgb: Int, _ start: CGFloat, _ controls: [CGPoint]) {
    context.beginPath()
    context.move(to: CGPoint(x: 0, y: start))
    for i in stride(from: 0, to: controls.count, by: 3) {
        context.addCurve(to: controls[i + 2], control1: controls[i], control2: controls[i + 1])
    }
    context.addLine(to: CGPoint(x: windowSize.width, y: 0))
    context.addLine(to: .zero)
    context.closePath()
    context.setFillColor(color(rgb))
    context.fillPath()
}

ridge(0x304c46, 116, [
    CGPoint(x: 160, y: 93), CGPoint(x: 180, y: 19), CGPoint(x: 360, y: 49),
    CGPoint(x: 510, y: 59), CGPoint(x: 615, y: 116), CGPoint(x: 700, y: 112)
])
ridge(0x1b3631, 92, [
    CGPoint(x: 118, y: 68), CGPoint(x: 192, y: 25), CGPoint(x: 340, y: 35),
    CGPoint(x: 545, y: 48), CGPoint(x: 588, y: 104), CGPoint(x: 700, y: 92)
])
ridge(0x102321, 55, [
    CGPoint(x: 210, y: -10), CGPoint(x: 476, y: 7), CGPoint(x: 700, y: 77)
])

// These positions match the Finder icon layout in dmg_settings.py.
let appX: CGFloat = 165
let folderX: CGFloat = 535
let iconY = windowSize.height - 174
// Leave space below each icon for Finder’s filename.
let tileWidth: CGFloat = 168

func drawTile(at x: CGFloat) {
    let tile = NSRect(x: x - tileWidth / 2, y: iconY - 102, width: tileWidth, height: 182)
    let path = NSBezierPath(roundedRect: tile, xRadius: 31, yRadius: 31)
    NSColor(white: 1, alpha: 0.065).setFill()
    path.fill()
    NSColor(white: 1, alpha: 0.13).setStroke()
    path.lineWidth = 1
    path.stroke()
}

drawTile(at: appX)
drawTile(at: folderX)

// A loose pencil stroke leads across the gap without touching either tile.
let arrow = NSBezierPath()
arrow.move(to: CGPoint(x: 273, y: iconY - 12))
arrow.curve(
    to: CGPoint(x: 428, y: iconY + 7),
    controlPoint1: CGPoint(x: 316, y: iconY + 25),
    controlPoint2: CGPoint(x: 377, y: iconY + 32)
)
arrow.move(to: CGPoint(x: 416, y: iconY + 25))
arrow.curve(
    to: CGPoint(x: 428, y: iconY + 7),
    controlPoint1: CGPoint(x: 420, y: iconY + 18),
    controlPoint2: CGPoint(x: 425, y: iconY + 12)
)
arrow.curve(
    to: CGPoint(x: 408, y: iconY + 1),
    controlPoint1: CGPoint(x: 422, y: iconY + 6),
    controlPoint2: CGPoint(x: 415, y: iconY + 4)
)
arrow.lineWidth = 2.8
arrow.lineCapStyle = .round
NSColor(srgbRed: 0.97, green: 0.82, blue: 0.53, alpha: 0.93).setStroke()
arrow.stroke()

let pencilTrace = NSBezierPath()
pencilTrace.move(to: CGPoint(x: 282, y: iconY - 13))
pencilTrace.curve(
    to: CGPoint(x: 395, y: iconY + 14),
    controlPoint1: CGPoint(x: 320, y: iconY + 14),
    controlPoint2: CGPoint(x: 362, y: iconY + 22)
)
pencilTrace.lineWidth = 1
pencilTrace.lineCapStyle = .round
NSColor(srgbRed: 0.97, green: 0.82, blue: 0.53, alpha: 0.32).setStroke()
pencilTrace.stroke()

let instruction = NSAttributedString(
    string: "Drag RayNote into Applications to install.",
    attributes: [
        .font: NSFont.systemFont(ofSize: 17, weight: .medium),
        .foregroundColor: NSColor(white: 1, alpha: 0.94)
    ]
)
instruction.draw(at: CGPoint(x: (windowSize.width - instruction.size().width) / 2, y: windowSize.height - 325))

guard let image = context.makeImage() else {
    fatalError("Could not render installer background")
}
let bitmap = NSBitmapImageRep(cgImage: image)
bitmap.size = windowSize
guard let png = bitmap.representation(using: .png, properties: [:]) else {
    fatalError("Could not encode installer background")
}

try png.write(to: URL(fileURLWithPath: "src-tauri/icons/dmg-background.png"))
try png.write(to: URL(fileURLWithPath: "src-tauri/dmg-background.png"))
print("Generated installer background at \(pixelWidth) × \(pixelHeight) pixels")
