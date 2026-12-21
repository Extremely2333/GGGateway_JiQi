package com.gggateway.gateway

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlin.test.assertFalse

class InputContextEstimatorTest {
    @Test fun countsCjkAsOneTokenAndAsciiInFourCharacterGroups() {
        assertEquals(2L, InputContextEstimator.estimateTextTokens("你好"))
        assertEquals(1L, InputContextEstimator.estimateTextTokens("abcd"))
        assertEquals(4L, InputContextEstimator.estimateTextTokens("你好world"))
        assertEquals(0L, InputContextEstimator.estimateTextTokens(""))
        assertEquals(1L, InputContextEstimator.estimateTextTokens("😀"))
    }

    @Test fun countsSystemContentsToolsAndMedia() {
        val body = parseJson(
            """{"systemInstruction":{"parts":[{"text":"sys"}]},"contents":[{"parts":[{"text":"你好"},{"inlineData":{"mimeType":"image/png","data":"AA=="}}]}],"tools":[{"functionDeclarations":[{"name":"lookup","description":"find"}]}]}"""
        )
        val estimate = InputContextEstimator.estimateGemini(body)
        assertTrue(estimate > 260L)
        assertTrue(InputContextEstimator.estimateGemini(parseJson("""{"contents":[{"parts":[{"text":"你好你好你好"}]}]}""")) > 4L)
        assertTrue(InputContextEstimator.estimateGemini(parseJson("""{"contents":[{"parts":[{"text":"hi"}]}]}""")) <= 4L)
        assertEquals("输入上下文过长：估算约 7 tokens，超过该分享 Key 的上限 4 tokens（未请求上游，不消耗额度）。", InputContextEstimator.rejectionMessage(7, 4))
    }
}
