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
}
