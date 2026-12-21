package com.gggateway.app

import android.content.Context
import android.graphics.ImageDecoder
import android.net.Uri
import androidx.compose.foundation.Image
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.produceState
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import com.gggateway.gateway.CustomThemeProfile
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.File
import java.io.IOException
import java.util.UUID

object ThemeBackgroundStore {
    private const val DIRECTORY = "theme-backgrounds"
    private const val MAX_BYTES = 30L * 1024 * 1024

    fun directory(context: Context): File = File(context.noBackupFilesDir, DIRECTORY).apply { mkdirs() }

    fun file(context: Context, name: String): File? {
        if (name.isBlank() || name.contains('/') || name.contains('\\') || name == "." || name == "..") return null
        val dir = directory(context).canonicalFile
        val target = File(dir, name).canonicalFile
        return target.takeIf { it.parentFile == dir }
    }

    suspend fun importImage(context: Context, uri: Uri): String = withContext(Dispatchers.IO) {
        val name = "${UUID.randomUUID()}.img"
        val target = file(context, name) ?: throw IOException("无法创建背景图片文件。")
        val temp = File(target.parentFile, "$name.tmp")
        try {
            val input = context.contentResolver.openInputStream(uri) ?: throw IOException("无法读取所选图片。")
            input.use { source ->
                temp.outputStream().use { output ->
                    val buffer = ByteArray(64 * 1024)
                    var total = 0L
                    while (true) {
                        val read = source.read(buffer)
                        if (read < 0) break
                        total += read
                        if (total > MAX_BYTES) throw IOException("图片不能超过 30 MB。")
                        output.write(buffer, 0, read)
                    }
                }
            }
            if (!temp.renameTo(target)) throw IOException("无法保存背景图片。")
            name
        } catch (error: Exception) {
            temp.delete()
            target.delete()
            throw error
        }
    }

    suspend fun delete(context: Context, name: String) = withContext(Dispatchers.IO) {
        file(context, name)?.delete()
    }
}

@Composable
internal fun rememberThemeBackgroundBitmap(context: Context, name: String): ImageBitmap? {
    val bitmap by produceState<ImageBitmap?>(null, name) {
        value = withContext(Dispatchers.IO) {
            if (name.isBlank()) return@withContext null
            val source = ThemeBackgroundStore.file(context, name) ?: return@withContext null
            runCatching {
                val decoderSource = ImageDecoder.createSource(source)
                ImageDecoder.decodeBitmap(decoderSource) { decoder, info, _ ->
                    val maxDimension = 2048
                    var sample = 1
                    while (info.size.width / sample > maxDimension || info.size.height / sample > maxDimension) {
                        sample *= 2
                    }
                    decoder.setTargetSampleSize(sample)
                    decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
                }.asImageBitmap()
            }.getOrNull()
        }
    }
    return bitmap
}

@Composable
internal fun AppThemeBackground(profile: CustomThemeProfile, modifier: Modifier = Modifier) {
    val context = LocalContext.current
    val bitmap = rememberThemeBackgroundBitmap(context, profile.backgroundImage)
    if (bitmap != null && profile.backgroundImageOpacity > 0f) {
        Image(
            bitmap = bitmap,
            contentDescription = null,
            contentScale = ContentScale.Crop,
            modifier = modifier.graphicsLayer { alpha = profile.backgroundImageOpacity.coerceIn(0f, 1f) },
        )
    }
}
