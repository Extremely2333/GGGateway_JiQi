package com.gggateway.app

import android.content.Context
import android.webkit.WebSettings
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature

internal data class WebViewSupport(
    val available: Boolean = false,
    val profiles: Boolean = false,
    val documentStart: Boolean = false,
    val messages: Boolean = false,
    val cookieInfo: Boolean = false,
    val packageName: String = "",
    val versionName: String = "",
    val chromiumVersion: String = "",
) {
    val fullPage: Boolean get() = profiles && documentStart && messages
    val signerIssue: String? get() = when {
        !available -> "无法使用 Android System WebView，请安装或更新后重新打开应用。"
        !messages -> "当前系统 WebView 版本过旧，请先更新 Android System WebView。"
        else -> null
    }

    companion object {
        private val chromeVersionRegex = Regex("""Chrome/([0-9.]+)""")

        fun detect(context: Context): WebViewSupport {
            val pkg = WebViewCompat.getCurrentWebViewPackage(context) ?: return WebViewSupport()
            fun supports(feature: String) = runCatching { WebViewFeature.isFeatureSupported(feature) }.getOrDefault(false)
            val defaultUa = runCatching { WebSettings.getDefaultUserAgent(context) }.getOrDefault("")
            val chrome = chromeVersionRegex.find(defaultUa)?.groupValues?.getOrNull(1).orEmpty()
            return WebViewSupport(
                available = true,
                profiles = supports(WebViewFeature.MULTI_PROFILE),
                documentStart = supports(WebViewFeature.DOCUMENT_START_SCRIPT),
                messages = supports(WebViewFeature.WEB_MESSAGE_LISTENER),
                cookieInfo = supports(WebViewFeature.GET_COOKIE_INFO),
                packageName = pkg.packageName.orEmpty(),
                versionName = pkg.versionName.orEmpty(),
                chromiumVersion = chrome,
            )
        }
    }
}
