package com.gggateway.app

import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SegmentedButton
import androidx.compose.material3.SegmentedButtonDefaults
import androidx.compose.material3.SingleChoiceSegmentedButtonRow
import androidx.compose.material3.Slider
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.gggateway.gateway.CustomTheme
import com.gggateway.gateway.CustomThemeProfile
import kotlinx.coroutines.launch
import java.util.Locale
import kotlin.math.abs
import kotlin.math.atan2
import kotlin.math.cos
import kotlin.math.hypot
import kotlin.math.min
import kotlin.math.roundToInt
import kotlin.math.sin

private enum class ThemeColorRole(val title: String) {
    ACCENT("强调色"),
    BACKGROUND("背景色"),
    SURFACE("卡片背景色"),
    TEXT("主要文字"),
    SECONDARY_TEXT("次要文字"),
}

@Composable
@OptIn(ExperimentalMaterial3Api::class)
internal fun CustomThemeScreen(runtime: BridgeRuntime) {
    val preferences by runtime.state.state.collectAsStateWithLifecycle()
    val theme = preferences.config.customTheme
    val scope = rememberCoroutineScope()
    val context = LocalContext.current
    val toast = LocalToast.current
    val currentDark = isBridgeDarkTheme()
    var editingDark by rememberSaveable { mutableStateOf(currentDark) }
    var editingColor by remember { mutableStateOf<ThemeColorRole?>(null) }
    val profile = theme.profile(editingDark)
    val seeds = resolvedThemeSeeds(editingDark, profile)
    var opacityDraft by rememberSaveable(editingDark, profile.backgroundImage) {
        mutableStateOf(profile.backgroundImageOpacity)
    }

    fun updateTheme(change: (CustomTheme) -> CustomTheme) {
        scope.perform(runtime) { runtime.saveConfig { it.copy(customTheme = change(it.customTheme)) } }
    }

    fun updateProfile(change: (CustomThemeProfile) -> CustomThemeProfile, activate: Boolean = true) {
        updateTheme { current ->
            val next = change(current.profile(editingDark)).normalized()
            val updated = if (editingDark) current.copy(dark = next) else current.copy(light = next)
            if (activate) updated.copy(enabled = true) else updated
        }
    }

    fun saveProfile(activate: Boolean = true, change: (CustomThemeProfile) -> CustomThemeProfile) =
        updateProfile(change, activate)

    fun currentProfile(): CustomThemeProfile {
        val latest = runtime.state.snapshot.config.customTheme
        return latest.profile(editingDark)
    }

    fun removeBackground(oldName: String, replacement: String) {
        if (oldName.isBlank() || oldName == replacement) return
        val latest = runtime.state.snapshot.config.customTheme
        if (latest.light.backgroundImage == oldName || latest.dark.backgroundImage == oldName) return
        runtime.scope.launch { runCatching { ThemeBackgroundStore.delete(context, oldName) } }
    }

    val pickImage = rememberLauncherForActivityResult(ActivityResultContracts.GetContent()) { uri: Uri? ->
        if (uri == null) return@rememberLauncherForActivityResult
        scope.perform(runtime) {
            val oldName = currentProfile().backgroundImage
            val imported = ThemeBackgroundStore.importImage(context, uri)
            try {
                runtime.saveConfig { config ->
                    val current = config.customTheme
                    val next = current.profile(editingDark).copy(backgroundImage = imported).normalized()
                    val updated = if (editingDark) current.copy(dark = next) else current.copy(light = next)
                    config.copy(customTheme = updated.copy(enabled = true))
                }
            } catch (error: Exception) {
                ThemeBackgroundStore.delete(context, imported)
                throw error
            }
            removeBackground(oldName, imported)
            toast("已更新${if (editingDark) "夜间" else "日间"}背景图片")
        }
    }

    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        SectionTitle("主题")
        GatewayCard {
            ToggleSetting(
                "启用自定义主题",
                theme.enabled,
                subtitle = "关闭时使用原版黑白与粉色主题。日间和夜间分别生效。",
            ) { enabled -> updateTheme { it.copy(enabled = enabled) } }
            Text(
                "修改任意颜色或背景图片会自动启用自定义主题；日间/夜间仍由「外观」决定。",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }

        SingleChoiceSegmentedButtonRow(Modifier.fillMaxWidth()) {
            listOf(false to "日间", true to "夜间").forEachIndexed { index, (dark, label) ->
                SegmentedButton(
                    selected = editingDark == dark,
                    onClick = { editingDark = dark },
                    shape = SegmentedButtonDefaults.itemShape(index = index, count = 2),
                ) { Text(label) }
            }
        }

        SectionTitle(if (editingDark) "夜间配色" else "日间配色")
        GatewayCard(contentPadding = 4.dp, spacing = 0.dp) {
            ThemeColorRole.entries.forEachIndexed { index, role ->
                if (index > 0) HorizontalDivider(Modifier.padding(horizontal = 10.dp))
                val color = when (role) {
                    ThemeColorRole.ACCENT -> seeds.accent
                    ThemeColorRole.BACKGROUND -> seeds.background
                    ThemeColorRole.SURFACE -> seeds.surface
                    ThemeColorRole.TEXT -> seeds.text
                    ThemeColorRole.SECONDARY_TEXT -> seeds.secondaryText
                }
                ThemeColorRow(role.title, color) { editingColor = role }
            }
        }
        Text(
            "点击任意颜色打开色盘。未修改的颜色沿用原版主题；其余界面颜色会根据这五项自动配合生成。",
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.padding(horizontal = 2.dp),
        )
        TextButton(
            onClick = {
                saveProfile(activate = false) {
                    it.copy(accent = null, background = null, surface = null, text = null, secondaryText = null)
                }
            },
            enabled = profile.hasColorOverrides,
            modifier = Modifier.align(Alignment.End),
        ) { Text("恢复本模式默认配色") }

        SectionTitle("背景图片")
        GatewayCard {
            Box(
                Modifier.fillMaxWidth().height(140.dp).clip(MaterialTheme.shapes.medium)
                    .background(seeds.background),
                contentAlignment = Alignment.Center,
            ) {
                val bitmap = rememberThemeBackgroundBitmap(context, profile.backgroundImage)
                if (bitmap != null && opacityDraft > 0f) {
                    Image(
                        bitmap = bitmap,
                        contentDescription = null,
                        contentScale = ContentScale.Crop,
                        modifier = Modifier.fillMaxSize().graphicsLayer {
                            alpha = opacityDraft.coerceIn(0f, 1f)
                        },
                    )
                } else {
                    Text(
                        "未设置背景图片",
                        style = MaterialTheme.typography.bodySmall,
                        color = seeds.secondaryText,
                    )
                }
            }
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                FilledTonalButton(
                    onClick = { pickImage.launch("image/*") },
                    modifier = Modifier.weight(1f),
                ) { Text(if (profile.backgroundImage.isBlank()) "选择本地图片" else "更换图片") }
                if (profile.backgroundImage.isNotBlank()) {
                    TextButton(
                        onClick = {
                            scope.perform(runtime) {
                                val oldName = currentProfile().backgroundImage
                                runtime.saveConfig { config ->
                                    val current = config.customTheme
                                    val next = current.profile(editingDark).copy(backgroundImage = "").normalized()
                                    config.copy(customTheme = if (editingDark) current.copy(dark = next) else current.copy(light = next))
                                }
                                removeBackground(oldName, "")
                                toast("已清除背景图片")
                            }
                        },
                    ) { Text("清除") }
                }
            }
            if (profile.backgroundImage.isNotBlank()) {
                Text(
                    "透明度 ${(opacityDraft * 100).roundToInt()}%",
                    style = MaterialTheme.typography.bodySmall.copy(fontFeatureSettings = "tnum"),
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Slider(
                    value = opacityDraft,
                    onValueChange = { opacityDraft = it },
                    onValueChangeFinished = {
                        saveProfile { it.copy(backgroundImageOpacity = opacityDraft) }
                    },
                    valueRange = 0f..1f,
                )
            }
            Text(
                "图片只保存在本机，日间和夜间可分别设置。透明度 0% 完全隐藏，100% 完全不透明。",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
    }

    editingColor?.let { role ->
        val initial = when (role) {
            ThemeColorRole.ACCENT -> seeds.accent
            ThemeColorRole.BACKGROUND -> seeds.background
            ThemeColorRole.SURFACE -> seeds.surface
            ThemeColorRole.TEXT -> seeds.text
            ThemeColorRole.SECONDARY_TEXT -> seeds.secondaryText
        }
        ThemeColorPickerDialog(
            title = "${if (editingDark) "夜间" else "日间"} · ${role.title}",
            initial = initial,
            onDismiss = { editingColor = null },
            onPick = { color ->
                editingColor = null
                val value = color.toArgb().toLong() and 0xFFFFFFFFL
                saveProfile {
                    when (role) {
                        ThemeColorRole.ACCENT -> it.copy(accent = value)
                        ThemeColorRole.BACKGROUND -> it.copy(background = value)
                        ThemeColorRole.SURFACE -> it.copy(surface = value)
                        ThemeColorRole.TEXT -> it.copy(text = value)
                        ThemeColorRole.SECONDARY_TEXT -> it.copy(secondaryText = value)
                    }
                }
            },
        )
    }
}

@Composable
private fun ThemeColorRow(title: String, color: Color, onClick: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().clickable(onClick = onClick).heightIn(min = 52.dp)
            .padding(horizontal = 12.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Box(
            Modifier.size(30.dp).clip(CircleShape).background(color)
                .border(1.dp, MaterialTheme.colorScheme.outlineVariant, CircleShape),
        )
        Column(Modifier.weight(1f)) {
            Text(title, style = MaterialTheme.typography.bodyMedium)
            Text(
                hexColor(color),
                style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        Text("选择", color = MaterialTheme.colorScheme.primary, style = MaterialTheme.typography.labelLarge)
    }
}

@Composable
private fun ThemeColorPickerDialog(
    title: String,
    initial: Color,
    onDismiss: () -> Unit,
    onPick: (Color) -> Unit,
) {
    val initialHsv = remember(initial) { colorToHsv(initial) }
    var hue by remember(initial) { mutableFloatStateOf(initialHsv.hue) }
    var saturation by remember(initial) { mutableFloatStateOf(initialHsv.saturation) }
    var value by remember(initial) { mutableFloatStateOf(initialHsv.value) }
    val selected = hsvColor(hue, saturation, value)
    val hueStops = remember {
        listOf(
            hsvColor(0f, 1f, 1f),
            hsvColor(60f, 1f, 1f),
            hsvColor(120f, 1f, 1f),
            hsvColor(180f, 1f, 1f),
            hsvColor(240f, 1f, 1f),
            hsvColor(300f, 1f, 1f),
            hsvColor(360f, 1f, 1f),
        )
    }
    Dialog(onDismissRequest = onDismiss) {
        Surface(
            Modifier.fillMaxWidth(),
            shape = MaterialTheme.shapes.large,
            color = MaterialTheme.colorScheme.surface,
            tonalElevation = 6.dp,
        ) {
            Column(
                Modifier.padding(20.dp),
                verticalArrangement = Arrangement.spacedBy(14.dp),
            ) {
                Text(title, style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold)
                Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) {
                    Canvas(
                        Modifier.fillMaxWidth().padding(horizontal = 12.dp).aspectRatio(1f)
                            .pointerInput(Unit) {
                                awaitEachGesture {
                                    val down = awaitFirstDown(requireUnconsumed = false)
                                    fun update(position: Offset) {
                                        val center = Offset(size.width / 2f, size.height / 2f)
                                        val radius = min(size.width, size.height) / 2f
                                        if (radius <= 0f) return
                                        val dx = position.x - center.x
                                        val dy = position.y - center.y
                                        hue = ((Math.toDegrees(atan2(dy.toDouble(), dx.toDouble())) + 360.0) % 360.0).toFloat()
                                        saturation = (hypot(dx, dy) / radius).coerceIn(0f, 1f)
                                    }
                                    update(down.position)
                                    down.consume()
                                    while (true) {
                                        val event = awaitPointerEvent()
                                        val change = event.changes.firstOrNull() ?: break
                                        if (!change.pressed) break
                                        update(change.position)
                                        change.consume()
                                    }
                                }
                            },
                    ) {
                        val center = Offset(size.width / 2f, size.height / 2f)
                        val radius = min(size.width, size.height) / 2f
                        drawCircle(
                            brush = Brush.sweepGradient(colors = hueStops, center = center),
                            radius = radius,
                            center = center,
                        )
                        drawCircle(
                            brush = Brush.radialGradient(
                                colors = listOf(Color.White, Color.White.copy(alpha = 0f)),
                                center = center,
                                radius = radius,
                            ),
                            radius = radius,
                            center = center,
                        )
                        val radians = Math.toRadians(hue.toDouble())
                        val marker = Offset(
                            center.x + cos(radians).toFloat() * saturation * radius,
                            center.y + sin(radians).toFloat() * saturation * radius,
                        )
                        val markerRadius = 8.dp.toPx()
                        drawCircle(Color.White, markerRadius, marker)
                        drawCircle(
                            Color.Black.copy(alpha = 0.55f),
                            markerRadius,
                            marker,
                            style = Stroke(width = 1.5.dp.toPx()),
                        )
                    }
                }
                Row(
                    Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Box(
                        Modifier.size(44.dp).clip(CircleShape).background(selected)
                            .border(1.dp, MaterialTheme.colorScheme.outlineVariant, CircleShape),
                    )
                    Column(Modifier.weight(1f)) {
                        Text("当前颜色", style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant)
                        Text(hexColor(selected), style = MaterialTheme.typography.bodyMedium,
                            fontFamily = FontFamily.Monospace, fontWeight = FontWeight.SemiBold)
                    }
                }
                Text("亮度", style = MaterialTheme.typography.labelMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant)
                Slider(
                    value = value,
                    onValueChange = { value = it },
                    valueRange = 0f..1f,
                )
                Row(
                    Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.End,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    TextButton(onClick = onDismiss) { Text("取消") }
                    Spacer(Modifier.width(6.dp))
                    FilledTonalButton(onClick = { onPick(selected) }) { Text("确定") }
                }
            }
        }
    }
}

private data class HsvColor(val hue: Float, val saturation: Float, val value: Float)

private fun colorToHsv(color: Color): HsvColor {
    val r = color.red
    val g = color.green
    val b = color.blue
    val max = maxOf(r, g, b)
    val min = minOf(r, g, b)
    val delta = max - min
    val hue = when {
        delta == 0f -> 0f
        max == r -> 60f * (((g - b) / delta) % 6f)
        max == g -> 60f * (((b - r) / delta) + 2f)
        else -> 60f * (((r - g) / delta) + 4f)
    }.let { if (it < 0f) it + 360f else it }
    val saturation = if (max == 0f) 0f else delta / max
    return HsvColor(hue, saturation, max)
}

private fun hsvColor(hue: Float, saturation: Float, value: Float): Color {
    val h = ((hue % 360f) + 360f) % 360f
    val s = saturation.coerceIn(0f, 1f)
    val v = value.coerceIn(0f, 1f)
    val c = v * s
    val x = c * (1f - abs((h / 60f) % 2f - 1f))
    val m = v - c
    val (r, g, b) = when ((h / 60f).toInt()) {
        0 -> Triple(c, x, 0f)
        1 -> Triple(x, c, 0f)
        2 -> Triple(0f, c, x)
        3 -> Triple(0f, x, c)
        4 -> Triple(x, 0f, c)
        else -> Triple(c, 0f, x)
    }
    return Color(r + m, g + m, b + m, 1f)
}

private fun hexColor(color: Color): String {
    val argb = color.toArgb()
    return String.format(Locale.ROOT, "#%06X", argb and 0x00FFFFFF)
}
