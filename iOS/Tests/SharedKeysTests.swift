import XCTest
@testable import GGGateway

final class SharedKeysTests: XCTestCase {
    func testGenerateCodeHasPrefixAndExpectedLength() {
        let code = SharedAPIKeys.generateCode()
        XCTAssertTrue(code.hasPrefix("JiQi-"))
        XCTAssertEqual(code.count, "JiQi-".count + SharedAPIKeys.codeLength)
        XCTAssertTrue(SharedAPIKeys.validCode(code))
    }

    func testStatusTransitions() {
        let now = Date(timeIntervalSince1970: 1_700_000_000)
        var key = SharedAPIKey(code: SharedAPIKeys.generateCode(), enabled: true, maxRequests: 2, usedRequests: 0)
        XCTAssertEqual(key.status(at: now), .active)

        key.enabled = false
        XCTAssertEqual(key.status(at: now), .disabled)

        key.enabled = true
        key.expiresAt = now.addingTimeInterval(-1)
        XCTAssertEqual(key.status(at: now), .expired)

        key.expiresAt = now.addingTimeInterval(3600)
        key.usedRequests = 2
        XCTAssertEqual(key.status(at: now), .exhausted)
    }

    func testModelAndAccountPermissions() {
        let allowedID = UUID()
        let otherID = UUID()
        var acc1 = AccountProfile(id: allowedID, label: "Pro号")
        acc1.session.accountTier = .pro
        var acc2 = AccountProfile(id: otherID, label: "Free号")
        acc2.session.accountTier = .free

        let key = SharedAPIKey(
            code: SharedAPIKeys.generateCode(),
            allowedModels: ["pg-gemini-3-flash-preview"],
            allowedAccounts: [allowedID],
            allowedTiers: [.pro, .ultra]
        ).normalized()

        XCTAssertTrue(key.allowsModel("gemini-3-flash-preview"))
        XCTAssertTrue(key.allowsModel("pg-gemini-3-flash-preview-high"))
        XCTAssertFalse(key.allowsModel("gemini-3.1-pro-preview"))

        XCTAssertTrue(key.allowsAccount(acc1))
        XCTAssertFalse(key.allowsAccount(acc2))

        // 试用订阅按额度桶匹配：Pro 分 Key 允许 ProTrial，Ultra 分 Key 不允许 ProTrial，Free 分 Key 不允许 ProTrial。
        var trialPro = AccountProfile(id: UUID(), label: "ProTrial号")
        trialPro.session.accountTier = .proTrial
        var trialUltra = AccountProfile(id: UUID(), label: "UltraTrial号")
        trialUltra.session.accountTier = .ultraTrial
        let proKey = SharedAPIKey(code: SharedAPIKeys.generateCode(), allowedTiers: [.pro]).normalized()
        XCTAssertTrue(proKey.allowsAccount(trialPro))
        XCTAssertTrue(proKey.allowsAccount(trialUltra))
        let ultraKey = SharedAPIKey(code: SharedAPIKeys.generateCode(), allowedTiers: [.ultra]).normalized()
        XCTAssertFalse(ultraKey.allowsAccount(trialPro))
        XCTAssertTrue(ultraKey.allowsAccount(trialUltra))
        let freeKey = SharedAPIKey(code: SharedAPIKeys.generateCode(), allowedTiers: [.free]).normalized()
        XCTAssertFalse(freeKey.allowsAccount(trialPro))
        XCTAssertFalse(freeKey.allowsAccount(trialUltra))
        var unknownAcc = AccountProfile(id: UUID(), label: "未知")
        unknownAcc.session.accountTier = .unknown
        XCTAssertFalse(proKey.allowsAccount(unknownAcc))
        let normalizedTiers = SharedAPIKey(
            code: SharedAPIKeys.generateCode(), allowedTiers: [.ultraTrial, .proTrial, .pro, .free]
        ).normalized().allowedTiers ?? []
        XCTAssertEqual(normalizedTiers, [.free, .proTrial, .pro, .ultraTrial])
    }

