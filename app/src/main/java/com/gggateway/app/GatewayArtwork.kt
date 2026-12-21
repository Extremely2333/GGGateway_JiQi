package com.gggateway.app

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.requiredSize
import androidx.compose.foundation.layout.size
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.clipPath
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.graphics.drawscope.translate
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import kotlin.math.PI
import kotlin.math.acos
import kotlin.math.asin
import kotlin.math.atan2
import kotlin.math.cos
import kotlin.math.hypot
import kotlin.math.min
import kotlin.math.sin
import kotlin.math.sqrt
import kotlin.math.tan

private data class BrandMarkBands(val outer: Color, val middle: Color, val inner: Color)
private data class ServiceButtonColors(val outer: Color, val pad: Color, val icon: Color)

private fun brandStarColor(dark: Boolean): Color = if (dark) Color(0xFFFFD95A) else Color(0xFFF2BD2E)

private fun brandMarkBands(dark: Boolean): BrandMarkBands = if (dark) {
    BrandMarkBands(Color(0xFFA9CBFF), Color(0xFF6897E6), Color(0xFF31538C))
} else {
    BrandMarkBands(Color(0xFF2F6FE0), Color(0xFF77AEFF), Color(0xFFC7E1FF))
}

@Composable
private fun serviceButtonColors(running: Boolean, starting: Boolean): ServiceButtonColors {
    val scheme = MaterialTheme.colorScheme
    val dark = isBridgeDarkTheme()
    val base = scheme.surface
    fun pad(tint: Color): Color = mixButtonTint(base, tint, if (dark) 0.18f else 0.12f)
    return when {
        running -> ServiceButtonColors(scheme.error.copy(alpha = 0.78f), pad(scheme.error), scheme.error)
        starting -> ServiceButtonColors(scheme.tertiary.copy(alpha = 0.78f), pad(scheme.tertiary), scheme.tertiary)
        else -> ServiceButtonColors(scheme.primary.copy(alpha = 0.78f), pad(scheme.primary), scheme.primary)
    }
}

private fun mixButtonTint(base: Color, tint: Color, fraction: Float): Color {
    val amount = fraction.coerceIn(0f, 1f)
    return Color(
        red = base.red + (tint.red - base.red) * amount,
        green = base.green + (tint.green - base.green) * amount,
        blue = base.blue + (tint.blue - base.blue) * amount,
        alpha = 1f,
    )
}

private object GatewayPaths {
    val bandContour: Path by lazy {
        val c = 60f
        val r0 = 39.75f
        val r3 = 13.0f
        val a0 = -45.0
        val yTop = 57.5f
        val ro = 5.2f
        val ri = 2.8f

        fun rad(deg: Double) = deg * PI / 180.0
        fun deg(r: Double) = r * 180.0 / PI
        fun px(cx: Float, r: Float, angleDeg: Double) = cx + (r * cos(rad(angleDeg))).toFloat()
        fun py(cy: Float, r: Float, angleDeg: Double) = cy + (r * sin(rad(angleDeg))).toFloat()

        val ang1 = a0 - deg(asin((ro / (r0 - ro)).toDouble()))
        val ang2 = a0 - deg(asin((ri / (r3 + ri)).toDouble()))
        val dy3 = (yTop + ro) - c
        val dx3 = sqrt((r0 - ro) * (r0 - ro) - dy3 * dy3)
        val ang3 = deg(atan2(dy3.toDouble(), dx3.toDouble()))
        val dy4 = (yTop + ri) - c
        val dx4 = sqrt((r3 + ri) * (r3 + ri) - dy4 * dy4)
        val ang4 = deg(atan2(dy4.toDouble(), dx4.toDouble()))

        val c1x = px(c, r0 - ro, ang1)
        val c1y = py(c, r0 - ro, ang1)
        val c2x = px(c, r3 + ri, ang2)
        val c2y = py(c, r3 + ri, ang2)
        val c3x = c + dx3
        val c3y = yTop + ro
        val c4x = c + dx4
        val c4y = yTop + ri

        Path().apply {
            moveTo(px(c1x, ro, 45.0), py(c1y, ro, 45.0))
            arcTo(Rect(c1x - ro, c1y - ro, c1x + ro, c1y + ro), 45f, (ang1 - 45.0).toFloat(), false)
            arcTo(Rect(c - r0, c - r0, c + r0, c + r0), ang1.toFloat(), (-(360.0 - (ang3 - ang1))).toFloat(), false)
            arcTo(Rect(c3x - ro, c3y - ro, c3x + ro, c3y + ro), ang3.toFloat(), (-90.0 - ang3).toFloat(), false)
            lineTo(c4x, yTop)
            arcTo(Rect(c4x - ri, c4y - ri, c4x + ri, c4y + ri), -90f, ((ang4 - 180.0) - (-90.0)).toFloat(), false)
            arcTo(Rect(c - r3, c - r3, c + r3, c + r3), ang4.toFloat(), ((360.0 + ang2) - ang4).toFloat(), false)
            arcTo(Rect(c2x - ri, c2y - ri, c2x + ri, c2y + ri), (ang2 + 180.0).toFloat(), (45.0 - (ang2 + 180.0)).toFloat(), false)
            close()
        }
    }

