import Foundation
import XCTest
@testable import GGGateway

final class HTTPWireParserTests: XCTestCase {
    func testFragmentedBodyWithExtensionsAndTrailers() async throws {
        let headers = "POST /v1/chat/completions?key=sample HTTP/1.1\r\nHost: localhost:18080\r\n"
            + "Transfer-Encoding: chunked\r\nExpect: 100-continue\r\n\r\n"
        let firstPacket = String(decoding: headers.utf8.dropLast(), as: UTF8.self)
        var parser = reader([firstPacket, "\n3 ; example=1\r", "\nhel\r\n2\r\n",
                             "lo\r\n0\r\nExample: value\r\n", "\r\n"])
        let head = try await parser.readHead()
        let request = try XCTUnwrap(head)
        XCTAssertEqual(request.path, "/v1/chat/completions")
        XCTAssertEqual(request.query["key"], "sample")
        XCTAssertTrue(parser.needsContinue(request))
        let body = try await parser.readBody(request)
        XCTAssertEqual(body, Data("hello".utf8))
    }

    func testAlreadyBufferedContentLengthSkipsContinue() async throws {
        var parser = reader(["POST / HTTP/1.1\r\nHost: localhost:18080\r\nContent-Length: 04\r\n"
                             + "Expect: 100-continue\r\n\r\nbody"])
        let head = try await parser.readHead()
        let request = try XCTUnwrap(head)
        XCTAssertFalse(parser.needsContinue(request))
        let body = try await parser.readBody(request)
        XCTAssertEqual(body, Data("body".utf8))
    }

    func testIncompleteAndInvalidBodiesAreRejected() async throws {
        try await assertRejected("Content-Length: 5", body: "hi", status: 400)
        try await assertRejected("Transfer-Encoding: chunked", body: "3\r\nab", status: 400)
        try await assertRejected("Transfer-Encoding: chunked", body: "1\r\na!\n0\r\n\r\n", status: 400)
        try await assertRejected("Transfer-Encoding: chunked", body: "0\r\n", status: 400)
        try await assertRejected("Transfer-Encoding: chunked", body: "\r\n", status: 400)
        try await assertRejected("Transfer-Encoding: chunked", body: "-1\r\n", status: 400)
        try await assertRejected("Transfer-Encoding: chunked", body: "7fffffffffffffff\r\n", status: 413)
        try await assertRejected("Transfer-Encoding: chunked", body: "fffffffffffffffffffffff\r\n", status: 413)
        try await assertRejected("Transfer-Encoding: chunked\r\nContent-Length: 0", body: "", status: 400)
        try await assertRejected("Content-Length: 0\r\nContent-Length: 1", body: "", status: 400)
        try await assertRejected("Content-Length: 999999999999999999999999", body: "", status: 413)
        try await assertRejected("Expect: anything-else", body: "", status: 417)
    }

