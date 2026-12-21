package com.gggateway.app

import android.app.DatePickerDialog
import android.app.TimePickerDialog
import android.text.format.DateFormat
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Checkbox
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.SegmentedButton
import androidx.compose.material3.SegmentedButtonDefaults
import androidx.compose.material3.SingleChoiceSegmentedButtonRow
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.gggateway.gateway.Account
import com.gggateway.gateway.AccountTier
import com.gggateway.gateway.Catalog
import com.gggateway.gateway.InputContextEstimator
import com.gggateway.gateway.SharedApiKey
import com.gggateway.gateway.SharedApiKeys
import com.gggateway.gateway.SharedKeyDailyRefresh
import com.gggateway.gateway.SharedKeyStatus
import java.util.Calendar

@Composable
internal fun SharedKeysScreen(runtime: BridgeRuntime, nav: BridgeNavigation) {
    val preferences by runtime.state.state.collectAsStateWithLifecycle()
    val keys = preferences.sharedKeys
    val now = deadlineClock(keys.mapNotNull { it.expiresAt })
    val scope = rememberCoroutineScope()
    val toast = LocalToast.current
    val context = LocalContext.current

    fun setEnabled(key: SharedApiKey, enabled: Boolean) {
        scope.perform(runtime) {
            runtime.state.updateSharedKey(key.id) { it.copy(enabled = enabled) }
        }
    }

    LazyColumn(
        Modifier.fillMaxSize(),
        contentPadding = PaddingValues(horizontal = 12.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        item(key = "shared-key-intro") {
            Text(
                "分享 Key 仅能调用接口；每发起一次调用扣 1 次，成功、失败或取消都计入（本地拦截的不扣）。所有 Key 共用本机账号额度。",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.padding(horizontal = 2.dp),
            )
        }
        if (keys.isEmpty()) {
            item(key = "shared-key-empty") {
                GatewayCard(contentPadding = 10.dp, spacing = 6.dp) {
                    Text("还没有分享 Key", fontWeight = FontWeight.Medium)
                    Text(
                        "创建后可以随时回到这里查看、复制、修改次数、有效期和可用模型。",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    FilledTonalButton(
                        onClick = { nav.open(Page.SharedKeyEdit()) },
                        modifier = Modifier.fillMaxWidth(),
                    ) { Text("创建分享 Key") }
                }
            }
        } else {
            items(keys.asReversed(), key = { it.id }) { key ->
                SharedKeyCard(
                    key = key,
                    accounts = preferences.accounts,
                    now = now,
                    onEdit = { nav.open(Page.SharedKeyEdit(key.id)) },
                    onEnabledChange = { setEnabled(key, it) },
                    onCopy = {
                        copyText(context, "分享 Key", key.code, sensitive = true)
                        toast("已复制分享 Key")
                    },
                )
            }
        }
    }
}

@Composable
private fun SharedKeyCard(
    key: SharedApiKey,
    accounts: List<Account>,
    now: Long,
    onEdit: () -> Unit,
    onEnabledChange: (Boolean) -> Unit,
    onCopy: () -> Unit,
) {
    var revealed by rememberSaveable(key.id) { mutableStateOf(false) }
    val status = key.status(now)
    GatewayCard(contentPadding = 10.dp, spacing = 4.dp) {
        Row(
            Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Text(
                key.label.ifBlank { SharedApiKeys.DEFAULT_LABEL },
                Modifier.weight(1f),
                style = MaterialTheme.typography.titleMedium,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Badge(status.label, sharedKeyStatusColor(status))
            Switch(checked = key.enabled, onCheckedChange = onEnabledChange)
        }
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(
                if (revealed) key.code else maskedApiKey(key.code),
                Modifier.weight(1f),
                fontFamily = FontFamily.Monospace,
                style = MaterialTheme.typography.bodySmall,
                maxLines = if (revealed) Int.MAX_VALUE else 1,
                softWrap = revealed,
                overflow = TextOverflow.Ellipsis,
            )
            IconButton(onClick = { revealed = !revealed }, modifier = Modifier.size(36.dp)) {
                Icon(
                    if (revealed) BridgeIcons.Hidden else BridgeIcons.Visible,
                    if (revealed) "隐藏分享 Key" else "查看分享 Key",
                    modifier = Modifier.size(20.dp),
                )
            }
            IconButton(onClick = onCopy, modifier = Modifier.size(36.dp)) {
                Icon(BridgeIcons.Copy, "复制分享 Key", modifier = Modifier.size(20.dp))
            }
        }
        Text(
            "次数 ${number(key.usedRequests)} / ${key.maxRequests?.let { number(it) } ?: "无限"} · " +
                "速率 ${key.requestsPerMinute?.let { "${number(it)}/分钟" } ?: "不限"} · " +
                "上下文 ${key.maxInputTokens?.let { "${number(it.toLong())} tokens" } ?: "不限"}",
            style = MaterialTheme.typography.bodySmall.copy(fontFeatureSettings = "tnum"),
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        Row(verticalAlignment = Alignment.CenterVertically) {
        Text(
            "${key.expiresAt?.let { "至 ${fullDateTime(it)}" } ?: "永久"} · " +
                "${sharedKeyAccountSummary(key, accounts)} · " +
                (key.allowedModels?.let { "${it.size} 个模型" } ?: "全部模型"),
                Modifier.weight(1f),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
            TextButton(
                onClick = onEdit,
                modifier = Modifier.height(32.dp),
                contentPadding = PaddingValues(horizontal = 8.dp, vertical = 0.dp),
            ) {
                Text("编辑")
            }
        }
    }
}

@Composable
private fun sharedKeyStatusColor(status: SharedKeyStatus): Color = when (status) {
    SharedKeyStatus.ACTIVE -> positive()
    SharedKeyStatus.DISABLED -> MaterialTheme.colorScheme.onSurfaceVariant
    SharedKeyStatus.EXPIRED -> MaterialTheme.colorScheme.error
    SharedKeyStatus.EXHAUSTED -> MaterialTheme.colorScheme.tertiary
}

private enum class SharedKeyAccountScope(val label: String) {
    ALL("全部账号"),
    TIERS("按等级"),
    ACCOUNTS("指定账号"),
}

private fun sharedKeyAccountSummary(key: SharedApiKey, accounts: List<Account>): String {
    val tiers = key.allowedTiers
    val ids = key.allowedAccounts
    if (tiers == null && ids == null) return "全部账号"
    val parts = buildList {
        tiers?.let { selected ->
            add(selected.takeIf { it.isNotEmpty() }?.joinToString("/") { it.label } ?: "无等级")
        }
        ids?.let { selected ->
            val names = selected.mapNotNull { id ->
                accounts.firstOrNull { it.id == id }?.label?.takeIf { it.isNotBlank() }
            }
            add(
                when {
                    selected.isEmpty() -> "无账号"
                    names.isEmpty() -> "${selected.size} 个账号"
                    names.size <= 2 -> names.joinToString("/")
                    else -> "${selected.size} 个账号"
                },
            )
        }
    }
    return parts.joinToString(" + ")
}

@Composable
private fun SharedKeyAccountCheckRow(
    title: String,
    checked: Boolean,
    enabled: Boolean,
    onCheckedChange: (Boolean) -> Unit,
) {
    Row(
        Modifier.fillMaxWidth().clickable(enabled = enabled) { onCheckedChange(!checked) }.padding(vertical = 2.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Checkbox(checked = checked, onCheckedChange = onCheckedChange, enabled = enabled)
        Text(title, Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium)
    }
}

private enum class SharedKeyAction { REGENERATE, RESET_USAGE, DELETE }

@Composable
private fun SharedKeySectionTitle(title: String) = Text(
    title,
    style = MaterialTheme.typography.labelLarge,
    color = MaterialTheme.colorScheme.onSurfaceVariant,
    modifier = Modifier.padding(start = 2.dp),
)

@Composable
@OptIn(ExperimentalMaterial3Api::class)
internal fun SharedKeyEditScreen(runtime: BridgeRuntime, nav: BridgeNavigation, page: Page.SharedKeyEdit) {
    val preferences by runtime.state.state.collectAsStateWithLifecycle()
    val existing = page.keyId?.let { id -> preferences.sharedKeys.firstOrNull { it.id == id } }
    val missing = page.keyId != null && existing == null
    val base = existing ?: SharedApiKey()
    val isNew = page.keyId == null
    val pageKey = page.keyId ?: "new"
    val context = LocalContext.current
    val toast = LocalToast.current
    val scope = rememberCoroutineScope()

    var label by rememberSaveable(pageKey) { mutableStateOf(base.label) }
    var enabled by rememberSaveable(pageKey) { mutableStateOf(base.enabled) }
    var saveCaptures by rememberSaveable(pageKey) { mutableStateOf(base.saveCaptures) }
    var unlimited by rememberSaveable(pageKey) { mutableStateOf(base.maxRequests == null) }
    var quotaText by rememberSaveable(pageKey) { mutableStateOf((base.maxRequests ?: 100L).toString()) }
    var permanent by rememberSaveable(pageKey) { mutableStateOf(base.expiresAt == null) }
    var expiresAt by rememberSaveable(pageKey) {
        mutableStateOf(base.expiresAt ?: (System.currentTimeMillis() + 24 * 60 * 60 * 1000L))
    }
    var unlimitedRate by rememberSaveable(pageKey) { mutableStateOf(base.requestsPerMinute == null) }
    var rateText by rememberSaveable(pageKey) {
        mutableStateOf((base.requestsPerMinute ?: 60).toString())
    }
    var inputContextText by rememberSaveable(pageKey) {
        mutableStateOf(base.maxInputTokens?.toString().orEmpty())
    }
    var dailyRefreshEnabled by rememberSaveable(pageKey) { mutableStateOf(base.dailyRefreshEnabled) }
    var dailyRefreshMinute by rememberSaveable(pageKey) {
        mutableStateOf(base.dailyRefreshMinuteOfDay ?: SharedKeyDailyRefresh.DEFAULT_MINUTE_OF_DAY)
    }
    var dailyRefreshRotate by rememberSaveable(pageKey) { mutableStateOf(base.dailyRefreshRotateKey) }
    var restrictModels by rememberSaveable(pageKey) { mutableStateOf(base.allowedModels != null) }
    var selectedModels by rememberSaveable(pageKey) {
        mutableStateOf(ArrayList(base.allowedModels.orEmpty()))
    }
    var accountScope by rememberSaveable(pageKey) {
        mutableStateOf(
            when {
                base.allowedTiers != null -> SharedKeyAccountScope.TIERS
                base.allowedAccounts != null -> SharedKeyAccountScope.ACCOUNTS
                isNew -> SharedKeyAccountScope.TIERS
                else -> SharedKeyAccountScope.ALL
            },
        )
    }
    var selectedTiers by rememberSaveable(pageKey) {
        mutableStateOf(
            ArrayList(
                if (isNew && base.allowedTiers == null) listOf(AccountTier.PRO.name)
                else base.allowedTiers.orEmpty().map { it.name },
            ),
        )
    }
    var selectedAccounts by rememberSaveable(pageKey) {
        mutableStateOf(ArrayList(base.allowedAccounts.orEmpty()))
    }
    var confirmAction by remember { mutableStateOf<SharedKeyAction?>(null) }

    val modelCatalog = remember(preferences.accounts, preferences.modelAliases) {
        Catalog.merge(preferences.accounts, preferences.modelAliases)
    }
    val catalogModels = modelCatalog.models
    val catalogNames = remember(catalogModels) { catalogModels.mapTo(HashSet()) { it.name } }
    val modelNames = remember(catalogModels, selectedModels) {
        (catalogModels.map { it.name } + selectedModels.filter { it !in catalogNames }).distinct().sorted()
    }

    val quota = if (unlimited) null else quotaText.trim().toLongOrNull()?.takeIf { it > 0 }
    val rate = if (unlimitedRate) null else rateText.trim().toIntOrNull()
        ?.takeIf { it in 1..SharedApiKeys.MAX_REQUESTS_PER_MINUTE }
    val inputContextLimit = inputContextText.trim().ifEmpty { null }?.toIntOrNull()?.takeIf { it > 0 }
    val inputContextInvalid = inputContextText.isNotBlank() &&
        (inputContextLimit == null || inputContextLimit > InputContextEstimator.MAX_INPUT_TOKENS)
    val quotaInvalid = !unlimited && quota == null
    val rateInvalid = !unlimitedRate && rate == null
    val expiryInvalid = !permanent && expiresAt <= System.currentTimeMillis()
    val modelsInvalid = restrictModels && selectedModels.isEmpty()
    val accountsInvalid = when (accountScope) {
        SharedKeyAccountScope.ALL -> false
        SharedKeyAccountScope.TIERS -> selectedTiers.isEmpty()
        SharedKeyAccountScope.ACCOUNTS -> selectedAccounts.isEmpty()
    }
    val canSave = !missing && !nav.pageBusy && !quotaInvalid && !rateInvalid && !expiryInvalid &&
        !modelsInvalid && !accountsInvalid && !inputContextInvalid

    fun saveAndClose() {
        // 防止保存尚未落地时再次触发，避免重复创建或重复提交。
        if (nav.pageBusy || !canSave || missing) return
        val now = System.currentTimeMillis()
        if (!permanent && expiresAt <= now) return
        val maxRequests = if (unlimited) null else quota ?: return
        val requestsPerMinute = if (unlimitedRate) null else rate ?: return
        val maxInputTokens = if (inputContextText.isBlank()) null else inputContextLimit ?: return
        val allowedModels = if (restrictModels) selectedModels.toList() else null
        if (restrictModels && allowedModels.isNullOrEmpty()) return
        val allowedTiers = if (accountScope == SharedKeyAccountScope.TIERS) {
            selectedTiers.mapNotNull { name -> AccountTier.quotaTiers.firstOrNull { it.name == name } }
        } else null
        val allowedAccounts = if (accountScope == SharedKeyAccountScope.ACCOUNTS) selectedAccounts.toList() else null
        if (accountScope == SharedKeyAccountScope.TIERS && allowedTiers.isNullOrEmpty()) return
        if (accountScope == SharedKeyAccountScope.ACCOUNTS && allowedAccounts.isNullOrEmpty()) return
        val dailyScheduleChanged = dailyRefreshEnabled != base.dailyRefreshEnabled ||
            (dailyRefreshEnabled && dailyRefreshMinute != base.dailyRefreshMinuteOfDay)
        val dailyRefreshLastDate = when {
            !dailyRefreshEnabled -> base.dailyRefreshLastDate
            dailyScheduleChanged || base.dailyRefreshLastDate == null ->
                SharedKeyDailyRefresh.latestDueDate(dailyRefreshMinute, now)
            else -> base.dailyRefreshLastDate
        }
        nav.pageBusy = true
        scope.perform(runtime) {
            try {
                if (page.keyId == null) {
                    runtime.state.createSharedKey { code ->
                        SharedApiKey(
                            label = label,
                            code = code,
                            enabled = enabled,
                            saveCaptures = saveCaptures,
                            maxRequests = maxRequests,
                            expiresAt = if (permanent) null else expiresAt,
                            dailyRefreshEnabled = dailyRefreshEnabled,
                            dailyRefreshMinuteOfDay = dailyRefreshMinute,
                            dailyRefreshRotateKey = dailyRefreshRotate,
                            dailyRefreshLastDate = dailyRefreshLastDate,
                            requestsPerMinute = requestsPerMinute,
                            maxInputTokens = maxInputTokens,
                            allowedModels = allowedModels,
                            allowedAccounts = allowedAccounts,
                            allowedTiers = allowedTiers,
                        )
                    }
                    toast("已创建分享 Key，可在列表中查看和复制")
                } else {
                    runtime.state.updateSharedKey(page.keyId) {
                        it.copy(
                            label = label,
                            enabled = enabled,
                            saveCaptures = saveCaptures,
                            maxRequests = maxRequests,
                            expiresAt = if (permanent) null else expiresAt,
                            dailyRefreshEnabled = dailyRefreshEnabled,
                            dailyRefreshMinuteOfDay = dailyRefreshMinute,
                            dailyRefreshRotateKey = dailyRefreshRotate,
                            dailyRefreshLastDate = dailyRefreshLastDate,
                            requestsPerMinute = requestsPerMinute,
                            maxInputTokens = maxInputTokens,
                            allowedModels = allowedModels,
                            allowedAccounts = allowedAccounts,
                            allowedTiers = allowedTiers,
                        )
                    }
                    toast("已保存分享 Key")
                }
                // nav.back() 在 pageBusy 为 true 时会拒绝返回；真正返回前先解除忙碌状态。
                nav.pageBusy = false
                nav.back()
            } finally {
                nav.pageBusy = false
            }
        }
    }

    fun chooseExpiry() {
        val current = Calendar.getInstance().apply { timeInMillis = expiresAt }
        DatePickerDialog(
            context,
            { _, year, month, day ->
                val date = Calendar.getInstance().apply {
                    timeInMillis = expiresAt
                    set(Calendar.YEAR, year)
                    set(Calendar.MONTH, month)
                    set(Calendar.DAY_OF_MONTH, day)
                    set(Calendar.SECOND, 0)
                    set(Calendar.MILLISECOND, 0)
                }
                TimePickerDialog(
                    context,
                    { _, hour, minute ->
                        date.set(Calendar.HOUR_OF_DAY, hour)
                        date.set(Calendar.MINUTE, minute)
                        expiresAt = date.timeInMillis
                    },
                    date.get(Calendar.HOUR_OF_DAY),
                    date.get(Calendar.MINUTE),
                    DateFormat.is24HourFormat(context),
                ).show()
            },
            current.get(Calendar.YEAR),
            current.get(Calendar.MONTH),
            current.get(Calendar.DAY_OF_MONTH),
        ).show()
    }

    fun chooseDailyRefreshTime() {
        TimePickerDialog(
            context,
            { _, hour, minute -> dailyRefreshMinute = hour * 60 + minute },
            dailyRefreshMinute / 60,
            dailyRefreshMinute % 60,
            true,
        ).show()
    }

    fun performAction(action: SharedKeyAction) {
        val keyId = page.keyId ?: return
        confirmAction = null
        scope.perform(runtime) {
            when (action) {
                SharedKeyAction.REGENERATE -> {
                    runtime.state.regenerateSharedKey(keyId)
                    toast("已重新生成，旧 Key 已失效")
                }
                SharedKeyAction.RESET_USAGE -> {
                    runtime.state.resetSharedKeyUsage(keyId)
                    toast("已重置使用次数")
                }
                SharedKeyAction.DELETE -> {
                    runtime.state.deleteSharedKey(keyId)
                    nav.back()
                    toast("已删除分享 Key")
                }
            }
        }
    }

    SideEffect {
        nav.sharedKeyEditCanSave = canSave
        // 局部函数引用即使捕获的值变了也仍然相等，Compose 会保留第一次写入的回调，
        // 导致修改后的名称、次数等字段被丢弃。使用新的 lambda 实例才能保存最新表单值。
        nav.sharedKeyEditSave = { saveAndClose() }
    }

    if (missing) {
        EmptyContent("该分享 Key 已不存在")
        return
    }

    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(horizontal = 12.dp, vertical = 10.dp).imePadding(),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        SharedKeySectionTitle("基础")
        GatewayCard(contentPadding = 10.dp, spacing = 6.dp) {
            OutlinedTextField(
                value = label,
                onValueChange = { label = it.replace(Regex("[\\r\\n\\t]+"), " ").take(80) },
                modifier = Modifier.fillMaxWidth(),
                label = { Text("名称") },
                singleLine = true,
                enabled = !nav.pageBusy,
            )
            ToggleSetting("启用", enabled, subtitle = "停用后立即拒绝新请求。") { enabled = it }
            HorizontalDivider()
            ToggleSetting(
                "保存请求与响应",
                saveCaptures,
                subtitle = "关闭后该 Key 的请求只保留调用记录与用量，不保存请求与响应报文。",
            ) { saveCaptures = it }
        }

        SharedKeySectionTitle("次数")
        GatewayCard(contentPadding = 10.dp, spacing = 6.dp) {
            ToggleSetting(
                "不限次数",
                unlimited,
                subtitle = "每发起一次调用扣 1 次，成功、失败或取消都计入。",
            ) { unlimited = it }
            if (!unlimited) {
                OutlinedTextField(
                    value = quotaText,
                    onValueChange = { quotaText = it.filter(Char::isDigit).take(12) },
                    modifier = Modifier.fillMaxWidth(),
                    label = { Text("总次数") },
                    suffix = { Text("次") },
                    singleLine = true,
                    isError = quotaInvalid,
                    enabled = !nav.pageBusy,
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                )
                if (quotaInvalid) {
                    Text("请输入大于 0 的整数", color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
                }
            }
            existing?.let {
                Text(
                    "已使用 ${number(it.usedRequests)} 次",
                    style = MaterialTheme.typography.bodySmall.copy(fontFeatureSettings = "tnum"),
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }

        SharedKeySectionTitle("有效期")
        GatewayCard(contentPadding = 10.dp, spacing = 6.dp) {
            ToggleSetting("永久有效", permanent) {
                permanent = it
                if (!it && expiresAt <= System.currentTimeMillis()) {
                    expiresAt = System.currentTimeMillis() + 24 * 60 * 60 * 1000L
                }
            }
            if (!permanent) {
                Text(
                    "到期时间：${fullDateTime(expiresAt)}",
                    style = MaterialTheme.typography.bodySmall.copy(fontFeatureSettings = "tnum"),
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                FlowRow(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                    for ((hours, title) in listOf(1L to "1 小时", 24L to "1 天", 168L to "7 天", 720L to "30 天")) {
                        TextButton(
                            onClick = { expiresAt = System.currentTimeMillis() + hours * 60 * 60 * 1000L },
                            contentPadding = PaddingValues(horizontal = 8.dp, vertical = 2.dp),
                        ) { Text(title) }
                    }
                }
                FilledTonalButton(onClick = { chooseExpiry() }, modifier = Modifier.fillMaxWidth()) {
                    Text("选择到期时间")
                }
                if (expiryInvalid) {
                    Text("到期时间必须晚于当前时间", color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
                }
            }
            HorizontalDivider()
            ToggleSetting(
                "每天定时自动刷新",
                dailyRefreshEnabled,
                subtitle = "每天到点自动把已使用次数清零；可选是否同时换成全新 Key。",
            ) { dailyRefreshEnabled = it }
            if (dailyRefreshEnabled) {
                Row(
                    Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text(
                        "刷新时间：每天 ${SharedKeyDailyRefresh.formatMinuteOfDay(dailyRefreshMinute)}",
                        Modifier.weight(1f),
                        style = MaterialTheme.typography.bodyMedium.copy(fontFeatureSettings = "tnum"),
                    )
                    TextButton(
                        onClick = { chooseDailyRefreshTime() },
                        contentPadding = PaddingValues(horizontal = 8.dp, vertical = 2.dp),
                        enabled = !nav.pageBusy,
                    ) { Text("选择时间") }
                }
                Text(
                    "到点后",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                SingleChoiceSegmentedButtonRow(Modifier.fillMaxWidth()) {
                    SegmentedButton(
                        selected = !dailyRefreshRotate,
                        onClick = { dailyRefreshRotate = false },
                        shape = SegmentedButtonDefaults.itemShape(index = 0, count = 2),
                    ) { Text("继续用当前 Key") }
                    SegmentedButton(
                        selected = dailyRefreshRotate,
                        onClick = { dailyRefreshRotate = true },
                        shape = SegmentedButtonDefaults.itemShape(index = 1, count = 2),
                    ) { Text("换成全新 Key") }
                }
                Text(
                    if (dailyRefreshRotate) {
                        "到点后清零次数并生成一条全新的 JiQi- Key，旧 Key 立即失效；需要回本页复制新 Key 并更新客户端。"
                    } else {
                        "到点后只清零已使用次数，Key 字符串保持不变，客户端无需修改配置。"
                    },
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Text(
                    "已过期或已停用的 Key 不会刷新；到点时若 App 未运行，下次打开会补执行一次。",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }

        SharedKeySectionTitle("速率")
        GatewayCard(contentPadding = 10.dp, spacing = 6.dp) {
            ToggleSetting(
                "不限速率",
                unlimitedRate,
                subtitle = "按最近 60 秒内的请求尝试次数计算，超出后返回 429。",
            ) { unlimitedRate = it }
            if (!unlimitedRate) {
                OutlinedTextField(
                    value = rateText,
                    onValueChange = { rateText = it.filter(Char::isDigit).take(7) },
                    modifier = Modifier.fillMaxWidth(),
                    label = { Text("每分钟次数") },
                    suffix = { Text("次/分钟") },
                    singleLine = true,
                    isError = rateInvalid,
                    enabled = !nav.pageBusy,
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                )
                if (rateInvalid) {
                    Text(
                        "请输入 1–${number(SharedApiKeys.MAX_REQUESTS_PER_MINUTE)} 之间的整数",
                        color = MaterialTheme.colorScheme.error,
                        style = MaterialTheme.typography.bodySmall,
                    )
                }
            }
        }

        SharedKeySectionTitle("输入上下文")
        GatewayCard(contentPadding = 10.dp, spacing = 6.dp) {
            Text(
                "限制该 Key 单次请求的输入上下文大小（按估算 tokens 计）。留空 = 不限制；超过上限时本地直接拒绝，不请求上游、不扣分享 Key 次数。",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            OutlinedTextField(
                value = inputContextText,
                onValueChange = { inputContextText = it.filter(Char::isDigit).take(8) },
                modifier = Modifier.fillMaxWidth(),
                label = { Text("输入上下文上限") },
                placeholder = { Text("留空 = 不限") },
                suffix = { Text("tokens") },
                singleLine = true,
                isError = inputContextInvalid,
                enabled = !nav.pageBusy,
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
            )
            if (inputContextInvalid) {
                Text(
                    "请输入 1–${number(InputContextEstimator.MAX_INPUT_TOKENS.toLong())} 之间的整数",
                    color = MaterialTheme.colorScheme.error,
                    style = MaterialTheme.typography.bodySmall,
                )
            }
            Text(
                "估算规则：中文约 1 字 = 1 token，英文/数字约 4 字符 = 1 token，图片/文件每份约 258 tokens，工具定义也计入。",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }

        SharedKeySectionTitle("账号")
        GatewayCard(contentPadding = 10.dp, spacing = 6.dp) {
            Text(
                "管理员主 API Key 始终可以使用全部账号；这里限制当前 Key 可调度的后台账号。",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            SingleChoiceSegmentedButtonRow(Modifier.fillMaxWidth()) {
                SharedKeyAccountScope.entries.forEachIndexed { index, scope ->
                    SegmentedButton(
                        selected = accountScope == scope,
                        onClick = { accountScope = scope },
                        shape = SegmentedButtonDefaults.itemShape(index = index, count = SharedKeyAccountScope.entries.size),
                    ) { Text(scope.label) }
                }
            }
            when (accountScope) {
                SharedKeyAccountScope.ALL -> Text(
                    "当前允许使用全部账号。",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                SharedKeyAccountScope.TIERS -> {
                    Text(
                        "只使用勾选等级的账号。",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    for (tier in AccountTier.quotaTiers) {
                        val checked = tier.name in selectedTiers
                        SharedKeyAccountCheckRow(tier.label, checked, !nav.pageBusy) { select ->
                            selectedTiers = ArrayList(
                                if (select) (selectedTiers + tier.name).distinct()
                                else selectedTiers.filterNot { it == tier.name },
                            )
                        }
                    }
                    if (selectedTiers.isEmpty()) {
                        Text("请至少选择一个账号等级", color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
                    }
                }
                SharedKeyAccountScope.ACCOUNTS -> {
                    val accounts = preferences.accounts
                    Text(
                        "只使用勾选的具体账号。",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    if (accounts.isEmpty()) {
                        Text(
                            "暂无账号，请先在「账号」页添加。",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                    for (account in accounts) {
                        val checked = account.id in selectedAccounts
                        val title = account.label.ifBlank { "未命名账号" } + " · " + account.tier.label
                        SharedKeyAccountCheckRow(title, checked, !nav.pageBusy) { select ->
                            selectedAccounts = ArrayList(
                                if (select) (selectedAccounts + account.id).distinct()
                                else selectedAccounts.filterNot { it == account.id },
                            )
                        }
                    }
                    if (selectedAccounts.isEmpty()) {
                        Text("请至少选择一个账号", color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
                    }
                }
            }
        }

        SharedKeySectionTitle("模型")
        GatewayCard(contentPadding = 10.dp, spacing = 6.dp) {
            ToggleSetting("仅允许指定模型", restrictModels, subtitle = "关闭时全部模型可用；基础模型会自动包含其思考等级变体。") {
                restrictModels = it
            }
            if (restrictModels) {
                for (name in modelNames) {
                    val checked = name in selectedModels
                    val available = name in catalogNames
                    Row(
                        Modifier.fillMaxWidth().clickable(enabled = !nav.pageBusy) {
                            selectedModels = ArrayList(
                                if (checked) selectedModels.filterNot { it == name }
                                else selectedModels + name,
                            )
                        }.padding(vertical = 2.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Checkbox(
                            checked = checked,
                            onCheckedChange = { select ->
                                selectedModels = ArrayList(
                                    if (select) (selectedModels + name).distinct()
                                    else selectedModels.filterNot { it == name },
                                )
                            },
                            enabled = !nav.pageBusy,
                        )
                        Text(
                            modelCatalog.publicId(name) + if (available) "" else "（当前不可用）",
                            fontFamily = FontFamily.Monospace,
                            style = MaterialTheme.typography.bodySmall,
                            color = if (available) MaterialTheme.colorScheme.onSurface else MaterialTheme.colorScheme.onSurfaceVariant,
                            modifier = Modifier.weight(1f),
                        )
                    }
                }
                if (modelsInvalid) {
                    Text("请至少选择一个模型，或关闭“仅允许指定模型”", color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
                }
            }
        }

        if (page.keyId != null) {
            SharedKeySectionTitle("其他操作")
            GatewayCard(contentPadding = 6.dp, spacing = 0.dp) {
                TextButton(
                    onClick = { confirmAction = SharedKeyAction.REGENERATE },
                    modifier = Modifier.fillMaxWidth(),
                    enabled = !nav.pageBusy,
                ) { Text("重新生成 Key") }
                HorizontalDivider()
                TextButton(
                    onClick = { confirmAction = SharedKeyAction.RESET_USAGE },
                    modifier = Modifier.fillMaxWidth(),
                    enabled = !nav.pageBusy,
                ) { Text("重置已使用次数") }
                HorizontalDivider()
                TextButton(
                    onClick = { confirmAction = SharedKeyAction.DELETE },
                    modifier = Modifier.fillMaxWidth(),
                    enabled = !nav.pageBusy,
                ) { Text("删除 Key", color = MaterialTheme.colorScheme.error) }
            }
        }
    }

    confirmAction?.let { action ->
        val title = when (action) {
            SharedKeyAction.REGENERATE -> "重新生成 Key？"
            SharedKeyAction.RESET_USAGE -> "重置已使用次数？"
            SharedKeyAction.DELETE -> "删除分享 Key？"
        }
        val message = when (action) {
            SharedKeyAction.REGENERATE -> "旧 Key 会立即失效，次数、有效期和其他设置保持不变。"
            SharedKeyAction.RESET_USAGE -> "已用次数会重置为 0，总次数限制和到期时间保持不变。"
            SharedKeyAction.DELETE -> "删除后该 Key 立即失效；已经开始的请求可能继续完成，且无法恢复。"
        }
        AlertDialog(
            onDismissRequest = { confirmAction = null },
            title = { Text(title) },
            text = { Text(message) },
            dismissButton = { TextButton(onClick = { confirmAction = null }) { Text("取消") } },
            confirmButton = {
                TextButton(
                    onClick = { performAction(action) },
                    colors = androidx.compose.material3.ButtonDefaults.textButtonColors(
                        contentColor = if (action == SharedKeyAction.RESET_USAGE) {
                            MaterialTheme.colorScheme.primary
                        } else {
                            MaterialTheme.colorScheme.error
                        },
                    ),
                ) {
                    Text(
                        when (action) {
                            SharedKeyAction.REGENERATE -> "重新生成"
                            SharedKeyAction.RESET_USAGE -> "重置"
                            SharedKeyAction.DELETE -> "删除"
                        },
                    )
                }
            },
        )
    }
}