    val headerStar: Path by lazy { fourPointStar(96f, 24f, 13.5f, 0.36f) }
    val buttonStar: Path by lazy { fourPointStar(50.6f, 3.4f, 7.4f, 0.32f) }

    val brokenFrame: Path by lazy {
        val r = 14.5f
        Path().apply {
            moveTo(38.3f, 1.2f)
            lineTo(15.7f, 1.2f)
            arcTo(Rect(1.2f, 1.2f, 1.2f + 2 * r, 1.2f + 2 * r), -90f, -90f, false)
            lineTo(1.2f, 38.3f)
            arcTo(Rect(1.2f, 52.8f - 2 * r, 1.2f + 2 * r, 52.8f), 180f, -90f, false)
            lineTo(38.3f, 52.8f)
            arcTo(Rect(52.8f - 2 * r, 52.8f - 2 * r, 52.8f, 52.8f), 90f, -90f, false)
            lineTo(52.8f, 15.7f)
        }
    }

    val playTriangle: Path by lazy {
        val cx = 27.0
        val cy = 27.0
        val visH = 23.8
        val visW = visH * 0.88
        val r = 3.0
        val dxOpt = 1.5
        var a = visH / 2.0
        var w = visW
        repeat(8) {
            val alpha = atan2(a, w)
            val d0 = r / tan((PI / 2.0 - alpha) / 2.0)
            a = visH / 2.0 + d0 - r
            w = visW + r / sin(alpha) - r
        }
        val xL = cx + dxOpt - visW / 2.0
        roundedPolygon(
            listOf(
                xL to (cy - a),
                (xL + w) to cy,
                xL to (cy + a),
            ),
            r,
        )
    }

    fun fourPointStar(cx: Float, cy: Float, radius: Float, innerRatio: Float): Path {
        val a = radius * innerRatio
        return Path().apply {
            moveTo(cx, cy - radius)
            cubicTo(cx, cy - a, cx + a, cy, cx + radius, cy)
            cubicTo(cx + a, cy, cx, cy + a, cx, cy + radius)
            cubicTo(cx, cy + a, cx - a, cy, cx - radius, cy)
            cubicTo(cx - a, cy, cx, cy - a, cx, cy - radius)
            close()
        }
    }

    private fun roundedPolygon(pts: List<Pair<Double, Double>>, radius: Double): Path {
        val n = pts.size
        return Path().apply {
            for (i in 0 until n) {
                val p0 = pts[(i - 1 + n) % n]
                val p1 = pts[i]
                val p2 = pts[(i + 1) % n]
                val v1x = p0.first - p1.first
                val v1y = p0.second - p1.second
                val l1 = hypot(v1x, v1y)
                val v2x = p2.first - p1.first
                val v2y = p2.second - p1.second
                val l2 = hypot(v2x, v2y)
                val cosVal = ((v1x * v2x + v1y * v2y) / (l1 * l2)).coerceIn(-1.0, 1.0)
                val half = acos(cosVal) / 2.0
                val dist = minOf(radius / tan(half), l1 * 0.45, l2 * 0.45)
                val sx = (p1.first + v1x / l1 * dist).toFloat()
                val sy = (p1.second + v1y / l1 * dist).toFloat()
                val ex = (p1.first + v2x / l2 * dist).toFloat()
                val ey = (p1.second + v2y / l2 * dist).toFloat()
                if (i == 0) moveTo(sx, sy) else lineTo(sx, sy)
                quadraticTo(p1.first.toFloat(), p1.second.toFloat(), ex, ey)
            }
            close()
        }
    }
}

