package com.gggateway.app

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.gggateway.gateway.Account
import com.gggateway.gateway.AccountTier

internal enum class AccountDisplayStatus(val title: String) {
    DISABLED("已停用"),
    COOLDOWN("冷却中"),
    VERIFICATION("需要验证"),
    AUTHENTICATION("需重新登录"),
    LOGGED_OUT("未登录"),
    PREPARING("准备中"),
    READY("已就绪"),
    SIGNED_IN("已登录");

    @Composable
    fun tone(): Color = when (this) {
        DISABLED -> MaterialTheme.colorScheme.outline
        COOLDOWN -> MaterialTheme.colorScheme.error
        VERIFICATION, AUTHENTICATION, LOGGED_OUT -> pendingAccountColor()
        PREPARING -> MaterialTheme.colorScheme.primary
        READY, SIGNED_IN -> positive()
    }
}

internal fun accountDisplayStatus(account: Account, now: Long, storageUnavailable: Boolean, pageStatus: String? = null): AccountDisplayStatus =
    when {
        !account.enabled -> AccountDisplayStatus.DISABLED
        account.loginRequired || storageUnavailable && account.signedIn -> AccountDisplayStatus.AUTHENTICATION
        account.verification != null -> AccountDisplayStatus.VERIFICATION
        !account.signedIn -> AccountDisplayStatus.LOGGED_OUT
        account.cooldown("", now) != null -> AccountDisplayStatus.COOLDOWN
        pageStatus == "连接中" || pageStatus == "正在初始化 WAA" -> AccountDisplayStatus.PREPARING
        pageStatus == "已连接" || pageStatus == "WAA 已就绪" -> AccountDisplayStatus.READY
        else -> AccountDisplayStatus.SIGNED_IN
    }

internal fun secondaryAccountStatus(status: AccountDisplayStatus, pageStatus: String?): String? = when (status) {
    AccountDisplayStatus.READY -> if (pageStatus == "WAA 已就绪") "WAA 桥接活跃" else "网页会话活跃"
    AccountDisplayStatus.SIGNED_IN -> "空闲"
    AccountDisplayStatus.PREPARING -> pageStatus
    else -> null
}

@Composable
internal fun AccountIdentity(account: Account, position: Int, status: AccountDisplayStatus, modifier: Modifier = Modifier) {
    val tone = status.tone()
    Row(modifier, horizontalArrangement = Arrangement.spacedBy(9.dp), verticalAlignment = Alignment.CenterVertically) {
        Box(
            Modifier.size(34.dp)
                .background(tone.copy(alpha = 0.11f), RoundedCornerShape(9.dp))
                .clearAndSetSemantics { contentDescription = "顺位 $position" },
            contentAlignment = Alignment.Center,
        ) {
            Text(
                "$position",
                style = MaterialTheme.typography.bodyMedium.copy(fontFeatureSettings = "tnum"),
                fontWeight = FontWeight.SemiBold,
                color = tone,
            )
        }
        Text(
            account.label,
            Modifier.weight(1f, fill = false),
            style = MaterialTheme.typography.bodyMedium,
            fontWeight = FontWeight.SemiBold,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
        )
        if (account.tier != AccountTier.UNKNOWN) Badge(account.tier.label, tierColor(account.tier))
    }
}
