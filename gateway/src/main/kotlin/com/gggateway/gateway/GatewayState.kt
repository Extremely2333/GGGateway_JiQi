package com.gggateway.gateway

import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import java.security.MessageDigest
import java.security.SecureRandom
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.temporal.ChronoUnit
import java.util.Locale
import java.util.UUID
import java.util.concurrent.atomic.AtomicInteger

@Serializable(with = ApiProtocolSerializer::class)
enum class ApiProtocol(val label: String) {
    OPENAI("OpenAI"), GEMINI("Gemini"), DEBUG("Debug");

    companion object {
        fun infer(path: String): ApiProtocol = when {
            path.startsWith("/v1beta/") || path.startsWith("/v1/models/") && ':' in path -> GEMINI
            path.startsWith("/v1/chat/") -> OPENAI
            else -> OPENAI
        }
    }
}

internal object ApiProtocolSerializer : StoredEnumSerializer<ApiProtocol>("ApiProtocol", ApiProtocol.entries, ApiProtocol.DEBUG)

@Serializable(with = AccountTierSerializer::class)
enum class AccountTier(val label: String) {
    UNKNOWN("未知"), FREE("Free"), PRO_TRIAL("ProTrial"), PRO("Pro"), ULTRA_TRIAL("UltraTrial"), ULTRA("Ultra");

    val isTrial: Boolean
        get() = this == PRO_TRIAL || this == ULTRA_TRIAL

    val quotaTier: AccountTier
        get() = when (this) {
            PRO, PRO_TRIAL -> PRO
            ULTRA, ULTRA_TRIAL -> ULTRA
            FREE, UNKNOWN -> FREE
        }

    val headerValue: String?
        get() = when (this) {
            PRO, PRO_TRIAL -> "TIER1"
            ULTRA, ULTRA_TRIAL -> "TIER2"
            FREE, UNKNOWN -> null
        }

    fun mergingHeaderTier(headerTier: AccountTier): AccountTier {
        if (headerTier == UNKNOWN) return this
        if (isTrial && quotaTier == headerTier.quotaTier) return this
        return headerTier
    }

    companion object {
        val quotaTiers: List<AccountTier> = listOf(FREE, PRO, ULTRA)

        fun fromCode(code: Int?, isPaid: Boolean = true) = when (code) {
            0, 3 -> FREE
            1 -> if (isPaid) PRO else PRO_TRIAL
            2 -> if (isPaid) ULTRA else ULTRA_TRIAL
            else -> UNKNOWN
        }

        fun parseBenefitTier(raw: String): AccountTier {
            val root = runCatching { parseJson(raw) }.getOrNull() as? kotlinx.serialization.json.JsonArray ?: return UNKNOWN
            val first = root.firstOrNull()
            if (first == null || first is kotlinx.serialization.json.JsonNull) return FREE
            val paidField = root.getOrNull(2)
            val isPaid = when {
                paidField == null || paidField is kotlinx.serialization.json.JsonNull -> true
                paidField.boolean != null -> paidField.boolean!!
                paidField.integer != null -> paidField.integer != 0
                else -> true
            }
            return fromCode(first.integer, isPaid = isPaid)
        }

        fun fromHeader(header: String?) = when (header?.trim()?.uppercase(Locale.ROOT)) {
            "TIER0" -> FREE
            "TIER1" -> PRO
            "TIER2" -> ULTRA
            else -> UNKNOWN
        }

        fun fromRawOrLegacy(raw: String): AccountTier = when (raw.trim().lowercase(Locale.ROOT)) {
            "free", "plus", "tier0" -> FREE
            "protrial", "pro_trial", "pro-trial" -> PRO_TRIAL
            "pro", "tier1" -> PRO
            "ultratrial", "ultra_trial", "ultra-trial" -> ULTRA_TRIAL
            "ultra", "tier2" -> ULTRA
            else -> UNKNOWN
        }
    }
}

