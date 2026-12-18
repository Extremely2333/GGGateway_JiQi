import SwiftUI
import UIKit

extension AppAppearanceMode {
    var preferredColorScheme: ColorScheme? {
        switch self {
        case .system: return nil
        case .light: return .light
        case .dark: return .dark
        }
    }
}

private final class CustomThemeRuntimeState: @unchecked Sendable {
    static let shared = CustomThemeRuntimeState()
    private let lock = NSLock()
    private var current = CustomTheme()

    func update(_ theme: CustomTheme) {
        lock.withLock { current = theme.normalized() }
    }

    func snapshot() -> CustomTheme {
        lock.withLock { current }
    }
}

private struct AppPresentationTheme: ViewModifier {
    @EnvironmentObject private var container: AppContainer

    func body(content: Content) -> some View {
        let config = container.config
        content
            .preferredColorScheme(config.appearanceMode.preferredColorScheme)
            .tint(AppTheme.accent)
    }
}

struct AppThemeBackgroundView: View {
    @EnvironmentObject private var container: AppContainer
    @Environment(\.colorScheme) private var colorScheme
    @State private var loadedImage: UIImage?

    var body: some View {
        let theme = container.config.customTheme
        let profile = theme.profile(isDark: colorScheme == .dark)
        ZStack {
            AppTheme.background
            if theme.enabled,
               !profile.backgroundImage.isEmpty,
               profile.backgroundImageOpacity > 0,
               let image = loadedImage {
                GeometryReader { proxy in
                    Image(uiImage: image)
                        .resizable()
                        .scaledToFill()
                        .frame(width: proxy.size.width, height: proxy.size.height)
                        .clipped()
                        .opacity(profile.backgroundImageOpacity)
                }
            }
        }
        .ignoresSafeArea()
        .task(id: "\(theme.enabled)|\(colorScheme == .dark)|\(profile.backgroundImage)") {
            guard theme.enabled, !profile.backgroundImage.isEmpty else {
                loadedImage = nil
                return
            }
            let imageName = profile.backgroundImage
            let image = await Task.detached(priority: .userInitiated) {
                ThemeBackgroundStore.shared.loadImage(name: imageName)
            }.value
            loadedImage = image
        }
    }
}

struct AdaptiveReadableContainer<Content: View>: View {
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    var maxWidth: CGFloat = 860
    @ViewBuilder var content: () -> Content

    var body: some View {
        if horizontalSizeClass == .regular {
            content()
                .frame(maxWidth: maxWidth)
                .frame(maxWidth: .infinity)
        } else {
            content()
        }
    }
}

extension View {
    func appPresentationTheme() -> some View {
        modifier(AppPresentationTheme())
    }

    func appThemedBackground() -> some View {
        background { AppThemeBackgroundView() }
    }
}

enum AppTheme {
    static let cardRadius: CGFloat = 16
    static let innerRadius: CGFloat = 12
    static let pillRadius: CGFloat = 999

    static let defaultLightBackgroundHex: UInt32 = 0xF2F3F7
    static let defaultDarkBackgroundHex: UInt32 = 0x0A0B0D
    static let defaultLightSurfaceHex: UInt32 = 0xFFFFFF
    static let defaultDarkSurfaceHex: UInt32 = 0x16171B
    static let defaultLightTextHex: UInt32 = 0x111318
    static let defaultDarkTextHex: UInt32 = 0xF1F2F4
    static let defaultLightSecondaryTextHex: UInt32 = 0x5B606A
    static let defaultDarkSecondaryTextHex: UInt32 = 0xA0A5AE
    static let defaultLightAccentHex: UInt32 = 0xDD2E6C
    static let defaultDarkAccentHex: UInt32 = 0xFF87B3

    static func applyCustomTheme(_ theme: CustomTheme) {
        CustomThemeRuntimeState.shared.update(theme)
    }

    static func uiColor(hex value: UInt32, alpha: CGFloat = 1.0) -> UIColor {
        let r = CGFloat((value >> 16) & 0xFF) / 255.0
        let g = CGFloat((value >> 8) & 0xFF) / 255.0
        let b = CGFloat(value & 0xFF) / 255.0
        return UIColor(red: r, green: g, blue: b, alpha: alpha)
    }

    static func color(hex value: UInt32, alpha: CGFloat = 1.0) -> Color {
        Color(uiColor: uiColor(hex: value, alpha: alpha))
    }

    static func hexValue(from color: Color) -> UInt32? {
        let uiColor = UIColor(color)
        var r: CGFloat = 0
        var g: CGFloat = 0
        var b: CGFloat = 0
        var a: CGFloat = 0
        guard uiColor.getRed(&r, green: &g, blue: &b, alpha: &a) else { return nil }
        let ri = UInt32(min(255, max(0, Int((r * 255.0).rounded()))))
        let gi = UInt32(min(255, max(0, Int((g * 255.0).rounded()))))
        let bi = UInt32(min(255, max(0, Int((b * 255.0).rounded()))))
        return (ri << 16) | (gi << 8) | bi
    }