    func testBrowserAccessRulesProtectLocalAPIRequests() async throws {
        let foreign = "https://example.test"
        let api = try await head(path: "/v1/chat/completions", headers: "Origin: \(foreign)\r\nSec-Fetch-Site: cross-site\r\n")
        XCTAssertThrowsError(try LocalBrowserAccess.origin(for: api, port: 18080, hasAPIKey: false))
        XCTAssertEqual(try LocalBrowserAccess.origin(for: api, port: 18080, hasAPIKey: true), foreign)

        let same = try await head(path: "/v1/models", headers: "Origin: http://localhost:18080\r\n")
        XCTAssertNil(try LocalBrowserAccess.origin(for: same, port: 18080, hasAPIKey: false))

        let nullOrigin = try await head(path: "/v1/chat/completions", headers: "Origin: null\r\nSec-Fetch-Site: cross-site\r\n")
        XCTAssertThrowsError(try LocalBrowserAccess.origin(for: nullOrigin, port: 18080, hasAPIKey: false))
        XCTAssertEqual(try LocalBrowserAccess.origin(for: nullOrigin, port: 18080, hasAPIKey: true), "null")

        let fileOrigin = try await head(path: "/v1/chat/completions", headers: "Origin: file:///tmp/index.html\r\n")
        XCTAssertThrowsError(try LocalBrowserAccess.origin(for: fileOrigin, port: 18080, hasAPIKey: true))

        let pnaHead = try await head(
            path: "/v1/models",
            headers: "Origin: https://example.github.io\r\nAccess-Control-Request-Private-Network: true\r\n"
        )
        let pnaOrigin = try LocalBrowserAccess.origin(for: pnaHead, port: 18080, hasAPIKey: true)
        XCTAssertEqual(pnaOrigin, "https://example.github.io")
        XCTAssertTrue(LocalBrowserAccess.allowsPrivateNetwork(for: pnaHead.headers, origin: pnaOrigin))
        XCTAssertFalse(LocalBrowserAccess.allowsPrivateNetwork(for: pnaHead.headers, origin: nil))
        XCTAssertFalse(LocalBrowserAccess.allowsPrivateNetwork(for: api.headers, origin: foreign))

        let noOrigin = try await head(path: "/v1/models", headers: "Sec-Fetch-Site: cross-site\r\n")
        XCTAssertThrowsError(try LocalBrowserAccess.origin(for: noOrigin, port: 18080, hasAPIKey: false))
        let nonLocalHost = try await head(path: "/", host: "elsewhere.test:18080")
        XCTAssertThrowsError(try LocalBrowserAccess.origin(for: nonLocalHost, port: 18080, hasAPIKey: true))

        let lanHost = try await head(path: "/v1/models", host: "192.168.1.23:18080")
        XCTAssertThrowsError(try LocalBrowserAccess.origin(for: lanHost, port: 18080, hasAPIKey: true, allowLANAccess: false))
        XCTAssertNil(try LocalBrowserAccess.origin(for: lanHost, port: 18080, hasAPIKey: true, allowLANAccess: true))

        let lanCrossOrigin = try await head(
            path: "/v1/chat/completions",
            host: "172.20.10.1:18080",
            headers: "Origin: http://192.168.1.10:3000\r\n"
        )
        XCTAssertEqual(
            try LocalBrowserAccess.origin(for: lanCrossOrigin, port: 18080, hasAPIKey: true, allowLANAccess: true),
            "http://192.168.1.10:3000"
        )
        XCTAssertThrowsError(try LocalBrowserAccess.origin(for: nonLocalHost, port: 18080, hasAPIKey: true, allowLANAccess: true))
        let publicIPHost = try await head(path: "/v1/models", host: "8.8.8.8:18080")
        XCTAssertThrowsError(try LocalBrowserAccess.origin(for: publicIPHost, port: 18080, hasAPIKey: true, allowLANAccess: true))
        let octalHost = try await head(path: "/v1/models", host: "010.0.0.1:18080")
        XCTAssertThrowsError(try LocalBrowserAccess.origin(for: octalHost, port: 18080, hasAPIKey: true, allowLANAccess: true))
    }

    func testLeadingDoubleSlashTargetParsesAsOriginPathAndStillRejectsMalformedTargets() async throws {
        let doubleSlash = try await head(path: "//v1/chat/completions?key=sample")
        XCTAssertEqual(doubleSlash.path, "//v1/chat/completions")
        XCTAssertEqual(doubleSlash.query["key"], "sample")

        let hostLikeDoubleSlash = try await head(path: "//evil.test:9999/v1/models?alt=sse")
        XCTAssertEqual(hostLikeDoubleSlash.path, "//evil.test:9999/v1/models")
        XCTAssertEqual(hostLikeDoubleSlash.query["alt"], "sse")

        var optionsStar = reader(["OPTIONS * HTTP/1.1\r\nHost: localhost:18080\r\n\r\n"])
        let rawOptionsHead = try await optionsStar.readHead()
        let optionsHead = try XCTUnwrap(rawOptionsHead)
        XCTAssertEqual(optionsHead.method, "OPTIONS")
        XCTAssertEqual(optionsHead.path, "*")

        for invalidLine in [
            "GET http://localhost:18080/v1/models HTTP/1.1",
            "GET /v1/models#frag HTTP/1.1",
            "GET * HTTP/1.1"
        ] {
            var parser = reader(["\(invalidLine)\r\nHost: localhost:18080\r\n\r\n"])
            do {
                _ = try await parser.readHead()
                XCTFail("Expected 400 for \(invalidLine)")
            } catch let error as HTTPRequestError {
                XCTAssertEqual(error.status, 400)
            }
        }
    }