internal object AccountTierSerializer : StoredEnumSerializer<AccountTier>("AccountTier", AccountTier.entries, AccountTier.UNKNOWN) {
    override fun deserialize(decoder: kotlinx.serialization.encoding.Decoder): AccountTier {
        val raw = decoder.decodeString()
        val legacy = AccountTier.fromRawOrLegacy(raw)
        if (legacy != AccountTier.UNKNOWN) return legacy
        return AccountTier.entries.firstOrNull { it.name.equals(raw, ignoreCase = true) } ?: AccountTier.UNKNOWN
    }
}

@Serializable
enum class RoutingStrategy(val label: String) { STICKY("粘性调度"), ROUND_ROBIN("轮询调度") }

@Serializable(with = SignerModeSerializer::class)
enum class SignerMode(val label: String, val summary: String) {
    WAA_BRIDGE("轻量 WAA 桥接", "仅在极简空壳 WebView 中运行官方 WAA 签名脚本，内存占用更低、启动更快。"),
    FULL_PAGE("完整网页兼容", "在后台加载完整 AI Studio 网页并挂钩签名，轻量模式异常时可切换回此模式。"),
}

internal object SignerModeSerializer : StoredEnumSerializer<SignerMode>("SignerMode", SignerMode.entries, SignerMode.WAA_BRIDGE)

@Serializable
enum class Appearance(val label: String) { SYSTEM("跟随系统"), LIGHT("浅色"), DARK("深色") }

@Serializable(with = OverlayStyleSerializer::class)
enum class OverlayStyle(val label: String) {
    ORB("状态悬浮球"),
    STEALTH_DOT("隐藏窗口"),
}

internal object OverlayStyleSerializer : StoredEnumSerializer<OverlayStyle>("OverlayStyle", OverlayStyle.entries, OverlayStyle.ORB)

object LocalApiKey {
    private const val ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"
    private val random = SecureRandom()
    fun generate() = "gemini-" + buildString(32) { repeat(32) { append(ALPHABET[random.nextInt(ALPHABET.length)]) } }
    fun normalize(key: String) = key.filterNot(Char::isISOControl).trim()
    fun valid(key: String) = key.isNotEmpty() && key.all { it in '!'..'~' }

    fun matches(expected: String, candidate: String?): Boolean {
        val key = normalize(expected)
        return valid(key) && candidate != null && MessageDigest.isEqual(key.toByteArray(), normalize(candidate).toByteArray())
    }
}

@Serializable
data class CustomThemeProfile(
    val accent: Long? = null,
    val background: Long? = null,
    val surface: Long? = null,
    val text: Long? = null,
    val secondaryText: Long? = null,
    val backgroundImage: String = "",
    val backgroundImageOpacity: Float = 1f,
) {
    val hasColorOverrides: Boolean
        get() = listOf(accent, background, surface, text, secondaryText).any { it != null }

    fun normalized(): CustomThemeProfile = copy(
        accent = normalizedColor(accent),
        background = normalizedColor(background),
        surface = normalizedColor(surface),
        text = normalizedColor(text),
        secondaryText = normalizedColor(secondaryText),
        backgroundImage = normalizedImageName(backgroundImage),
        backgroundImageOpacity = if (backgroundImageOpacity.isNaN()) 1f else backgroundImageOpacity.coerceIn(0f, 1f),
    )

    private fun normalizedColor(raw: Long?): Long? =
        raw?.let { (it and 0x00FFFFFFL) or 0xFF000000L }

    private fun normalizedImageName(raw: String): String =
        raw.trim().substringAfterLast('/').substringAfterLast('\\').take(128)
            .takeUnless { it == "." || it == ".." } ?: ""
}

@Serializable
data class CustomTheme(
    val enabled: Boolean = false,
    val light: CustomThemeProfile = CustomThemeProfile(),
    val dark: CustomThemeProfile = CustomThemeProfile(),
) {
    fun profile(dark: Boolean): CustomThemeProfile = if (dark) this.dark else light

    fun normalized(): CustomTheme = copy(light = light.normalized(), dark = dark.normalized())
}

