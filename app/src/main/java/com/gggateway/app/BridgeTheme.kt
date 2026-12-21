package com.gggateway.app

import androidx.compose.material3.ColorScheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import com.gggateway.gateway.AccountTier
import com.gggateway.gateway.CustomTheme
import com.gggateway.gateway.CustomThemeProfile

private val DarkBackground = Color(0xFF0A0B0D)

internal val LocalBridgeDarkTheme = staticCompositionLocalOf { false }

internal data class ThemeSeeds(
    val accent: Color,
    val background: Color,
    val surface: Color,
    val text: Color,
    val secondaryText: Color,
)

internal fun defaultThemeSeeds(dark: Boolean) = ThemeSeeds(
    accent = Color(if (dark) 0xFFFF87B3 else 0xFFDD2E6C),
    background = Color(if (dark) 0xFF0A0B0D else 0xFFF2F3F7),
    surface = Color(if (dark) 0xFF16171B else 0xFFFFFFFF),
    text = Color(if (dark) 0xFFF1F2F4 else 0xFF111318),
    secondaryText = Color(if (dark) 0xFFA0A5AE else 0xFF5B606A),
)

internal fun resolvedThemeSeeds(dark: Boolean, profile: CustomThemeProfile): ThemeSeeds {
    val defaults = defaultThemeSeeds(dark)
    return ThemeSeeds(
        accent = profile.accent?.let { Color(it) } ?: defaults.accent,
        background = profile.background?.let { Color(it) } ?: defaults.background,
        surface = profile.surface?.let { Color(it) } ?: defaults.surface,
        text = profile.text?.let { Color(it) } ?: defaults.text,
        secondaryText = profile.secondaryText?.let { Color(it) } ?: defaults.secondaryText,
    )
}

internal fun bridgeColors(dark: Boolean): ColorScheme {
    val base = if (dark) darkColorScheme() else lightColorScheme()
    val primary = Color(if (dark) 0xFFFF87B3 else 0xFFDD2E6C)
    val text = Color(if (dark) 0xFFF1F2F4 else 0xFF111318)
    val secondaryText = Color(if (dark) 0xFFA0A5AE else 0xFF5B606A)
    val surface = Color(if (dark) 0xFF16171B else 0xFFFFFFFF)
    val secondarySurface = Color(if (dark) 0xFF202126 else 0xFFF2F3F7)
    val tertiarySurface = Color(if (dark) 0xFF2C2E35 else 0xFFE8EAF0)
    val recessedSurface = Color(if (dark) 0xFF101115 else 0xFFF4F5F8)
    val warning = Color(if (dark) 0xFFFF9F38 else 0xFFEA7300)
    val danger = Color(if (dark) 0xFFF06A72 else 0xFFE02424)
    val border = if (dark) Color.White else text
    val accentContrast = if (dark) Color(0xFF2A0C1A) else Color.White
    val accentSoft = primary.copy(alpha = if (dark) 0.14f else 0.10f)
    return base.copy(
        primary = primary,
        onPrimary = accentContrast,
        primaryContainer = accentSoft,
        onPrimaryContainer = primary,
        secondary = primary,
        onSecondary = accentContrast,
        secondaryContainer = accentSoft,
        onSecondaryContainer = primary,
        tertiary = warning,
        onTertiary = if (dark) Color(0xFF251B10) else Color.White,
        tertiaryContainer = warning.copy(alpha = if (dark) 0.14f else 0.11f),
        onTertiaryContainer = warning,
        error = danger,
        onError = if (dark) Color(0xFF2A1418) else Color.White,
        errorContainer = danger.copy(alpha = if (dark) 0.14f else 0.10f),
        onErrorContainer = danger,
        background = if (dark) DarkBackground else secondarySurface,
        onBackground = text,
        surface = surface,
        onSurface = text,
        surfaceVariant = tertiarySurface,
        onSurfaceVariant = secondaryText,
        surfaceContainerLowest = recessedSurface,
        surfaceContainerLow = secondarySurface,
        surfaceContainer = secondarySurface,
        surfaceContainerHigh = tertiarySurface,
        surfaceContainerHighest = tertiarySurface,
        surfaceDim = recessedSurface,
        surfaceBright = surface,
        surfaceTint = primary,
        outline = Color(if (dark) 0xFF8E949E else 0xFF747984),
        outlineVariant = border.copy(alpha = if (dark) 0.06f else 0.08f),
        inverseSurface = if (dark) Color(0xFFF2F3F7) else Color(0xFF202126),
        inverseOnSurface = if (dark) Color(0xFF111318) else Color(0xFFF1F2F4),
        inversePrimary = Color(if (dark) 0xFFDD2E6C else 0xFFFF87B3),
    )
}

internal fun bridgeColors(dark: Boolean, customTheme: CustomTheme): ColorScheme {
    if (!customTheme.enabled) return bridgeColors(dark)
    val profile = customTheme.profile(dark)
    if (!profile.hasColorOverrides) return bridgeColors(dark)
    return customColors(dark, resolvedThemeSeeds(dark, profile))
}

