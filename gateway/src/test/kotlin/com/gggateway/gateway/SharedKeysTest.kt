package com.gggateway.gateway

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.runBlocking
import java.io.IOException
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class SharedKeysTest {
    @Test fun generatedKeysUseJiQiPrefixAndStayUnique() {
        val first = SharedApiKeys.generateCode()
        val second = SharedApiKeys.generateCode(setOf(first))
        assertTrue(first.startsWith("JiQi-"))
        assertEquals(SharedApiKeys.PREFIX.length + SharedApiKeys.CODE_LENGTH, first.length)
        assertTrue(SharedApiKeys.validCode(first))
        assertTrue(second.startsWith("JiQi-"))
        assertTrue(first != second)
        assertTrue(!SharedApiKeys.validCode("gemini-fixture"))
        assertTrue(!SharedApiKeys.validCode("sk-"))
        assertTrue(SharedApiKeys.validCode("sk-" + "A".repeat(SharedApiKeys.CODE_LENGTH)))
    }

    @Test fun normalizedKeyCanonicalizesModelsLabelsAndLimits() {
        val normalized = SharedApiKey(
            label = "  ",
            code = "  JiQi-fixture  ",
            maxRequests = 0,
            usedRequests = -2,
            requestsPerMinute = 2_000_000,
            maxInputTokens = 20_000_000,
            allowedModels = listOf("pg-gemini-4-neon-high", "gemini-4-neon"),
        ).normalized()
        assertEquals("分享 Key", normalized.label)
        assertEquals("JiQi-fixture", normalized.code)
        assertNull(normalized.maxRequests)
        assertEquals(0, normalized.usedRequests)
        assertEquals(SharedApiKeys.MAX_REQUESTS_PER_MINUTE, normalized.requestsPerMinute)
        assertEquals(InputContextEstimator.MAX_INPUT_TOKENS, normalized.maxInputTokens)
        assertNull(SharedApiKey(maxInputTokens = 0).normalized().maxInputTokens)
        assertEquals(4096, SharedApiKey(maxInputTokens = 4096).normalized().maxInputTokens)
        assertEquals(listOf("gemini-4-neon"), normalized.allowedModels)
        assertTrue(normalized.allowsModel("gemini-4-neon"))
        assertTrue(!normalized.allowsModel("gemini-4-carbon"))
        assertTrue(SharedApiKey().allowsModel("gemini-4-carbon"))
        assertTrue(!SharedApiKey(allowedModels = emptyList()).allowsModel("gemini-4-neon"))
    }

    @Test fun statusReflectsDisabledExpiryAndExhaustion() {
        val now = 1_000L
        assertEquals(SharedKeyStatus.ACTIVE, SharedApiKey().status(now))
        assertEquals(SharedKeyStatus.DISABLED, SharedApiKey(enabled = false).status(now))
        assertEquals(SharedKeyStatus.EXPIRED, SharedApiKey(expiresAt = now).status(now))
        assertEquals(SharedKeyStatus.EXHAUSTED, SharedApiKey(maxRequests = 1, usedRequests = 1).status(now))
        assertEquals(SharedKeyStatus.ACTIVE, SharedApiKey(maxRequests = 2, usedRequests = 1).status(now))
    }

    @Test fun accountScopeDefaultsToAllAndFiltersByTierOrExactAccount() {
        val pro = Account(id = "pro", label = "Pro", signedIn = true, tier = AccountTier.PRO)
        val ultra = Account(id = "ultra", label = "Ultra", signedIn = true, tier = AccountTier.ULTRA)
        assertTrue(SharedApiKey().allowsAccount(pro))
        assertTrue(SharedApiKey().allowsAccount(ultra))

        val proOnly = SharedApiKey(allowedTiers = listOf(AccountTier.PRO))
        assertTrue(proOnly.allowsAccount(pro))
        assertFalse(proOnly.allowsAccount(ultra))
        assertFalse(SharedApiKey(allowedTiers = emptyList()).allowsAccount(pro))

        val ultraAccount = SharedApiKey(allowedAccounts = listOf("ultra"))
        assertFalse(ultraAccount.allowsAccount(pro))
        assertTrue(ultraAccount.allowsAccount(ultra))
        val combined = SharedApiKey(allowedAccounts = listOf("pro"), allowedTiers = listOf(AccountTier.PRO))
        assertTrue(combined.allowsAccount(pro))
        assertFalse(combined.allowsAccount(ultra))

        val normalized = SharedApiKey(
            allowedAccounts = listOf(" b ", "a", "a", ""),
            allowedTiers = listOf(AccountTier.UNKNOWN, AccountTier.PRO),
        ).normalized()
        assertEquals(listOf("a", "b"), normalized.allowedAccounts)
        assertEquals(listOf(AccountTier.PRO), normalized.allowedTiers)
    }

    @Test fun matchingIsExactAndRejectsUnknownOrInvalidCodes() {
        val key = SharedApiKey(code = SharedApiKeys.generateCode())
        assertEquals(key.id, SharedApiKeys.matchCode(listOf(key), listOf(key.code))?.id)
        val legacy = SharedApiKey(code = "sk-" + "A".repeat(SharedApiKeys.CODE_LENGTH))
        assertTrue(SharedApiKeys.validCode(legacy.code))
        assertEquals(legacy.id, SharedApiKeys.matchCode(listOf(legacy), listOf(legacy.code))?.id)
        assertNull(SharedApiKeys.matchCode(listOf(key), listOf("sk-not-the-key")))
        assertNull(SharedApiKeys.matchCode(listOf(key.copy(code = "gemini-legacy")), listOf("gemini-legacy")))
    }

    @Test fun rateLimitIsSlidingByKeyAndRecoversAfterTheWindow() = runBlocking {
        var monotonic = 0L
        val key = SharedApiKey(code = SharedApiKeys.generateCode(), requestsPerMinute = 2)
        val state = GatewayState(GatewayPreferences(sharedKeys = listOf(key))) {}
        val gate = SharedKeyGate(state, clock = { 1_000L }, monotonicMs = { monotonic })
        assertNull(gate.consumeRate(key.id))
        monotonic = 500L
        assertNull(gate.consumeRate(key.id))
        monotonic = 1_000L
        assertEquals(59L, gate.consumeRate(key.id))
        monotonic = 60_000L
        assertNull(gate.consumeRate(key.id))
    }

    @Test fun failedRequestsReleaseReservationsAndOnlySuccessesPersistUses() = runBlocking {
        val key = SharedApiKey(code = SharedApiKeys.generateCode(), maxRequests = 1)
        val saved = mutableListOf<GatewayPreferences>()
        var now = 5_000L
        val state = GatewayState(GatewayPreferences(sharedKeys = listOf(key))) { saved += it }
        val gate = SharedKeyGate(state, clock = { now })

        val failed = gate.reserve(key.id)
        val blocked = runCatching { gate.reserve(key.id) }
        assertTrue(blocked.isFailure && blocked.exceptionOrNull() is GatewayFailure)
        gate.settle(failed, success = false)
        assertEquals(0, state.snapshot.sharedKeys.single().usedRequests)
        assertTrue(saved.isEmpty())

        val success = gate.reserve(key.id)
        gate.settle(success, success = true)
        assertEquals(1, state.snapshot.sharedKeys.single().usedRequests)
        assertEquals(now, state.snapshot.sharedKeys.single().lastUsedAt)
        assertEquals(1, saved.size)
        assertEquals(1, saved.single().sharedKeys.single().usedRequests)
        val exhausted = runCatching { gate.reserve(key.id) }
        assertTrue(exhausted.isFailure && exhausted.exceptionOrNull() is GatewayFailure)
    }

    @Test fun concurrentRequestsCannotOverspendTheLastAvailableUse() = runBlocking {
        val key = SharedApiKey(code = SharedApiKeys.generateCode(), maxRequests = 1)
        val state = GatewayState(GatewayPreferences(sharedKeys = listOf(key))) {}
        val gate = SharedKeyGate(state, clock = { 10L }, monotonicMs = { 0L })
        val attempts = (1..16).map {
            async(Dispatchers.Default) { runCatching { gate.reserve(key.id) } }
        }.awaitAll()
        assertEquals(1, attempts.count { it.isSuccess })
        assertEquals(15, attempts.count { it.exceptionOrNull() is GatewayFailure })
    }

    @Test fun successfulUseStillCountsInMemoryWhenPersistenceFails() = runBlocking {
        val key = SharedApiKey(code = SharedApiKeys.generateCode(), maxRequests = 1)
        var failures = 0
        val state = GatewayState(GatewayPreferences(sharedKeys = listOf(key))) { throw IOException("disk full") }
        val gate = SharedKeyGate(state, clock = { 42L }, onPersistFailure = { failures++ })
        val reservation = gate.reserve(key.id)
        gate.settle(reservation, success = true)
        assertEquals(1, state.snapshot.sharedKeys.single().usedRequests)
        assertEquals(42L, state.snapshot.sharedKeys.single().lastUsedAt)
        assertEquals(1, failures)
    }

    @Test fun stateCreatesUpdatesResetsRegeneratesAndDeletesSharedKeys() = runBlocking {
        val saved = mutableListOf<GatewayPreferences>()
        val state = GatewayState(GatewayPreferences(config = GatewayConfig(apiKey = "gemini-master"))) { saved += it }
        val created = state.createSharedKey { code ->
            SharedApiKey(label = " share ", code = code, maxRequests = 2, allowedModels = listOf("pg-gemini-4-neon-high"))
        }
        assertTrue(created.code.startsWith("JiQi-"))
        assertEquals("share", created.label)
        assertEquals(listOf("gemini-4-neon"), created.allowedModels)
        state.updateSharedKey(created.id) {
            it.copy(label = "renamed", maxRequests = 5, allowedModels = null, usedRequests = 99, code = "sk-should-not-change")
        }
        state.update { current ->
            current.copy(sharedKeys = current.sharedKeys.map { if (it.id == created.id) it.copy(usedRequests = 1) else it })
        }
        state.updateSharedKey(created.id) { it.copy(label = "renamed-again") }
        val edited = state.snapshot.sharedKeys.single()
        assertEquals("renamed-again", edited.label)
        assertEquals(5L, edited.maxRequests)
        assertEquals(1L, edited.usedRequests)
        assertEquals(created.code, edited.code)
        assertNull(edited.allowedModels)

        state.resetSharedKeyUsage(created.id)
        assertEquals(0L, state.snapshot.sharedKeys.single().usedRequests)
        val regenerated = state.regenerateSharedKey(created.id)
        assertTrue(regenerated != null && regenerated != created.code)
        assertEquals(regenerated, state.snapshot.sharedKeys.single().code)
        assertEquals(0L, state.snapshot.sharedKeys.single().usedRequests)

        state.deleteSharedKey(created.id)
        assertTrue(state.snapshot.sharedKeys.isEmpty())
        assertTrue(saved.isNotEmpty())
    }

    @Test fun keyUseIncrementSaturatesAtLongMax() {
        val key = SharedApiKey(code = SharedApiKeys.generateCode(), usedRequests = Long.MAX_VALUE)
        assertEquals(Long.MAX_VALUE, key.copy(usedRequests = Long.MAX_VALUE).normalized().usedRequests)
    }
}