@Serializable
data class GatewayConfig(
    val port: Int = DEFAULT_PORT,
    val ipv6Loopback: Boolean = true,
    val allowLan: Boolean = false,
    val compatibleRoutes: Boolean = true,
    val sseKeepalive: Boolean = true,
    val tunnelPreHeaderKeepalive: Boolean = true,
    val cloudflareTunnelEnabled: Boolean = false,
    val cloudflareTunnelToken: String = "",
    val cloudflareTunnelConnections: Int = 1,
    val apiKey: String = LocalApiKey.generate(),
    val routing: RoutingStrategy = RoutingStrategy.STICKY,
    val autoRetry: Boolean = false,
    val retryCount: Int = 1,
    val retryIntervalMs: Int = 5_000,
    val activeWebViews: Int = 2,
    val signerMode: SignerMode = SignerMode.WAA_BRIDGE,
    val retainInvocations: Boolean = true,
    val invocationDays: Int = 30,
    val invocationLimitMB: Int = 100,
    val retainLogs: Boolean = true,
    val logDays: Int = 30,
    val logLimitMB: Int = 100,
    val saveCaptures: Boolean = false,
    val ownerSaveCaptures: Boolean = true,
    val captureHours: Int = 168,
    val captureLimitMB: Int = 200,
    val floatingOverlay: Boolean = false,
    val overlayStyle: OverlayStyle = OverlayStyle.ORB,
    val appearance: Appearance = Appearance.SYSTEM,
    val customTheme: CustomTheme = CustomTheme(),
) {
    companion object {
        const val DEFAULT_PORT = 18080
        val PORT_RANGE = 1025..65_535
    }

    fun normalized(): GatewayConfig {
        val normalizedKey = LocalApiKey.normalize(apiKey)
        val requiresKey = allowLan || cloudflareTunnelEnabled
        val key = when {
            normalizedKey.isEmpty() && !requiresKey -> ""
            LocalApiKey.valid(normalizedKey) -> normalizedKey
            else -> LocalApiKey.generate()
        }
        val rawTunnel = cloudflareTunnelToken.trim()
        val cleanedTunnel = if (rawTunnel.isEmpty()) "" else (CloudflareTunnelToken.extractRawToken(rawTunnel) ?: rawTunnel)
        val validTunnel = cleanedTunnel.isNotEmpty() && runCatching { CloudflareTunnelToken.parse(cleanedTunnel) }.isSuccess
        return copy(port = port.takeIf { it in PORT_RANGE } ?: DEFAULT_PORT, apiKey = key,
            cloudflareTunnelEnabled = cloudflareTunnelEnabled && validTunnel && LocalApiKey.valid(key),
            cloudflareTunnelToken = cleanedTunnel,
            cloudflareTunnelConnections = cloudflareTunnelConnections.coerceIn(1, 4),
            retryCount = retryCount.coerceIn(1, 5), retryIntervalMs = retryIntervalMs.coerceIn(0, 60_000),
            activeWebViews = activeWebViews.coerceIn(1, 4), invocationDays = invocationDays.coerceIn(1, 365),
            invocationLimitMB = invocationLimitMB.coerceIn(1, 1024),
            logDays = logDays.coerceIn(1, 365), logLimitMB = logLimitMB.coerceIn(1, 1024),
            captureHours = captureHours.coerceIn(1, 24 * 365), captureLimitMB = captureLimitMB.coerceIn(1, 1024),
            customTheme = customTheme.normalized())
    }

    val baseUrl: String get() = "http://127.0.0.1:$port"
}

@Serializable
data class Cooldown(val until: Long = 0, val reason: String = "")

@Serializable
enum class AccountCookieSource { PROFILE, JAR, DEFAULT_WEBVIEW }