    static func hexString(_ value: UInt32) -> String {
        String(format: "#%06X", value & 0x00FFFFFF)
    }

    private static func dynamic(light: UIColor, dark: UIColor) -> Color {
        Color(UIColor { traits in
            traits.userInterfaceStyle == .dark ? dark : light
        })
    }

    private static func hex(_ value: UInt32, alpha: CGFloat = 1.0) -> UIColor {
        uiColor(hex: value, alpha: alpha)
    }

    private static func themed(
        lightDefault: UInt32,
        darkDefault: UInt32,
        alphaLight: CGFloat = 1.0,
        alphaDark: CGFloat = 1.0,
        keyPath: KeyPath<CustomThemeProfile, UInt32?>
    ) -> Color {
        Color(UIColor { traits in
            let isDark = traits.userInterfaceStyle == .dark
            let theme = CustomThemeRuntimeState.shared.snapshot()
            let overrideHex = theme.enabled ? theme.profile(isDark: isDark)[keyPath: keyPath] : nil
            let resolvedHex = overrideHex ?? (isDark ? darkDefault : lightDefault)
            return uiColor(hex: resolvedHex, alpha: isDark ? alphaDark : alphaLight)
        })
    }

    static var background: Color {
        themed(lightDefault: defaultLightBackgroundHex, darkDefault: defaultDarkBackgroundHex, keyPath: \.backgroundHex)
    }

    static var surface: Color {
        Color(UIColor { traits in
            let isDark = traits.userInterfaceStyle == .dark
            let theme = CustomThemeRuntimeState.shared.snapshot()
            let profile = theme.profile(isDark: isDark)
            let resolvedHex = (theme.enabled ? profile.surfaceHex : nil) ?? (isDark ? defaultDarkSurfaceHex : defaultLightSurfaceHex)
            let hasImage = theme.enabled && !profile.backgroundImage.isEmpty && profile.backgroundImageOpacity > 0
            return uiColor(hex: resolvedHex, alpha: hasImage ? 0.88 : 1.0)
        })
    }

    static let secondarySurface = dynamic(light: hex(0xF2F3F7), dark: hex(0x202126))
    static let tertiarySurface = dynamic(light: hex(0xE8EAF0), dark: hex(0x2C2E35))
    static let recessedSurface = dynamic(light: hex(0xF4F5F8), dark: hex(0x101115))

    // 温和文字层级
    static var textPrimary: Color {
        themed(lightDefault: defaultLightTextHex, darkDefault: defaultDarkTextHex, keyPath: \.textHex)
    }

    static var textSecondary: Color {
        themed(lightDefault: defaultLightSecondaryTextHex, darkDefault: defaultDarkSecondaryTextHex, keyPath: \.secondaryTextHex)
    }

    static var textMuted: Color {
        themed(
            lightDefault: 0x747984,
            darkDefault: 0x8E949E,
            alphaLight: 0.85,
            alphaDark: 0.85,
            keyPath: \.secondaryTextHex
        )
    }

    static let captureSyntaxKey = dynamic(light: hex(0x7A3E9D), dark: hex(0xD7A6F2))
    static let captureSyntaxString = dynamic(light: hex(0x1D7A55), dark: hex(0x8FD6AE))
    static let captureSyntaxScalar = dynamic(light: hex(0xB0560B), dark: hex(0xF2B37A))

    // 极细边界线
    static let hairline = dynamic(light: hex(0x111318, alpha: 0.08), dark: hex(0xFFFFFF, alpha: 0.06))
    static let strongBorder = dynamic(light: hex(0x111318, alpha: 0.14), dark: hex(0xFFFFFF, alpha: 0.12))

    // 语义色：去荧光刺眼，采用克制的半透明语义层
    static let success = dynamic(light: hex(0x1D8A4B), dark: hex(0x47C27E))
    static let successSoft = dynamic(light: hex(0x1D8A4B, alpha: 0.10), dark: hex(0x47C27E, alpha: 0.12))
    static let successBorder = dynamic(light: hex(0x1D8A4B, alpha: 0.22), dark: hex(0x47C27E, alpha: 0.24))

    static let warning = dynamic(light: hex(0xEA7300), dark: hex(0xFF9F38))
    static let warningSoft = dynamic(light: hex(0xEA7300, alpha: 0.11), dark: hex(0xFF9F38, alpha: 0.14))
    static let warningBorder = dynamic(light: hex(0xEA7300, alpha: 0.24), dark: hex(0xFF9F38, alpha: 0.28))
    static let toolInput = dynamic(light: hex(0x7C3AED), dark: hex(0xA78BFA))
    static let thinking = dynamic(light: hex(0xEA7300), dark: hex(0xFF9F38))
    static let brandStar = dynamic(light: hex(0xE89F12), dark: hex(0xF8BC34))
    static let progressTrack = dynamic(light: hex(0x111318, alpha: 0.08), dark: hex(0xFFFFFF, alpha: 0.10))

