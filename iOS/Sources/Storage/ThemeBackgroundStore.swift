import Foundation
import ImageIO
import UIKit

enum ThemeBackgroundError: LocalizedError {
    case invalidFileName
    case tooLarge
    case unreadableImage
    case storageUnavailable

    var errorDescription: String? {
        switch self {
        case .invalidFileName: return "无法创建背景图片文件。"
        case .tooLarge: return "图片不能超过 30 MB。"
        case .unreadableImage: return "无法读取所选图片。"
        case .storageUnavailable: return "设备存储目录不可用。"
        }
    }
}

final class ThemeBackgroundStore: @unchecked Sendable {
    static let shared = ThemeBackgroundStore()

    private static let directoryName = "theme-backgrounds"
    private static let maxBytes = 30 * 1024 * 1024
    private static let maxPixelDimension: CGFloat = 2048

    private let cache = NSCache<NSString, UIImage>()

    private init() {
        cache.countLimit = 4
    }

    private func directoryURL() throws -> URL {
        guard let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first else {
            throw ThemeBackgroundError.storageUnavailable
        }
        let dir = base
            .appendingPathComponent("GGGateway", isDirectory: true)
            .appendingPathComponent(Self.directoryName, isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        var mutableDir = dir
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? mutableDir.setResourceValues(values)
        return dir
    }

    func fileURL(for name: String) -> URL? {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              !trimmed.contains("/"),
              !trimmed.contains("\\"),
              trimmed != ".",
              trimmed != "..",
              let dir = try? directoryURL() else {
            return nil
        }
        let target = dir.appendingPathComponent(trimmed).standardizedFileURL
        guard target.deletingLastPathComponent().standardizedFileURL == dir.standardizedFileURL else {
            return nil
        }
        return target
    }

    func importImageData(_ data: Data) throws -> String {
        guard !data.isEmpty else { throw ThemeBackgroundError.unreadableImage }
        guard data.count <= Self.maxBytes else { throw ThemeBackgroundError.tooLarge }
        guard Self.decodeDownsampledImage(data: data) != nil else {
            throw ThemeBackgroundError.unreadableImage
        }
        let name = "\(UUID().uuidString).img"
        guard let target = fileURL(for: name) else {
            throw ThemeBackgroundError.invalidFileName
        }
        try data.write(to: target, options: [.atomic])
        var mutableTarget = target
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? mutableTarget.setResourceValues(values)
        return name
    }

    func delete(name: String) {
        guard !name.isEmpty else { return }
        cache.removeObject(forKey: name as NSString)
        if let url = fileURL(for: name) {
            try? FileManager.default.removeItem(at: url)
        }
    }

    func loadImage(name: String) -> UIImage? {
        guard !name.isEmpty else { return nil }
        if let cached = cache.object(forKey: name as NSString) {
            return cached
        }
        guard let url = fileURL(for: name),
              let data = try? Data(contentsOf: url),
              let image = Self.decodeDownsampledImage(data: data) else {
            return nil
        }
        cache.setObject(image, forKey: name as NSString)
        return image
    }

    private static func decodeDownsampledImage(data: Data) -> UIImage? {
        let sourceOptions: [CFString: Any] = [kCGImageSourceShouldCache: false]
        guard let source = CGImageSourceCreateWithData(data as CFData, sourceOptions as CFDictionary) else {
            return UIImage(data: data)
        }
        let downsampleOptions: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: maxPixelDimension
        ]
        guard let cgImage = CGImageSourceCreateThumbnailAtIndex(source, 0, downsampleOptions as CFDictionary) else {
            return UIImage(data: data)
        }
        return UIImage(cgImage: cgImage)
    }
}