@Serializable
data class Account(
    val id: String = UUID.randomUUID().toString(),
    val label: String = "账号",
    val profileId: String = id,
    val enabled: Boolean = true,
    val signedIn: Boolean = false,
    val email: String = "",
    val authUser: Int = 0,
    val tier: AccountTier = AccountTier.UNKNOWN,
    val revision: String = UUID.randomUUID().toString(),
    val verification: String? = null,
    val loginRequired: Boolean = false,
    val successes: Int = 0,
    val failures: Int = 0,
    val cooldowns: Map<String, Cooldown> = emptyMap(),
    val cooldownClearedAt: Long = 0L,
    val models: List<CatalogModel>? = null,
    val cookieSource: AccountCookieSource = AccountCookieSource.PROFILE,
    val storedCookies: List<CookieSeed> = emptyList(),
) {
    val profileName: String get() = "acct_$profileId"
    val available: Boolean get() = enabled && signedIn && !loginRequired && verification == null
    val maskedEmail: String get() = email.map { if (it == '@' || it == '.') it else '*' }.joinToString("")

    fun cooldown(model: String, now: Long = System.currentTimeMillis()): Cooldown? =
        listOfNotNull(cooldowns[""], cooldowns[model]).filter { it.until > now }.maxByOrNull { it.until }

    fun replaceLogin(signedIn: Boolean, email: String = "", authUser: Int = this.authUser): Account = copy(
        signedIn = signedIn, email = email, authUser = authUser, revision = UUID.randomUUID().toString(),
        tier = AccountTier.UNKNOWN, verification = null, loginRequired = false, cooldowns = emptyMap(),
        cooldownClearedAt = System.currentTimeMillis(), models = null,
        storedCookies = emptyList(),
    )
}

@Serializable
data class GatewayPreferences(
    val config: GatewayConfig = GatewayConfig(),
    val accounts: List<Account> = emptyList(),
    val pendingProfileDeletes: Set<String> = emptySet(),
    val regionPause: String? = null,
    val sharedKeys: List<SharedApiKey> = emptyList(),
    val modelAliases: Map<String, String> = emptyMap(),
)

class GatewayState(initial: GatewayPreferences, private val persist: suspend (GatewayPreferences) -> Unit) {
    private val storageLock = Mutex()
    private val cursor = AtomicInteger()
    private val updates = MutableStateFlow(initial)
    val state = updates.asStateFlow()
    val snapshot: GatewayPreferences get() = updates.value

    suspend fun update(persist: Boolean = true, change: (GatewayPreferences) -> GatewayPreferences) = storageLock.withLock {
        val next = change(snapshot)
        if (next != snapshot) withContext(NonCancellable) {
            if (persist) this@GatewayState.persist(next)
            updates.value = next
        }
    }

    suspend fun reloadFromStorage(load: suspend () -> GatewayPreferences) = storageLock.withLock {
        withContext(NonCancellable) {
            updates.value = load()
            cursor.set(0)
        }
    }

    fun account(id: String) = snapshot.accounts.firstOrNull { it.id == id }
    fun matches(account: Account): Boolean = account(account.id)?.revision == account.revision

    suspend fun updateAccount(id: String, revision: String? = null, persist: Boolean = true, change: (Account) -> Account) =
        update(persist = persist) { current ->
            current.copy(accounts = current.accounts.map {
                if (it.id == id && (revision == null || it.revision == revision)) change(it) else it
            })
        }

    suspend fun pruneExpiredCooldowns(now: Long = System.currentTimeMillis()) = update { current ->
        current.copy(accounts = current.accounts.map { account ->
            if (account.cooldowns.values.none { it.until <= now }) account
            else account.copy(cooldowns = account.cooldowns.filterValues { it.until > now })
        })
    }

    suspend fun reorder(accountId: String, destination: Int) {
        update { current ->
            val source = current.accounts.indexOfFirst { it.id == accountId }
            if (source < 0 || destination !in current.accounts.indices || source == destination) return@update current
            current.copy(accounts = current.accounts.toMutableList().apply { add(destination, removeAt(source)) })
        }
        cursor.set(0)
    }

    suspend fun createSharedKey(configure: (String) -> SharedApiKey): SharedApiKey {
        var created: SharedApiKey? = null
        update { current ->
            val taken = current.sharedKeys.mapTo(HashSet()) { it.code }.apply { add(current.config.apiKey) }
            val code = SharedApiKeys.generateCode(taken)
            val key = configure(code).normalized().copy(code = code)
            created = key
            current.copy(sharedKeys = current.sharedKeys + key)
        }
        return checkNotNull(created) { "未能创建分享 Key" }
    }

    suspend fun updateSharedKey(id: String, change: (SharedApiKey) -> SharedApiKey) {
        update { current ->
            current.copy(sharedKeys = current.sharedKeys.map { existing ->
                if (existing.id != id) existing
                else change(existing).normalized().copy(
                    id = existing.id,
                    code = existing.code,
                    usedRequests = existing.usedRequests,
                    createdAt = existing.createdAt,
                    lastUsedAt = existing.lastUsedAt,
                )
            })
        }
    }