    func testCompatibleRoutesRewriteNonStandardPathsAndHonorToggle() throws {
        XCTAssertTrue(ProxyConfig.default.compatibleRoutes)
        let decodedLegacy = try JSONDecoder().decode(ProxyConfig.self, from: Data("{}".utf8))
        XCTAssertTrue(decodedLegacy.compatibleRoutes)
        let decodedDisabled = try JSONDecoder().decode(ProxyConfig.self, from: Data(#"{"compatibleRoutes":false}"#.utf8))
        XCTAssertFalse(decodedDisabled.compatibleRoutes)

        let rewrittenCases: [(String, String, APIProtocolKind)] = [
            ("/v1beta/models", "/v1beta/models", .gemini),
            ("/v1beta/v1beta/models", "/v1beta/models", .gemini),
            ("/v1beta/models/models", "/v1beta/models", .gemini),
            ("/v1/v1beta/models/", "/v1beta/models", .gemini),
            ("/v1/v1beta/models/models", "/v1beta/models", .gemini),
            ("//v1beta//models//", "/v1beta/models", .gemini),
            ("/models", "/v1/models", .openAI),
            ("/v1/v1/models", "/v1/models", .openAI),
            ("/v1/models/models", "/v1/models", .openAI),
            ("/v1beta/v1/models", "/v1/models", .openAI),
            ("/v1beta/models/v1/models", "/v1/models", .openAI),
            ("/api/v1/models/", "/v1/models", .openAI),
            ("//v1//models/", "/v1/models", .openAI),
            ("/chat/completions", "/v1/chat/completions", .openAI),
            ("/v1/v1/chat/completions", "/v1/chat/completions", .openAI),
            ("/v1/chat/completions/chat/completions", "/v1/chat/completions", .openAI),
            ("//v1//chat/completions/", "/v1/chat/completions", .openAI),
            ("/v1/v1beta/models/pg-gemini-4-neon:generateContent", "/v1beta/models/pg-gemini-4-neon:generateContent", .gemini),
            ("/v1beta/v1beta/models/pg-gemini-4-neon:streamGenerateContent/", "/v1beta/models/pg-gemini-4-neon:streamGenerateContent", .gemini),
            ("/v1/v1/models/pg-gemini-4-neon:generateContent", "/v1/models/pg-gemini-4-neon:generateContent", .gemini),
            ("/models/pg-gemini-4-neon:streamGenerateContent", "/v1beta/models/pg-gemini-4-neon:streamGenerateContent", .gemini)
        ]
        for (raw, expected, expectedKind) in rewrittenCases {
            let actual = GatewayRoutePath.canonical(raw, compatible: true)
            XCTAssertEqual(actual, expected, "Compatible path rewrite failed for \(raw)")
            XCTAssertEqual(ClientAPIError.inferredProtocolKind(path: actual), expectedKind, "Protocol kind mismatch for \(raw)")
            XCTAssertEqual(GatewayRoutePath.canonical(raw, compatible: false), raw, "Strict mode should preserve \(raw)")
        }

        for untouched in [
            "/mymodels",
            "/mychat/completions",
            "/v1/chat/completions/extra",
            "/v1beta/models/:generateContent",
            "/v1beta/models/a:b:generateContent",
            "/v1beta/models/a/b:generateContent",
            "/foo/pg-gemini-4-neon:generateContent",
            "*"
        ] {
            let canonical = GatewayRoutePath.canonical(untouched, compatible: true)
            XCTAssertNotEqual(canonical, "/v1/models")
            XCTAssertNotEqual(canonical, "/v1beta/models")
            XCTAssertNotEqual(canonical, "/v1/chat/completions")
            XCTAssertNil(GatewayRoutePath.parseGeminiAction(canonical), "Should not match Gemini action: \(untouched)")
        }

        let streamTarget = GatewayRoutePath.parseGeminiAction("/v1beta/models/pg-gemini-4-neon:streamGenerateContent")
        XCTAssertEqual(streamTarget?.model, "pg-gemini-4-neon")
        XCTAssertEqual(streamTarget?.isStream, true)
        let syncTarget = GatewayRoutePath.parseGeminiAction("/v1/models/pg-gemini-4-neon:generateContent")
        XCTAssertEqual(syncTarget?.model, "pg-gemini-4-neon")
        XCTAssertEqual(syncTarget?.isStream, false)
        XCTAssertNil(GatewayRoutePath.parseGeminiAction("/v1beta/models/a/b:generateContent"))
        XCTAssertNil(GatewayRoutePath.parseGeminiAction("/v1beta/models/a:b:generateContent"))
    }

    private func assertRejected(_ headers: String, body: String, status: Int) async throws {
        var parser = reader(["POST / HTTP/1.1\r\nHost: localhost:18080\r\n\(headers)\r\n\r\n", body])
        do {
            let head = try await parser.readHead()
            _ = try await parser.readBody(XCTUnwrap(head))
            XCTFail("Expected status \(status)")
        } catch let error as HTTPRequestError {
            XCTAssertEqual(error.status, status)
        }
    }

    private func head(path: String, host: String = "localhost:18080", headers: String = "") async throws -> HTTPRequestHead {
        var parser = reader(["POST \(path) HTTP/1.1\r\nHost: \(host)\r\n\(headers)\r\n"])
        let result = try await parser.readHead()
        return try XCTUnwrap(result)
    }

    private func reader(_ packets: [String]) -> HTTPWireParser {
        let source = PacketSource(packets)
        return HTTPWireParser { await source.nextPacket() }
    }
}

private actor PacketSource {
    private var remaining: ArraySlice<String>

    init(_ packets: [String]) {
        remaining = packets[...]
    }

    func nextPacket() -> Data? {
        remaining.popFirst().map { Data($0.utf8) }
    }
}
