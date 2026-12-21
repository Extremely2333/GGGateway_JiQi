package com.gggateway.app

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import com.gggateway.gateway.GatewayPreferences
import kotlinx.serialization.json.Json
import java.io.FileNotFoundException
import java.io.IOException
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

internal class SettingsKeyUnavailable : IOException("本地设置的加密密钥不可用。")

class ProtectedSettings(context: Context) {
    private enum class KeySlot(val version: Byte) {
        ORIGINAL(1), RECOVERY(2);

        val alias: String get() = "gggateway.settings.v$version"
        val marker: ByteArray get() = byteArrayOf('P'.code.toByte(), 'G'.code.toByte(), version)
    }

    private val file = AtomicFile(context.noBackupFilesDir.resolve("gateway-settings.bin"))
    private val codec = Json { ignoreUnknownKeys = true; encodeDefaults = true; coerceInputValues = true }
    private var activeSlot = KeySlot.ORIGINAL

    @Synchronized
    fun loadOrCreate(): GatewayPreferences {
        val stored = readStored()
        if (stored == null) return GatewayPreferences().also(::save)
        val slot = slotFor(stored) ?: throw IOException("无法识别加密设置文件。")
        activeSlot = slot
        val decoded = decode(stored, slot, keyStore())
        val settings = decoded.copy(config = decoded.config.normalized())
        if (settings != decoded) save(settings)
        return settings
    }

    @Synchronized
    fun save(value: GatewayPreferences) {
        val store = keyStore()
        val key = store.getKey(activeSlot.alias, null) as? SecretKey
        if (key == null && file.baseFile.exists()) throw SettingsKeyUnavailable()
        write(value, activeSlot, key ?: generate(activeSlot))
    }

    @Synchronized
    fun reset(): GatewayPreferences {
        val previous = try {
            file.openRead().use { input -> slotFor(ByteArray(3) { input.read().toByte() }) } ?: activeSlot
        } catch (error: FileNotFoundException) {
            if (file.baseFile.exists()) throw error
            activeSlot
        }
        val replacement = if (previous == KeySlot.ORIGINAL) KeySlot.RECOVERY else KeySlot.ORIGINAL
        val store = keyStore()
        store.deleteEntry(replacement.alias)
        val fresh = GatewayPreferences()
        write(fresh, replacement, generate(replacement))
        val committed = readStored() ?: throw IOException("未能保存新的本地设置。")
        if (slotFor(committed) != replacement || decode(committed, replacement, store) != fresh) {
            throw IOException("未能验证新的本地设置。")
        }
        activeSlot = replacement
        runCatching { store.deleteEntry(previous.alias) }
        return fresh
    }

    private fun readStored(): ByteArray? = try {
        file.openRead().use {
            if (it.channel.size() > MAX_BYTES) throw IOException("加密设置文件超过大小限制。")
            it.readBytes()
        }
    } catch (error: FileNotFoundException) {
        if (file.baseFile.exists()) throw error
        null
    }

    private fun slotFor(stored: ByteArray): KeySlot? = KeySlot.entries.firstOrNull { slot ->
        val marker = slot.marker
        stored.size >= marker.size && stored.copyOf(marker.size).contentEquals(marker)
    }

    private fun decode(stored: ByteArray, slot: KeySlot, store: KeyStore): GatewayPreferences {
        val marker = slot.marker
        val offset = marker.size + IV_BYTES
        if (stored.size < offset + 16) throw IOException("加密设置文件不完整。")
        val key = store.getKey(slot.alias, null) as? SecretKey ?: throw SettingsKeyUnavailable()
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, stored.copyOfRange(marker.size, offset)))
        cipher.updateAAD(marker)
        return codec.decodeFromString<GatewayPreferences>(cipher.doFinal(stored, offset, stored.size - offset).decodeToString())
    }

    private fun write(value: GatewayPreferences, slot: KeySlot, key: SecretKey) {
        val marker = slot.marker
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key)
        cipher.updateAAD(marker)
        check(cipher.iv.size == IV_BYTES)
        val payload = cipher.doFinal(codec.encodeToString(value).toByteArray())
        if (marker.size + cipher.iv.size + payload.size > MAX_BYTES) throw IOException("加密设置文件超过大小限制。")
        val stream = file.startWrite()
        try {
            stream.write(marker)
            stream.write(cipher.iv)
            stream.write(payload)
            file.finishWrite(stream)
        } catch (error: Exception) {
            file.failWrite(stream)
            throw error
        }
    }

    private fun keyStore(): KeyStore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

    private fun generate(slot: KeySlot): SecretKey {
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        generator.init(KeyGenParameterSpec.Builder(slot.alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256).build())
        return generator.generateKey()
    }

    private companion object {
        const val IV_BYTES = 12
        const val MAX_BYTES = 16L * 1024 * 1024
    }
}
