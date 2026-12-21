package com.gggateway.gateway

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow

data class ArmedReplayInfo(
    val captureId: String,
    val protocol: ApiProtocol,
    val delivery: String,
    val model: String,
)

private data class ArmedReplay(
    val info: ArmedReplayInfo,
    val delivery: Delivery,
    val response: String,
)

/**
 * Holds one saved response that should answer the next matching inference call.
 *
 * Replays are deliberately consumed only by a call with the same protocol and delivery mode,
 * so an OpenAI SSE response is never handed to a Gemini JSON client.
 */
class RequestReplayStore(private val captures: RawTrafficStore) {
    private val lock = Any()
    private var current: ArmedReplay? = null
    private val state = MutableStateFlow<ArmedReplayInfo?>(null)
    val armed = state.asStateFlow()

    suspend fun arm(captureId: String): String? {
        val capture = captures.detail(captureId) ?: return "找不到保存的请求与响应。"
        val summary = capture.summary
        if (summary.category != CaptureCategory.CHAT || summary.method != "POST") {
            return "只有对话请求可以补发。"
        }
        if (summary.httpStatus != 200 || !summary.errorMessage.isNullOrBlank()) {
            return "只能补发完整成功的请求。"
        }
        val protocol = when (summary.protocolKind) {
            ApiProtocol.OPENAI.label -> ApiProtocol.OPENAI
            ApiProtocol.GEMINI.label -> ApiProtocol.GEMINI
            else -> return "这条记录不是受支持的对话协议。"
        }
        val response = capture.clientRawResponse
        if (response.isBlank()) return "这条记录没有可补发的响应内容。"
        if (response.endsWith(TRUNCATION)) return "这条响应在保存时已被截断，无法完整补发。"

        val delivery = inferDelivery(protocol, summary.stream, response)
            ?: return "无法识别这条响应的传输格式。"
        val completeness = when (delivery) {
            Delivery.ONE -> if (response.trimStart().startsWith("{")) null else "响应内容不是完整的 JSON。"
            Delivery.JSON_ARRAY -> {
                val trimmed = response.trim()
                if (trimmed.startsWith("[") && trimmed.endsWith("]")) null else "响应内容不是完整的 JSON 流。"
            }
            Delivery.SSE -> when {
                protocol != ApiProtocol.OPENAI -> null
                response.trimEnd().endsWith("data: [DONE]") -> null
                else -> "这条流式响应没有正常结束。"
            }
        }
        if (completeness != null) return completeness

        val info = ArmedReplayInfo(captureId, protocol, delivery.label, summary.model)
        synchronized(lock) {
            current = ArmedReplay(info, delivery, response)
            state.value = info
        }
        return null
    }

    fun cancel() {
        synchronized(lock) {
            current = null
            state.value = null
        }
    }

    fun cancel(captureId: String) {
        synchronized(lock) {
            if (current?.info?.captureId == captureId) {
                current = null
                state.value = null
            }
        }
    }

    internal fun consume(protocol: ApiProtocol, delivery: Delivery): String? {
        synchronized(lock) {
            val replay = current ?: return null
            if (replay.info.protocol != protocol || replay.delivery != delivery) return null
            current = null
            state.value = null
            return replay.response
        }
    }

    private fun inferDelivery(protocol: ApiProtocol, stream: Boolean, response: String): Delivery? = when {
        !stream -> Delivery.ONE
        protocol == ApiProtocol.OPENAI -> Delivery.SSE
        protocol == ApiProtocol.GEMINI && response.trimStart().startsWith("[") -> Delivery.JSON_ARRAY
        protocol == ApiProtocol.GEMINI -> Delivery.SSE
        else -> null
    }
}