    suspend fun deleteSharedKey(id: String) {
        update { current ->
            current.copy(sharedKeys = current.sharedKeys.filterNot { it.id == id })
        }
    }

    suspend fun setModelAlias(canonicalRaw: String, aliasRaw: String?) {
        val canonical = Catalog.canonicalUpstreamModel(canonicalRaw)
        require(canonical.isNotEmpty()) { "模型名称不能为空" }
        val alias = aliasRaw?.let(ModelAliases::normalize)?.takeIf { it.isNotEmpty() }
        update { current ->
            val catalog = Catalog.merge(current.accounts, current.modelAliases - canonical)
            if (catalog.resolve("pg-$canonical") == null) {
                throw GatewayFailure(404, "模型不存在：$canonical")
            }
            val next = if (alias == null) {
                current.modelAliases - canonical
            } else {
                ModelAliases.validate(alias, canonical, catalog)?.let { throw GatewayFailure(400, it) }
                current.modelAliases + (canonical to alias)
            }
            current.copy(modelAliases = next)
        }
    }

    suspend fun resetSharedKeyUsage(id: String) {
        update { current ->
            current.copy(sharedKeys = current.sharedKeys.map {
                if (it.id == id) it.copy(usedRequests = 0) else it
            })
        }
    }

    /**
     * 执行所有已到点的分享 Key「每天定时自动刷新」：清零已使用次数，按设置决定是否换成全新 Key。
     * 已停用、已过期、未开启或今天已执行过的 Key 会被跳过；返回本次实际执行的记录。
     */
    suspend fun applyDueSharedKeyDailyRefreshes(
        now: Long = System.currentTimeMillis(),
        zone: ZoneId = ZoneId.systemDefault(),
    ): List<SharedKeyDailyRefreshOutcome> {
        val outcomes = mutableListOf<SharedKeyDailyRefreshOutcome>()
        update { current ->
            val taken = current.sharedKeys.mapTo(HashSet()) { it.code }.apply { add(current.config.apiKey) }
            var changed = false
            val refreshed = current.sharedKeys.map { key ->
                if (!SharedKeyDailyRefresh.isDue(key, now, zone)) key
                else {
                    changed = true
                    val date = SharedKeyDailyRefresh.latestDueDate(key.dailyRefreshMinuteOfDay ?: return@map key, now, zone)
                    val newCode = if (key.dailyRefreshRotateKey) {
                        SharedApiKeys.generateCode(taken).also { taken.add(it) }
                    } else null
                    outcomes += SharedKeyDailyRefreshOutcome(
                        keyId = key.id,
                        label = key.label.ifBlank { SharedApiKeys.DEFAULT_LABEL },
                        rotated = newCode != null,
                        refreshedDate = date,
                    )
                    key.copy(
                        code = newCode ?: key.code,
                        usedRequests = 0,
                        dailyRefreshLastDate = date,
                    )
                }
            }
            if (changed) current.copy(sharedKeys = refreshed) else current
        }
        return outcomes
    }

    suspend fun regenerateSharedKey(id: String): String? {
        var generated: String? = null
        update { current ->
            if (current.sharedKeys.none { it.id == id }) return@update current
            val taken = current.sharedKeys.asSequence().filter { it.id != id }.map { it.code }.toMutableSet()
                .apply { add(current.config.apiKey) }
            val code = SharedApiKeys.generateCode(taken)
            generated = code
            current.copy(sharedKeys = current.sharedKeys.map { if (it.id == id) it.copy(code = code) else it })
        }
        return generated
    }

