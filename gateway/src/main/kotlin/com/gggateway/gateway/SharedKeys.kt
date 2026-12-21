package com.gggateway.gateway

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import java.security.SecureRandom
import java.time.Instant
import java.time.ZoneId
import java.util.Locale
import java.util.UUID

enum class SharedKeyStatus(val label: String) {
    ACTIVE("有效"),
    DISABLED("已停用"),
    EXPIRED("已过期"),
    EXHAUSTED("次数用完"),
}

@Serializable
data class SharedApiKey(
    val id: String = UUID.randomUUID().toString(),
    val label: String = SharedApiKeys.DEFAULT_LABEL,
    val code: String = "",
    val enabled: Boolean = true,
    /** 是否保存该 Key 的请求与响应报文；关闭后只保留调用记录与用量统计。 */
    val saveCaptures: Boolean = true,
    /** null means unlimited. */
    val maxRequests: Long? = null,
    val usedRequests: Long = 0,
    /** null means never expires. */
    val expiresAt: Long? = null,
    /** 每天定时自动刷新：是否开启（默认关闭）。 */
    val dailyRefreshEnabled: Boolean = false,
    /** 每天自动刷新时间点（当天 0 点起的分钟数，0..1439）。 */
    val dailyRefreshMinuteOfDay: Int? = null,
    /** 到点刷新时是否同时生成全新 Key 字符串（旧 Key 立即失效）。 */
    val dailyRefreshRotateKey: Boolean = false,
    /** 最近一次已执行的定时刷新本地日期（yyyy-MM-dd），用于避免同一天重复执行并支持补刷。 */
    val dailyRefreshLastDate: String? = null,
    /** null means unlimited. */
    val requestsPerMinute: Int? = null,
    /** Estimated input context token limit; null means unlimited. */
    val maxInputTokens: Int? = null,
    /** null permits every model, an empty list permits none. */
    val allowedModels: List<String>? = null,
    /** null permits every account, an empty list permits none. */
    val allowedAccounts: List<String>? = null,
    /** null permits every account tier, an empty list permits none. */
    val allowedTiers: List<AccountTier>? = null,
    val createdAt: Long = System.currentTimeMillis(),
    val lastUsedAt: Long? = null,
) {
    fun status(now: Long = System.currentTimeMillis()): SharedKeyStatus = when {
        !enabled -> SharedKeyStatus.DISABLED
        expiresAt != null && now >= expiresAt -> SharedKeyStatus.EXPIRED
        maxRequests != null && usedRequests >= maxRequests -> SharedKeyStatus.EXHAUSTED
        else -> SharedKeyStatus.ACTIVE
    }

    fun allowsModel(model: String): Boolean {
        val allowed = allowedModelSet() ?: return true
        return Catalog.canonicalUpstreamModel(model) in allowed
    }

    fun allowedModelSet(): Set<String>? = allowedModels?.mapTo(HashSet()) { Catalog.canonicalUpstreamModel(it) }

    fun allowsAccount(account: Account): Boolean =
        (allowedAccounts == null || account.id in allowedAccounts) &&
            (allowedTiers == null || account.tier.quotaTier in allowedTiers)

    fun normalized(): SharedApiKey = copy(
        label = SharedApiKeys.normalizeLabel(label),
        code = SharedApiKeys.normalizeCode(code),
        maxRequests = maxRequests?.takeIf { it > 0 },
        usedRequests = usedRequests.coerceAtLeast(0),
        dailyRefreshMinuteOfDay = dailyRefreshMinuteOfDay?.takeIf { it in 0..1439 },
        dailyRefreshLastDate = dailyRefreshLastDate?.trim()?.takeIf { it.isNotEmpty() },
        requestsPerMinute = requestsPerMinute?.takeIf { it > 0 }?.coerceAtMost(SharedApiKeys.MAX_REQUESTS_PER_MINUTE),
        maxInputTokens = maxInputTokens?.takeIf { it > 0 }?.coerceAtMost(InputContextEstimator.MAX_INPUT_TOKENS),
        allowedModels = allowedModels?.let { models ->
            models.asSequence()
                .map { Catalog.canonicalUpstreamModel(it) }
                .filter { it.isNotEmpty() }
                .distinct()
                .sorted()
                .toList()
        },
        allowedAccounts = allowedAccounts?.let { accounts ->
            accounts.map { it.trim() }.filter { it.isNotEmpty() }.distinct().sorted()
        },
        allowedTiers = allowedTiers?.let { tiers ->
            tiers.filter { it != AccountTier.UNKNOWN }.map { it.quotaTier }.distinct().sortedBy { it.ordinal }
        },
    )
}