private fun customColors(dark: Boolean, seeds: ThemeSeeds): ColorScheme {
    val base = if (dark) darkColorScheme() else lightColorScheme()
    val accent = seeds.accent
    val background = seeds.background
    val surface = seeds.surface
    val text = seeds.text
    val secondaryText = seeds.secondaryText
    val accentContrast = if (relativeLuminance(accent) > 0.55f) Color(0xFF1A1A1A) else Color.White
    val accentSoft = accent.copy(alpha = if (dark) 0.14f else 0.10f)
    val warning = Color(if (dark) 0xFFFF9F38 else 0xFFEA7300)
    val danger = Color(if (dark) 0xFFF06A72 else 0xFFE02424)
    val raised = mixColors(surface, text, if (dark) 0.06f else 0.04f)
    val high = mixColors(surface, text, if (dark) 0.13f else 0.10f)
    val recessed = mixColors(background, surface, 0.32f)
    val outline = mixColors(background, text, 0.55f)
    val border = text.copy(alpha = if (dark) 0.06f else 0.08f)
    return base.copy(
        primary = accent,
        onPrimary = accentContrast,
        primaryContainer = accentSoft,
        onPrimaryContainer = accent,
        secondary = accent,
        onSecondary = accentContrast,
        secondaryContainer = accentSoft,
        onSecondaryContainer = accent,
        tertiary = warning,
        onTertiary = if (dark) Color(0xFF251B10) else Color.White,
        tertiaryContainer = warning.copy(alpha = if (dark) 0.14f else 0.11f),
        onTertiaryContainer = warning,
        error = danger,
        onError = if (dark) Color(0xFF2A1418) else Color.White,
        errorContainer = danger.copy(alpha = if (dark) 0.14f else 0.10f),
        onErrorContainer = danger,
        background = background,
        onBackground = text,
        surface = surface,
        onSurface = text,
        surfaceVariant = high,
        onSurfaceVariant = secondaryText,
        surfaceContainerLowest = recessed,
        surfaceContainerLow = raised,
        surfaceContainer = raised,
        surfaceContainerHigh = high,
        surfaceContainerHighest = high,
        surfaceDim = background,
        surfaceBright = surface,
        surfaceTint = accent,
        outline = outline,
        outlineVariant = border,
        inverseSurface = text,
        inverseOnSurface = background,
        inversePrimary = accent,
    )
}

private fun relativeLuminance(color: Color): Float =
    0.2126f * color.red + 0.7152f * color.green + 0.0722f * color.blue

private fun mixColors(from: Color, to: Color, fraction: Float): Color {
    val amount = fraction.coerceIn(0f, 1f)
    return Color(
        red = from.red + (to.red - from.red) * amount,
        green = from.green + (to.green - from.green) * amount,
        blue = from.blue + (to.blue - from.blue) * amount,
        alpha = 1f,
    )
}

@Composable
private fun themeColor(light: Long, dark: Long): Color =
    Color(if (LocalBridgeDarkTheme.current) dark else light)

@Composable
internal fun strongBorderColor(): Color =
    MaterialTheme.colorScheme.outlineVariant.copy(alpha = if (LocalBridgeDarkTheme.current) 0.12f else 0.14f)

@Composable
internal fun positive(): Color = themeColor(0xFF1D8A4B, 0xFF47C27E)

@Composable
internal fun pendingAccountColor(): Color = MaterialTheme.colorScheme.tertiary

@Composable
internal fun isBridgeDarkTheme(): Boolean = LocalBridgeDarkTheme.current

@Composable
internal fun progressTrackColor(): Color =
    if (isBridgeDarkTheme()) Color.White.copy(alpha = 0.10f) else Color(0xFF111318).copy(alpha = 0.08f)

@Composable
internal fun thinkingColor(): Color = themeColor(0xFFEA7300, 0xFFFF9F38)

@Composable
internal fun toolInputColor(): Color = themeColor(0xFF7C3AED, 0xFFA78BFA)

@Composable
internal fun captureSyntaxKeyColor(): Color = themeColor(0xFF7A3E9D, 0xFFD7A6F2)

@Composable
internal fun captureSyntaxStringColor(): Color = themeColor(0xFF1D7A55, 0xFF8FD6AE)

@Composable
internal fun captureSyntaxScalarColor(): Color = themeColor(0xFFB0560B, 0xFFF2B37A)

@Composable
internal fun tierColor(tier: AccountTier): Color = when (tier) {
    AccountTier.FREE -> thinkingColor()
    AccountTier.PRO, AccountTier.PRO_TRIAL -> themeColor(0xFF2563EB, 0xFF60A5FA)
    AccountTier.ULTRA, AccountTier.ULTRA_TRIAL -> themeColor(0xFFDC2626, 0xFFF87171)
    AccountTier.UNKNOWN -> MaterialTheme.colorScheme.onSurfaceVariant
}