    fun candidates(catalog: Catalog, model: String, now: Long = System.currentTimeMillis(), excluding: (String) -> Boolean = { false }): List<Account> {
        val current = snapshot
        val entry = catalog.requestEntry(model) ?: return emptyList()
        val allowed = current.accounts.filter {
            it.available && !excluding(it.id) && it.cooldown(model, now) == null && entry.acceptsRequest(it, catalog.usesDefaults)
        }
        val (listed, rest) = allowed.partition { it.id in entry.accountIds }
        val (unknown, unlisted) = rest.partition { it.models.isNullOrEmpty() }
        val groups = listOf(listed, unknown, unlisted).filter { it.isNotEmpty() }
        val preferred = groups.firstOrNull() ?: return emptyList()
        if (preferred.size == 1 || current.config.routing == RoutingStrategy.STICKY) return groups.flatten()
        val index = Math.floorMod(cursor.getAndIncrement(), preferred.size)
        return preferred.drop(index) + preferred.take(index) + groups.drop(1).flatten()
    }
}

// Allow a missing built-in even after a partial refresh, but never override a known tier restriction.
internal fun CatalogEntry?.acceptsRequest(account: Account, usesDefaults: Boolean): Boolean {
    this ?: return false
    val own = account.models?.firstOrNull { it.name == model.name }
    if (own != null) return own.availableTo(account.tier)
    if (Catalog.isKnownBuiltInModel(model.name)) {
        return model.availableTo(account.tier) && Catalog.builtInTierAllows(model.name, account.tier)
    }
    return accepts(account, usesDefaults)
}

internal fun CatalogEntry?.accepts(account: Account, usesDefaults: Boolean): Boolean {
    this ?: return true
    val directory = account.models?.filterNot { Catalog.isExcludedAlias(it.name) }
    if (!directory.isNullOrEmpty()) return directory.any { it.name == model.name && it.availableTo(account.tier) }
    return (directory == null || usesDefaults) && model.availableTo(account.tier)
}

object QuotaDay {
    private val zone = ZoneId.of("America/Los_Angeles")
    private val clock = DateTimeFormatter.ofPattern("HH:mm", Locale.ROOT)

    fun key(at: Instant = Instant.now()) = at.atZone(zone).toLocalDate().toString()
    fun previousKey(at: Instant = Instant.now()) = at.atZone(zone).toLocalDate().minusDays(1).toString()
    fun start(at: Instant = Instant.now()): Instant = at.atZone(zone).toLocalDate().atStartOfDay(zone).toInstant()
    fun previousStart(at: Instant = Instant.now()): Instant = at.atZone(zone).toLocalDate().minusDays(1).atStartOfDay(zone).toInstant()
    fun next(at: Instant = Instant.now()): Instant = at.atZone(zone).toLocalDate().plusDays(1).atStartOfDay(zone).toInstant()
    internal fun retentionStart(at: Instant, days: Int): Instant =
        at.atZone(zone).toLocalDate().minusDays(days.coerceAtLeast(1).toLong() - 1).atStartOfDay(zone).toInstant()

    fun monthDayHourMinute(at: Instant, localZone: ZoneId = ZoneId.systemDefault()): String {
        val zdt = at.atZone(localZone)
        return "${zdt.monthValue}/${zdt.dayOfMonth} ${clock.format(zdt)}"
    }

    fun cycleRangeText(previous: Boolean, at: Instant = Instant.now(), localZone: ZoneId = ZoneId.systemDefault()): String {
        val windowStart = if (previous) previousStart(at) else start(at)
        val windowEnd = if (previous) start(at) else next(at)
        val startText = monthDayHourMinute(windowStart, localZone)
        val endText = monthDayHourMinute(windowEnd, localZone)
        if (previous) return "$startText – $endText · 已结束"
        val remainingSeconds = ChronoUnit.SECONDS.between(at, windowEnd).coerceAtLeast(0L)
        val hours = remainingSeconds / 3_600
        val minutes = (remainingSeconds % 3_600) / 60
        val resetLabel = if (hours > 0) "$hours 小时 $minutes 分后重置" else "$minutes 分后重置"
        return "$startText – $endText · $resetLabel"
    }

    fun localRefresh(at: Instant = Instant.now(), localZone: ZoneId = ZoneId.systemDefault()): String {
        val reset = next(at).atZone(localZone)
        val day = when (ChronoUnit.DAYS.between(at.atZone(localZone).toLocalDate(), reset.toLocalDate())) {
            0L -> "今日"
            1L -> "明日"
            else -> "后日"
        }
        return "$day ${clock.format(reset)}"
    }
}
