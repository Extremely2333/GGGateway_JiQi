package com.gggateway.gateway

import kotlinx.coroutines.runBlocking
import kotlin.test.Test
import kotlin.test.assertContains
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class ModelAliasesTest {
    @Test fun aliasReplacesPublicIdAndResolvesThinkingVariants() = runBlocking {
        val account = Account(label = "fixture", signedIn = true)
        val state = GatewayState(GatewayPreferences(accounts = listOf(account))) {}
        state.setModelAlias("gemini-4-neon", "（官逆）doubao-1.9")

        val catalog = Catalog.merge(state.snapshot.accounts, state.snapshot.modelAliases)
        val model = catalog.entries.first { it.model.name == "gemini-4-neon" }.model
        assertEquals("（官逆）doubao-1.9", catalog.publicId(model))

        val alias = assertNotNull(catalog.resolve("（官逆）doubao-1.9-high"))
        assertEquals("gemini-4-neon", alias.model.name)
        assertEquals("HIGH", alias.thinking)
        assertEquals("（官逆）doubao-1.9-high", alias.requestId)
        assertNotNull(catalog.resolve("pg-gemini-4-neon"))

        val listed = catalog.list(ApiProtocol.OPENAI, emptyMap()).toString()
        assertContains(listed, "（官逆）doubao-1.9")
        assertFalse(listed.contains("pg-gemini-4-neon"))
        val gemini = catalog.list(ApiProtocol.GEMINI, emptyMap()).toString()
        assertContains(gemini, "models/（官逆）doubao-1.9")

        state.setModelAlias("gemini-4-neon", null)
        val restored = Catalog.merge(state.snapshot.accounts, state.snapshot.modelAliases)
        assertNull(restored.resolve("（官逆）doubao-1.9"))
        assertNotNull(restored.resolve("pg-gemini-4-neon"))
        assertContains(restored.list(ApiProtocol.OPENAI, emptyMap()).toString(), "pg-gemini-4-neon")
    }

    @Test fun aliasValidationRejectsReservedDuplicatesAndBadCharacters() = runBlocking {
        val account = Account(label = "fixture", signedIn = true)
        val state = GatewayState(GatewayPreferences(accounts = listOf(account))) {}
        state.setModelAlias("gemini-4-neon", "my-neon")

        val reserved = runCatching { state.setModelAlias("gemini-4-neon", "pg-gemini-4-carbon") }.exceptionOrNull()
        assertTrue(reserved is GatewayFailure && reserved.status == 400)
        val duplicate = runCatching { state.setModelAlias("gemini-4-carbon", "my-neon") }.exceptionOrNull()
        assertTrue(duplicate is GatewayFailure && duplicate.status == 400)
        val bad = runCatching { state.setModelAlias("gemini-4-neon", "bad name") }.exceptionOrNull()
        assertTrue(bad is GatewayFailure && bad.status == 400)

        assertNull(ModelAliases.validateName("（官逆）doubao-1.9"))
        assertNotNull(ModelAliases.validateName("bad/name"))
        assertNotNull(ModelAliases.validateName("bad:name"))
        assertNotNull(ModelAliases.validateName("bad name"))
        assertNotNull(ModelAliases.validateName("x".repeat(ModelAliases.MAX_LENGTH + 1)))
        Unit
    }
}