object SharedApiKeys {
    const val PREFIX = "JiQi-"
    private const val LEGACY_PREFIX = "sk-"
    const val CODE_LENGTH = 32
    const val DEFAULT_LABEL = "分享 Key"
    const val MAX_REQUESTS_PER_MINUTE = 1_000_000
    private const val MAX_LABEL_LENGTH = 80
    private const val ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"
    private val random = SecureRandom()

    fun generateCode(taken: Collection<String> = emptyList()): String {
        val used = taken.mapTo(HashSet()) { normalizeCode(it) }
        repeat(16) {
            val candidate = PREFIX + buildString(CODE_LENGTH) {
                repeat(CODE_LENGTH) { append(ALPHABET[random.nextInt(ALPHABET.length)]) }
            }
            if (candidate !in used) return candidate
        }
        throw IllegalStateException("无法生成唯一的分享 Key")
    }

    fun normalizeCode(raw: String): String = LocalApiKey.normalize(raw)

    fun validCode(raw: String): Boolean {
        val code = normalizeCode(raw)
        val prefix = listOf(PREFIX, LEGACY_PREFIX).firstOrNull { code.startsWith(it) } ?: return false
        return code.length > prefix.length && LocalApiKey.valid(code)
    }

    fun normalizeLabel(raw: String): String =
        raw.replace(Regex("[\\r\\n\\t]+"), " ").replace(Regex(" {2,}"), " ").trim()
            .take(MAX_LABEL_LENGTH)
            .ifEmpty { DEFAULT_LABEL }

    internal fun matchCode(keys: List<SharedApiKey>, candidates: List<String>): SharedApiKey? {
        if (candidates.isEmpty()) return null
        return keys.firstOrNull { key ->
            validCode(key.code) && candidates.any { candidate -> LocalApiKey.matches(key.code, candidate) }
        }
    }
}

internal sealed interface GatewayIdentity {
    data object Owner : GatewayIdentity
    data class Shared(val keyId: String) : GatewayIdentity
}

internal class SharedKeyReservation(val keyId: String)

data class SharedKeyDailyRefreshOutcome(
    val keyId: String,
    val label: String,
    val rotated: Boolean,
    val refreshedDate: String,
)

object SharedKeyDailyRefresh {
    const val DEFAULT_MINUTE_OF_DAY = 16 * 60

    fun formatMinuteOfDay(minuteOfDay: Int): String {
        val minute = minuteOfDay.coerceIn(0, 1439)
        return String.format(Locale.ROOT, "%02d:%02d", minute / 60, minute % 60)
    }

    /** 最近一次已到点的刷新日期（本机时区，yyyy-MM-dd）；未到点时为昨天的日期。 */
    fun latestDueDate(minuteOfDay: Int, now: Long, zone: ZoneId = ZoneId.systemDefault()): String {
        val minute = minuteOfDay.coerceIn(0, 1439)
        val local = Instant.ofEpochMilli(now).atZone(zone)
        val todayScheduled = local.toLocalDate().atTime(minute / 60, minute % 60).atZone(zone)
        val due = if (!local.isBefore(todayScheduled)) todayScheduled else todayScheduled.minusDays(1)
        return due.toLocalDate().toString()
    }

    fun isDue(key: SharedApiKey, now: Long, zone: ZoneId = ZoneId.systemDefault()): Boolean {
        if (!key.enabled || !key.dailyRefreshEnabled) return false
        val minute = key.dailyRefreshMinuteOfDay?.takeIf { it in 0..1439 } ?: return false
        if (key.expiresAt != null && now >= key.expiresAt) return false
        return key.dailyRefreshLastDate != latestDueDate(minute, now, zone)
    }
}

/**
 * Enforces per-key access, request rate and request quotas.
 *
 * Quota reservations are in memory; once a request is admitted and a reservation is taken,
 * it always commits one use even when the request fails or is cancelled. Only requests rejected
 * locally before reservation (permissions, rate limit, input context limit, exhaustion) stay free.
 */
