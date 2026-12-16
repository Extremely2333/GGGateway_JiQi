import Foundation

struct CustomThemeProfile: Codable, Equatable, Sendable {
    var accentHex: UInt32? = nil
    var backgroundHex: UInt32? = nil
    var surfaceHex: UInt32? = nil
    var textHex: UInt32? = nil
    var secondaryTextHex: UInt32? = nil
    var backgroundImage: String = ""
    var backgroundImageOpacity: Double = 1.0

    var hasColorOverrides: Bool {
        accentHex != nil || backgroundHex != nil || surfaceHex != nil || textHex != nil || secondaryTextHex != nil
    }

    func normalized() -> CustomThemeProfile {
        CustomThemeProfile(
            accentHex: Self.normalizeColor(accentHex),
            backgroundHex: Self.normalizeColor(backgroundHex),
            surfaceHex: Self.normalizeColor(surfaceHex),
            textHex: Self.normalizeColor(textHex),
            secondaryTextHex: Self.normalizeColor(secondaryTextHex),
            backgroundImage: Self.normalizeImageName(backgroundImage),
            backgroundImageOpacity: backgroundImageOpacity.isFinite ? min(1.0, max(0.0, backgroundImageOpacity)) : 1.0
        )
    }

    private static func normalizeColor(_ raw: UInt32?) -> UInt32? {
        raw.map { $0 & 0x00FFFFFF }
    }

    private static func normalizeImageName(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let lastSegment = trimmed.split(whereSeparator: { $0 == "/" || $0 == "\\" }).last.map(String.init) ?? ""
        let limited = String(lastSegment.prefix(128))
        if limited == "." || limited == ".." { return "" }
        return limited
    }
}

struct CustomTheme: Codable, Equatable, Sendable {
    var enabled: Bool = false
    var light: CustomThemeProfile = CustomThemeProfile()
    var dark: CustomThemeProfile = CustomThemeProfile()

    func profile(isDark: Bool) -> CustomThemeProfile {
        isDark ? dark : light
    }

    mutating func setProfile(_ profile: CustomThemeProfile, isDark: Bool) {
        if isDark {
            dark = profile.normalized()
        } else {
            light = profile.normalized()
        }
    }

    func normalized() -> CustomTheme {
        CustomTheme(enabled: enabled, light: light.normalized(), dark: dark.normalized())
    }
}