@Composable
internal fun GatewayBrandMark(modifier: Modifier = Modifier) {
    val dark = isBridgeDarkTheme()
    val bands = brandMarkBands(dark)
    val starColor = brandStarColor(dark)
    Canvas(modifier.aspectRatio(1f)) {
        val s = min(size.width, size.height) / 91.25f
        scale(scaleX = s, scaleY = s, pivot = Offset.Zero) {
            translate(left = -18.25f, top = -10.5f) {
                translate(left = -2f, top = 2f) {
                    clipPath(GatewayPaths.bandContour) {
                        drawCircle(bands.outer, radius = 41f, center = Offset(60f, 60f))
                        drawCircle(bands.middle, radius = 29.5f, center = Offset(60f, 60f))
                        drawCircle(bands.inner, radius = 20.5f, center = Offset(60f, 60f))
                        drawRect(bands.outer, topLeft = Offset(60f, 56.5f), size = Size(42f, 8.5f))
                    }
                }
                drawPath(GatewayPaths.headerStar, color = starColor)
            }
        }
    }
}

@Composable
internal fun GatewayServiceToggleButton(
    running: Boolean,
    starting: Boolean,
    enabled: Boolean,
    onClick: () -> Unit,
) {
    val dark = isBridgeDarkTheme()
    val colors = serviceButtonColors(running, starting)
    val starColor = brandStarColor(dark)
    val interaction = remember { MutableInteractionSource() }
    val pressed by interaction.collectIsPressedAsState()
    val scaleFactor by animateFloatAsState(
        targetValue = if (pressed && enabled) 0.94f else 1f,
        animationSpec = tween(durationMillis = 140),
        label = "serviceButtonScale",
    )
    val label = when {
        running -> "停止服务"
        starting -> "取消启动"
        else -> "启动服务"
    }
    Box(
        modifier = Modifier
            .size(51.dp)
            .graphicsLayer {
                scaleX = scaleFactor
                scaleY = scaleFactor
                alpha = if (enabled) 1f else 0.42f
            }
            .semantics { contentDescription = label }
            .clickable(
                interactionSource = interaction,
                indication = null,
                enabled = enabled,
                role = Role.Button,
                onClick = onClick,
            ),
        contentAlignment = Alignment.Center,
    ) {
        Canvas(Modifier.requiredSize(63.dp)) {
            val bleed = 6.dp.toPx()
            val s = 51.dp.toPx() / 54f
            translate(left = bleed, top = bleed) {
                scale(scaleX = s, scaleY = s, pivot = Offset.Zero) {
                    val padTopLeft = Offset(5f, 5f)
                    val padSize = Size(44f, 44f)
                    val padCorner = CornerRadius(11f, 11f)
                    val frameTopLeft = Offset(1.2f, 1.2f)
                    val frameSize = Size(51.6f, 51.6f)
                    val frameCorner = CornerRadius(14.5f, 14.5f)

                    when {
                        running -> {
                            drawRoundRect(
                                color = colors.outer,
                                topLeft = frameTopLeft,
                                size = frameSize,
                                cornerRadius = frameCorner,
                                style = Stroke(width = 2.2f),
                            )
                            drawRoundRect(colors.pad, topLeft = padTopLeft, size = padSize, cornerRadius = padCorner)
                            drawRoundRect(
                                color = colors.icon,
                                topLeft = Offset(16.25f, 16.25f),
                                size = Size(21.5f, 21.5f),
                                cornerRadius = CornerRadius(5.4f, 5.4f),
                            )
                        }
                        starting -> {
                            drawRoundRect(
                                color = colors.outer,
                                topLeft = frameTopLeft,
                                size = frameSize,
                                cornerRadius = frameCorner,
                                style = Stroke(
                                    width = 2.2f,
                                    cap = StrokeCap.Round,
                                    pathEffect = PathEffect.dashPathEffect(floatArrayOf(10f, 6f), 0f),
                                ),
                            )
                            drawRoundRect(colors.pad, topLeft = padTopLeft, size = padSize, cornerRadius = padCorner)
                            val half = (21.5f - 3.6f) / 2f
                            drawLine(colors.icon, Offset(27f - half, 27f - half), Offset(27f + half, 27f + half), strokeWidth = 3.6f, cap = StrokeCap.Round)
                            drawLine(colors.icon, Offset(27f + half, 27f - half), Offset(27f - half, 27f + half), strokeWidth = 3.6f, cap = StrokeCap.Round)
                        }
                        else -> {
                            drawPath(GatewayPaths.brokenFrame, color = colors.outer, style = Stroke(width = 2.2f, cap = StrokeCap.Round))
                            drawRoundRect(colors.pad, topLeft = padTopLeft, size = padSize, cornerRadius = padCorner)
                            drawPath(GatewayPaths.playTriangle, color = colors.icon)
                            drawPath(GatewayPaths.buttonStar, color = starColor)
                        }
                    }
                }
            }
        }
    }
}
