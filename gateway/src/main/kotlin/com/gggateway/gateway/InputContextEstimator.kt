package com.gggateway.gateway

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement

/**
 * Per-share-key input context estimate.
 *
 * Mirrors the desktop (contextLimit.js) and iOS (InputContextEstimator.swift) implementations:
 *  - CJK / full-width / emoji code points count as 1 token each
 *  - every other 4 characters count as 1 token (rounded up)
 *  - each inline/file media part counts as 258 tokens
 */
object InputContextEstimator {
    const val MAX_INPUT_TOKENS = 10_000_000
    private const val MEDIA_PART_TOKENS = 258L

    fun estimateTextTokens(text: String?): Long {
        if (text.isNullOrEmpty()) return 0L
        var tokens = 0L
        var other = 0L
        var index = 0
        while (index < text.length) {
            val cp = text.codePointAt(index)
            if (isCjkCodePoint(cp)) tokens += 1L else other += 1L
            index += Character.charCount(cp)
        }
        tokens += (other + 3L) / 4L
        return tokens
    }

    private fun isCjkCodePoint(cp: Int): Boolean =
        cp in 0x2E80..0x9FFF ||
            cp in 0xAC00..0xD7AF ||
            cp in 0xF900..0xFAFF ||
            cp in 0xFE30..0xFE4F ||
            cp in 0xFF00..0xFFEF ||
            cp > 0xFFFF

    private fun estimateElementTokens(element: JsonElement?): Long = when (element) {
        null -> 0L
        else -> runCatching { estimateTextTokens(element.toString()) }.getOrDefault(0L)
    }

    private fun scanParts(parts: List<JsonElement>, add: (Long) -> Unit) {
        for (part in parts) {
            val text = part["text"].text
            if (!text.isNullOrEmpty()) add(estimateTextTokens(text))
            if (part["inlineData"].present != null || part["inline_data"].present != null ||
                part["fileData"].present != null || part["file_data"].present != null
            ) {
                add(MEDIA_PART_TOKENS)
            }
            val functionCall = part["functionCall"].present ?: part["function_call"].present
            if (functionCall != null) add(estimateElementTokens(functionCall))
            val functionResponse = part["functionResponse"].present ?: part["function_response"].present
            if (functionResponse != null) add(estimateElementTokens(functionResponse))
        }
    }

    fun estimateGemini(body: JsonElement?): Long {
        var tokens = 0L
        val add: (Long) -> Unit = { tokens += it }
        val system = body["systemInstruction"].present ?: body["system_instruction"].present
        scanParts(system["parts"].items, add)
        for (content in body["contents"].items) {
            scanParts(content["parts"].items, add)
        }
        val tools = body["tools"].items
        if (tools.isNotEmpty()) add(estimateElementTokens(JsonArray(tools)))
        return tokens.coerceAtLeast(0L)
    }

    fun rejectionMessage(estimated: Long, limit: Int): String =
        "输入上下文过长：估算约 $estimated tokens，超过该分享 Key 的上限 $limit tokens（未请求上游，不消耗额度）。"
}