    static let danger = dynamic(light: hex(0xE02424), dark: hex(0xF06A72))
    static let dangerSoft = dynamic(light: hex(0xE02424, alpha: 0.10), dark: hex(0xF06A72, alpha: 0.14))
    static let dangerBorder = dynamic(light: hex(0xE02424, alpha: 0.24), dark: hex(0xF06A72, alpha: 0.28))

    static func tierColor(for tier: AccountTier) -> Color {
        switch tier {
        case .free:
            return thinking
        case .pro, .proTrial:
            return dynamic(light: hex(0x2563EB), dark: hex(0x60A5FA))
        case .ultra, .ultraTrial:
            return dynamic(light: hex(0xDC2626), dark: hex(0xF87171))
        case .unknown:
            return textSecondary
        }
    }

    // 品牌主题色（支持自定义强调色覆盖）
    static var accent: Color {
        themed(lightDefault: defaultLightAccentHex, darkDefault: defaultDarkAccentHex, keyPath: \.accentHex)
    }

    static var accentSoft: Color {
        themed(
            lightDefault: defaultLightAccentHex,
            darkDefault: defaultDarkAccentHex,
            alphaLight: 0.10,
            alphaDark: 0.14,
            keyPath: \.accentHex
        )
    }

    static var accentBorder: Color {
        themed(
            lightDefault: defaultLightAccentHex,
            darkDefault: defaultDarkAccentHex,
            alphaLight: 0.28,
            alphaDark: 0.34,
            keyPath: \.accentHex
        )
    }

    static let accentContrast = dynamic(light: hex(0xFFFFFF), dark: hex(0x2A0C1A))

    static let brandMarkBands: (outer: Color, middle: Color, inner: Color) = (
        dynamic(light: hex(0x2F6FE0), dark: hex(0xA9CBFF)),
        dynamic(light: hex(0x77AEFF), dark: hex(0x6897E6)),
        dynamic(light: hex(0xC7E1FF), dark: hex(0x31538C))
    )

    static func serviceButtonColors(
        isRunning: Bool,
        isStarting: Bool
    ) -> (outer: Color, pad: Color, icon: Color) {
        if isRunning {
            return (
                danger.opacity(0.78),
                dangerSoft,
                danger
            )
        }
        if isStarting {
            return (
                warning.opacity(0.78),
                warningSoft,
                warning
            )
        }
        return (
            accent.opacity(0.78),
            accentSoft,
            accent
        )
    }
}

struct SurfaceCard<Content: View>: View {
    var padding: CGFloat = 16
    @ViewBuilder var content: () -> Content

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            content()
        }
        .padding(padding)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: AppTheme.cardRadius, style: .continuous)
                .fill(AppTheme.surface)
        )
        .overlay(
            RoundedRectangle(cornerRadius: AppTheme.cardRadius, style: .continuous)
                .strokeBorder(AppTheme.hairline, lineWidth: 1)
        )
    }
}

struct StatusPill: View {
    let title: String
    let color: Color
    var backgroundColor: Color? = nil
    var borderColor: Color? = nil
    var glowingDot: Bool = false

    var body: some View {
        HStack(spacing: 6) {
            Circle()
                .fill(color)
                .frame(width: 6, height: 6)
                .shadow(color: glowingDot ? color.opacity(0.65) : .clear, radius: glowingDot ? 3 : 0)
            Text(title)
                .font(.caption.weight(.medium))
                .foregroundStyle(color)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 4)
        .background(
            Capsule(style: .continuous)
                .fill(backgroundColor ?? color.opacity(0.11))
        )
        .overlay(
            Capsule(style: .continuous)
                .strokeBorder(borderColor ?? color.opacity(0.24), lineWidth: 1)
        )
    }
}

struct DotStatusText: View {
    let title: String
    let color: Color

    var body: some View {
        HStack(spacing: 5) {
            Circle()
                .fill(color)
                .frame(width: 6, height: 6)
            Text(title)
                .font(.caption.weight(.medium))
                .foregroundStyle(color)
                .lineLimit(1)
        }
    }
}

struct SectionEyebrow: View {
    let text: String
    var systemImage: String? = nil

    var body: some View {
        HStack(spacing: 6) {
            if let systemImage {
                Image(systemName: systemImage)
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(AppTheme.textMuted)
            }
            Text(text)
                .font(.subheadline.weight(.medium))
                .foregroundStyle(AppTheme.textSecondary)
        }
    }
}