internal class SharedKeyGate(
    private val state: GatewayState,
    private val clock: () -> Long = System::currentTimeMillis,
    private val monotonicMs: () -> Long = { System.nanoTime() / 1_000_000L },
    private val onPersistFailure: (Throwable) -> Unit = {},
) {
    private val lock = Mutex()
    private val rateWindows = mutableMapOf<String, ArrayDeque<Long>>()
    private val reserved = mutableMapOf<String, Int>()

    fun requireUsable(keyId: String, now: Long = clock()): SharedApiKey {
        val key = state.snapshot.sharedKeys.firstOrNull { it.id == keyId }
            ?: throw GatewayFailure(403, "分享 Key 不存在或已删除。")
        return when (key.status(now)) {
            SharedKeyStatus.ACTIVE -> key
            SharedKeyStatus.DISABLED -> throw GatewayFailure(403, "分享 Key 已停用。")
            SharedKeyStatus.EXPIRED -> throw GatewayFailure(403, "分享 Key 已过期。")
            SharedKeyStatus.EXHAUSTED -> throw GatewayFailure(403, "分享 Key 使用次数已用完。")
        }
    }

    /** Returns seconds to wait when this attempt exceeds the key's RPM limit, otherwise null. */
    suspend fun consumeRate(keyId: String): Long? = lock.withLock {
        val key = requireUsableLocked(keyId)
        val limit = key.requestsPerMinute ?: return@withLock null
        val now = monotonicMs()
        val window = rateWindows.getOrPut(keyId) { ArrayDeque() }
        while (window.isNotEmpty() && now - window.first() >= RATE_WINDOW_MS) window.removeFirst()
        if (window.size >= limit) {
            val waitMs = (window.first() + RATE_WINDOW_MS - now).coerceAtLeast(1L)
            ((waitMs + 999L) / 1000L).coerceIn(1L, 60L)
        } else {
            window.addLast(now)
            null
        }
    }

    suspend fun reserve(keyId: String): SharedKeyReservation = lock.withLock {
        val key = requireUsableLocked(keyId)
        val max = key.maxRequests
        val active = reserved[keyId] ?: 0
        if (max != null) {
            if (key.usedRequests >= max) throw GatewayFailure(403, "分享 Key 使用次数已用完。")
            if (active >= max - key.usedRequests) throw GatewayFailure(403, "分享 Key 使用次数已用完。")
        }
        reserved[keyId] = active + 1
        SharedKeyReservation(keyId)
    }

    suspend fun settle(reservation: SharedKeyReservation) = withContext(NonCancellable) {
        lock.withLock {
            val active = reserved[reservation.keyId] ?: 0
            if (active <= 1) reserved.remove(reservation.keyId) else reserved[reservation.keyId] = active - 1
            val now = clock()
            try {
                state.update { current -> current.withSharedKeyUse(reservation.keyId, now) }
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                onPersistFailure(error)
                runCatching {
                    state.update(persist = false) { current -> current.withSharedKeyUse(reservation.keyId, now) }
                }.onFailure(onPersistFailure)
            }
        }
    }

    private fun requireUsableLocked(keyId: String): SharedApiKey {
        val key = state.snapshot.sharedKeys.firstOrNull { it.id == keyId }
            ?: throw GatewayFailure(403, "分享 Key 不存在或已删除。")
        return when (key.status(clock())) {
            SharedKeyStatus.ACTIVE -> key
            SharedKeyStatus.DISABLED -> throw GatewayFailure(403, "分享 Key 已停用。")
            SharedKeyStatus.EXPIRED -> throw GatewayFailure(403, "分享 Key 已过期。")
            SharedKeyStatus.EXHAUSTED -> throw GatewayFailure(403, "分享 Key 使用次数已用完。")
        }
    }

    private fun GatewayPreferences.withSharedKeyUse(keyId: String, now: Long): GatewayPreferences = copy(
        sharedKeys = sharedKeys.map { key ->
            if (key.id != keyId) key
            else key.copy(
                usedRequests = if (key.usedRequests == Long.MAX_VALUE) Long.MAX_VALUE else key.usedRequests + 1,
                lastUsedAt = now,
            )
        },
    )

    private companion object {
        const val RATE_WINDOW_MS = 60_000L
    }
}