    func testReservationAndSettlementOnlyCountsSuccessfulRequests() throws {
        var persisted: [SharedAPIKey] = []
        let store = SharedKeyStore(
            initial: [],
            persist: { persisted = $0 }
        )
        let created = store.createKey(masterAPIKey: "master-key") { code in
            SharedAPIKey(label: "测试", code: code, maxRequests: 1)
        }
        XCTAssertEqual(persisted.count, 1)

        let res1 = try store.reserve(keyID: created.id)
        XCTAssertThrowsError(try store.reserve(keyID: created.id)) { error in
            XCTAssertEqual((error as? SharedKeyFailure)?.statusCode, 403)
        }

        // Failed request releases slot without incrementing usage.
        store.settle(res1, success: false)
        XCTAssertEqual(store.key(withID: created.id)?.usedRequests, 0)

        let res2 = try store.reserve(keyID: created.id)
        store.settle(res2, success: true)
        XCTAssertEqual(store.key(withID: created.id)?.usedRequests, 1)

        // Now exhausted.
        XCTAssertThrowsError(try store.reserve(keyID: created.id)) { error in
            XCTAssertEqual((error as? SharedKeyFailure)?.statusCode, 403)
        }
    }

    func testRateLimitingReturnsRetryAfter() throws {
        var now: TimeInterval = 1000
        let store = SharedKeyStore(
            initial: [],
            persist: { _ in },
            monotonicSeconds: { now }
        )
        let created = store.createKey(masterAPIKey: "master-key") { code in
            SharedAPIKey(label: "限速", code: code, requestsPerMinute: 2)
        }

        XCTAssertNil(try store.consumeRate(keyID: created.id))
        now += 5
        XCTAssertNil(try store.consumeRate(keyID: created.id))
        now += 5
        let retryAfter = try store.consumeRate(keyID: created.id)
        XCTAssertNotNil(retryAfter)
        XCTAssertEqual(retryAfter, 50)

        now += 51
        XCTAssertNil(try store.consumeRate(keyID: created.id))
    }

    func testTunnelAuthorizationAcceptsSharedKey() throws {
        let code = SharedAPIKeys.generateCode()
        let key = SharedAPIKey(label: "TunnelKey", code: code)
        let target = try CloudflareTunnelClient.parseTunnelRequestTarget("http://127.0.0.1:18080/v1/models")

        XCTAssertTrue(CloudflareTunnelClient.isAuthorizedTunnelRequest(
            method: "GET",
            target: target,
            headers: [("Authorization", "Bearer \(code)")],
            expectedAPIKey: "master-secret-key",
            sharedAPIKeys: [key]
        ))
        XCTAssertFalse(CloudflareTunnelClient.isAuthorizedTunnelRequest(
            method: "GET",
            target: target,
            headers: [("Authorization", "Bearer wrong-key")],
            expectedAPIKey: "master-secret-key",
            sharedAPIKeys: [key]
        ))
    }

    func testInputContextLimitNormalizationAndEstimator() throws {
        XCTAssertEqual(InputContextEstimator.estimateTextTokens("你好"), 2)
        XCTAssertEqual(InputContextEstimator.estimateTextTokens("abcd"), 1)
        XCTAssertEqual(InputContextEstimator.estimateTextTokens("你好world"), 4)
        XCTAssertEqual(InputContextEstimator.estimateTextTokens(""), 0)

        XCTAssertEqual(SharedAPIKey(maxInputTokens: 4096).normalized().maxInputTokens, 4096)
        XCTAssertNil(SharedAPIKey(maxInputTokens: 0).normalized().maxInputTokens)
        XCTAssertNil(SharedAPIKey(maxInputTokens: -1).normalized().maxInputTokens)
        XCTAssertEqual(SharedAPIKey(maxInputTokens: 20_000_000).normalized().maxInputTokens, InputContextEstimator.maxInputTokens)

        let body = try JSONValue.parse("""
        {"systemInstruction":{"parts":[{"text":"sys"}]},"contents":[{"parts":[{"text":"你好"},{"inlineData":{"mimeType":"image/png","data":"AA=="}}]}],"tools":[{"functionDeclarations":[{"name":"lookup","description":"find"}]}]}
        """)
        XCTAssertGreaterThan(InputContextEstimator.estimateGemini(body), 260)
        let small = try JSONValue.parse("""{"contents":[{"parts":[{"text":"你好你好你好"}]}]}""")
        let tiny = try JSONValue.parse("""{"contents":[{"parts":[{"text":"hi"}]}]}""")
        XCTAssertGreaterThan(InputContextEstimator.estimateGemini(small), 4)
        XCTAssertLessThanOrEqual(InputContextEstimator.estimateGemini(tiny), 4)
        XCTAssertEqual(
            InputContextEstimator.rejectionMessage(estimated: 7, limit: 4),
            "输入上下文过长：估算约 7 tokens，超过该分享 Key 的上限 4 tokens（未请求上游，不消耗额度）。"
        )
    }
}
