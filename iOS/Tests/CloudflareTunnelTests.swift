import Network
import Security
import XCTest
@testable import GGGateway

final class CloudflareTunnelTests: XCTestCase {
    func testParsesRawTokenAndServiceInstallCommand() throws {
        let secretBytes = Data((1...32).map { UInt8($0) })
        let tunnelID = try XCTUnwrap(UUID(uuidString: "11111111-2222-3333-4444-555555555555"))
        let json = #"{"a":"acc-tag-123","t":"\#(tunnelID.uuidString.lowercased())","s":"\#(secretBytes.base64EncodedString())"}"#
        let rawToken = CloudflareTunnelToken.encodeBase64Raw(Data(json.utf8))

        let parsedDirect = try CloudflareTunnelToken.parse(rawToken)
        XCTAssertEqual(parsedDirect.accountTag, "acc-tag-123")
        XCTAssertEqual(parsedDirect.tunnelID, tunnelID)
        XCTAssertEqual(parsedDirect.tunnelSecret, secretBytes)
        XCTAssertEqual(parsedDirect.tunnelIDBytes.count, 16)

        let fromCmd = try CloudflareTunnelToken.parse("cloudflared.exe service install \(rawToken)")
        XCTAssertEqual(parsedDirect, fromCmd)

        let fromFlag = try CloudflareTunnelToken.parse("cloudflared tunnel run --token \(rawToken)")
        XCTAssertEqual(parsedDirect, fromFlag)

        XCTAssertThrowsError(try CloudflareTunnelToken.parse("not-a-valid-token"))
    }

    func testSerializesAndDeserializesHeaders() {
        let headers: [(String, String)] = [
            ("Content-Type", "text/event-stream; charset=utf-8"),
            ("Access-Control-Allow-Origin", "https://example.github.io"),
            ("cf-int-internal", "skip-me"),
            (":status", "200")
        ]
        let encoded = CloudflareHeaderCodec.serializeResponseHeaders(headers)
        XCTAssertFalse(encoded.contains("cf-int-internal"))
        let decoded = CloudflareHeaderCodec.deserializeHeaders(encoded)
        XCTAssertEqual(decoded.count, 2)
        XCTAssertEqual(decoded[0].0, "Content-Type")
        XCTAssertEqual(decoded[0].1, "text/event-stream; charset=utf-8")
        XCTAssertEqual(decoded[1].0, "Access-Control-Allow-Origin")
        XCTAssertEqual(decoded[1].1, "https://example.github.io")
    }

    func testCapnpFramesBuildValidBootstrapRegisterUnregisterAndFinish() throws {
        let token = CloudflareTunnelToken(
            accountTag: "account-abc",
            tunnelID: try XCTUnwrap(UUID(uuidString: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee")),
            tunnelSecret: Data(repeating: 0x42, count: 32),
            endpoint: "",
            rawToken: ""
        )
        let boot = CloudflareCapnpRpc.encodeBootstrap(questionID: 0)
        XCTAssertGreaterThanOrEqual(boot.count, 8)
        XCTAssertEqual(boot.count % 8, 0)

        let reg = CloudflareCapnpRpc.encodeRegisterConnection(
            questionID: 1,
            bootstrapQuestionID: 0,
            token: token,
            clientID: Data(repeating: 7, count: 16)
        )
        XCTAssertGreaterThanOrEqual(reg.count, 64)
        XCTAssertEqual(reg.count % 8, 0)

        let unreg = CloudflareCapnpRpc.encodeUnregisterConnection(questionID: 2, importedCapID: 0)
        XCTAssertGreaterThanOrEqual(unreg.count, 32)
        XCTAssertEqual(unreg.count % 8, 0)

        let finishKeep = CloudflareCapnpRpc.encodeFinish(questionID: 0, releaseResultCaps: false)
        XCTAssertEqual(finishKeep[36] & 1, 1)

        let finishRelease = CloudflareCapnpRpc.encodeFinish(questionID: 1, releaseResultCaps: true)
        XCTAssertEqual(finishRelease[36] & 1, 0)
    }

    func testOriginCACertificatesLoadAllThreeRoots() {
        XCTAssertEqual(CloudflareEdgeTLS.originAnchorCertificates.count, 3)
    }

    func testOriginCATrustEvaluatesRealCloudflareEdgeLongLivedLeafCertificate() throws {
        // Real public Cloudflare edge certificate served by region1.v2.argotunnel.com:7844 (15-year validity 2023-2038).
        let leafPEM = """
        -----BEGIN CERTIFICATE-----
        MIIDIzCCAsqgAwIBAgIUU/LVucf2a8ssad+yQRTscq6OUwMwCgYIKoZIzj0EAwIw
        gY8xCzAJBgNVBAYTAlVTMRMwEQYDVQQIEwpDYWxpZm9ybmlhMRYwFAYDVQQHEw1T
        YW4gRnJhbmNpc2NvMRkwFwYDVQQKExBDbG91ZEZsYXJlLCBJbmMuMTgwNgYDVQQL
        Ey9DbG91ZEZsYXJlIE9yaWdpbiBTU0wgRUNDIENlcnRpZmljYXRlIEF1dGhvcml0
        eTAeFw0yMzEyMTMxNDU4MDBaFw0zODEyMDkxNDU4MDBaMGIxGTAXBgNVBAoTEENs
        b3VkRmxhcmUsIEluYy4xHTAbBgNVBAsTFENsb3VkRmxhcmUgT3JpZ2luIENBMSYw
        JAYDVQQDEx1DbG91ZEZsYXJlIE9yaWdpbiBDZXJ0aWZpY2F0ZTBZMBMGByqGSM49
        AgEGCCqGSM49AwEHA0IABFVAi021K7cSKfjwz1460wR/3v9z9KVPsd8ZLf1anEpy
        CFcZJ7fi8VWqEoDjKeJh6obsTXsNNw1GcOHUnlbC716jggEuMIIBKjAOBgNVHQ8B
        Af8EBAMCBaAwHQYDVR0lBBYwFAYIKwYBBQUHAwIGCCsGAQUFBwMBMAwGA1UdEwEB
        /wQCMAAwHQYDVR0OBBYEFGA1Oah3DjZT2IrrSvk3GmUPLF86MB8GA1UdIwQYMBaA
        FIUwXTsqcNTt1ZJnB/3rObQaDjinMEQGCCsGAQUFBwEBBDgwNjA0BggrBgEFBQcw
        AYYoaHR0cDovL29jc3AuY2xvdWRmbGFyZS5jb20vb3JpZ2luX2VjY19jYTAnBgNV
        HREEIDAegg4qLmNmdHVubmVsLmNvbYIMY2Z0dW5uZWwuY29tMDwGA1UdHwQ1MDMw
        MaAvoC2GK2h0dHA6Ly9jcmwuY2xvdWRmbGFyZS5jb20vb3JpZ2luX2VjY19jYS5j
        cmwwCgYIKoZIzj0EAwIDRwAwRAIgZQyQXfvllsBQxkOh5p9xVF429Aed2gGct37p
        5FaDA2ACID2An38HjDOkSbHLX/2Mi4oY9scXnasN9xKyrENgJyHS
        -----END CERTIFICATE-----
        """
        let b64 = leafPEM.components(separatedBy: .newlines).filter { !$0.hasPrefix("-----") }.joined()
        let der = try XCTUnwrap(Data(base64Encoded: b64))
        let leafCert = try XCTUnwrap(SecCertificateCreateWithData(nil, der as CFData))

        XCTAssertTrue(CloudflareEdgeTLS.verifyLeafDER(der, expectedHost: "h2.cftunnel.com"))
        XCTAssertTrue(CloudflareEdgeTLS.verifyLeafDER(der, expectedHost: "cftunnel.com"))
        XCTAssertFalse(CloudflareEdgeTLS.verifyLeafDER(der, expectedHost: "a.b.cftunnel.com"))
        XCTAssertFalse(CloudflareEdgeTLS.verifyLeafDER(der, expectedHost: "evil.example.com"))

        var trustRef: SecTrust?
        let status = SecTrustCreateWithCertificates([leafCert] as CFArray, SecPolicyCreateBasicX509(), &trustRef)
        XCTAssertEqual(status, errSecSuccess)
        let trust = try XCTUnwrap(trustRef)

        XCTAssertTrue(
            CloudflareEdgeTLS.evaluateTrust(trust, sniHost: "h2.cftunnel.com", verifyHostname: true),
            "Pinned Cloudflare Origin CA verification must accept Cloudflare's official 15-year *.cftunnel.com edge cert"
        )
        XCTAssertFalse(
            CloudflareEdgeTLS.evaluateTrust(trust, sniHost: "evil.example.com", verifyHostname: true),
            "Pinned verification must still reject mismatched hostnames"
        )
        XCTAssertFalse(
            CloudflareEdgeTLS.evaluateTrust(trust, sniHost: "a.b.cftunnel.com", verifyHostname: true),
            "Pinned verification must reject multi-label wildcards per RFC 6125"
        )
    }

    func testRedactsCloudflareTunnelTokenAndInternalMarker() throws {
        let secretBytes = Data((3...34).map { UInt8($0) })
        let tunnelID = try XCTUnwrap(UUID(uuidString: "11111111-2222-3333-4444-555555555555"))
        let json = #"{"a":"acc-tag-999","t":"\#(tunnelID.uuidString.lowercased())","s":"\#(secretBytes.base64EncodedString())"}"#
        let rawToken = CloudflareTunnelToken.encodeBase64Raw(Data(json.utf8))

        let sanitizedCmd = DiagnosticRedaction.sanitize("failed: cloudflared service install \(rawToken)")
        XCTAssertFalse(sanitizedCmd.contains(rawToken))

        let sanitizedRaw = DiagnosticRedaction.sanitize("token=\(rawToken)!")
        XCTAssertFalse(sanitizedRaw.contains(rawToken))

        let sanitizedMarker = DiagnosticRedaction.sanitize("\(LocalHTTPServer.tunnelOriginHeader): deadbeef12345678")
        XCTAssertFalse(sanitizedMarker.contains("deadbeef12345678"))
    }

    func testIngressConfigParsingMatchingAndHonestVersionAck() async throws {
        let validV1 = """
        {
          "version": 1,
          "config": {
            "ingress": [
              {"hostname": "api.example.com", "path": "^/v1/", "service": "http://127.0.0.1:18080"},
              {"hostname": "*.sub.example.com", "service": "http://localhost:18080"},
              {"hostname": "hello.example.com", "service": "hello_world"},
              {"service": "http_status:404"}
            ],
            "warp-routing": {"enabled": false}
          }
        }
        """
        let parsed = try CloudflareIngressConfig.parse(validV1)
        XCTAssertEqual(parsed.forwardHostnames, ["api.example.com", "*.sub.example.com"])
        XCTAssertEqual(parsed.match(hostHeader: "api.example.com:443", rawPath: "/v1/chat/completions?foo=1"), .forwardLocal(port: 18080))
        XCTAssertEqual(parsed.match(hostHeader: "api.example.com", rawPath: "/%761/chat/completions"), .forwardLocal(port: 18080))
        XCTAssertEqual(parsed.match(hostHeader: "api.example.com", rawPath: "//v1/chat/completions"), .httpStatus(404))
        XCTAssertEqual(parsed.match(hostHeader: "api.example.com", rawPath: "/admin"), .httpStatus(404))
        XCTAssertEqual(parsed.match(hostHeader: "a.sub.example.com", rawPath: "/anything"), .forwardLocal(port: 18080))
        XCTAssertEqual(parsed.match(hostHeader: "sub.example.com", rawPath: "/anything"), .httpStatus(404))
        XCTAssertEqual(parsed.match(hostHeader: "hello.example.com", rawPath: "/"), .helloWorld)
        XCTAssertEqual(parsed.match(hostHeader: "other.example.com", rawPath: "/v1/models"), .httpStatus(404))

        // Verify exact path consistency with HTTPWireParser
        let doubleSlashTarget = try XCTUnwrap(CloudflareIngressConfig.parseCanonicalTarget("//v1//chat?x=1"))
        XCTAssertEqual(doubleSlashTarget.decodedPath, "//v1//chat")

        let client = CloudflareTunnelClient(localPortProvider: { 18080 })
        let ack1 = client.applyRemoteConfig(validV1)
        XCTAssertEqual(ack1, #"{"lastAppliedVersion":1}"#)

        // Unsupported service / warp-routing / rule-level & top-level Access must NOT advance lastAppliedVersion
        let unsupportedV2 = #"{"version":2,"config":{"ingress":[{"hostname":"bad.example.com","service":"https://10.0.0.5:8443"},{"service":"http_status:404"}]}}"#
        let ack2 = client.applyRemoteConfig(unsupportedV2)
        XCTAssertTrue(ack2.contains(#""lastAppliedVersion":1"#))
        XCTAssertTrue(ack2.contains(#""err""#))

        let unsupportedWarp = #"{"version":3,"config":{"ingress":[{"service":"http_status:404"}],"warp-routing":{"enabled":true}}}"#
        let ackWarp = client.applyRemoteConfig(unsupportedWarp)
        XCTAssertTrue(ackWarp.contains(#""lastAppliedVersion":1"#))
        XCTAssertTrue(ackWarp.contains(#""err""#))

        let unsupportedTopAccess = #"{"version":4,"config":{"originRequest":{"access":{"required":true}},"ingress":[{"hostname":"a.example.com","service":"http://127.0.0.1:18080"},{"service":"http_status:404"}]}}"#
        let ackTopAccess = client.applyRemoteConfig(unsupportedTopAccess)
        XCTAssertTrue(ackTopAccess.contains(#""lastAppliedVersion":1"#))
        XCTAssertTrue(ackTopAccess.contains(#""err""#))

        // Deleting last hostname applies validly and clears hostnames in status
        let deletedAllV5 = #"{"version":5,"config":{"ingress":[{"service":"http_status:404"}],"warp-routing":{"enabled":false}}}"#
        let ack5 = client.applyRemoteConfig(deletedAllV5)
        XCTAssertEqual(ack5, #"{"lastAppliedVersion":5}"#)
        try await Task.sleep(for: .milliseconds(50))
        let hostnamesAfterDelete = await MainActor.run { client.status.hostnames }
        XCTAssertEqual(hostnamesAfterDelete, [])
    }

    func testEarlyTunnelAuthAcceptsValidKeysAndRejectsUnauthorized() throws {
        let key = "gemini-SecretKey12345"
        let postTarget = try XCTUnwrap(CloudflareIngressConfig.parseCanonicalTarget("/v1/chat/completions"))
        let queryGood = try XCTUnwrap(CloudflareIngressConfig.parseCanonicalTarget("/v1beta/models?alt=sse&key=\(key)"))
        let queryBad = try XCTUnwrap(CloudflareIngressConfig.parseCanonicalTarget("/v1beta/models?key=nope"))

        XCTAssertTrue(CloudflareTunnelClient.isAuthorizedTunnelRequest(method: "OPTIONS", target: postTarget, headers: [], expectedAPIKey: key))
        XCTAssertFalse(CloudflareTunnelClient.isAuthorizedTunnelRequest(method: "POST", target: postTarget, headers: [], expectedAPIKey: key))
        XCTAssertFalse(CloudflareTunnelClient.isAuthorizedTunnelRequest(method: "POST", target: postTarget, headers: [("Authorization", "Bearer wrong")], expectedAPIKey: key))
        XCTAssertTrue(CloudflareTunnelClient.isAuthorizedTunnelRequest(method: "POST", target: postTarget, headers: [("Authorization", "Bearer \(key)")], expectedAPIKey: key))
        XCTAssertTrue(CloudflareTunnelClient.isAuthorizedTunnelRequest(method: "POST", target: postTarget, headers: [("x-api-key", key)], expectedAPIKey: key))
        XCTAssertTrue(CloudflareTunnelClient.isAuthorizedTunnelRequest(method: "POST", target: postTarget, headers: [("x-goog-api-key", key)], expectedAPIKey: key))
        XCTAssertTrue(CloudflareTunnelClient.isAuthorizedTunnelRequest(method: "GET", target: queryGood, headers: [], expectedAPIKey: key))
        XCTAssertFalse(CloudflareTunnelClient.isAuthorizedTunnelRequest(method: "GET", target: queryBad, headers: [], expectedAPIKey: key))
    }

    func testReleasingBodyTransferPreventsEarlyReleaseDuringInFlightWrite() {
        let budget = TunnelBufferBudget(maxTotalBytes: 1024)
        let payload = Data("hello-ios-tunnel".utf8)
        XCTAssertTrue(budget.reserve(payload.count))

        // 1. Normal write lifecycle releases budget strictly on finishWrite()
        let transfer = ReleasingBodyTransfer(data: payload) {
            budget.release(payload.count)
        }
        XCTAssertEqual(budget.currentBytes, payload.count)
        let writingBytes = transfer.beginWrite()
        XCTAssertEqual(writingBytes, payload)
        // Concurrent cancel while writing MUST NOT release budget prematurely!
        XCTAssertFalse(transfer.releaseIfNotWriting())
        XCTAssertFalse(transfer.isReleased)
        XCTAssertEqual(budget.currentBytes, payload.count)
        // Only once write finishes (contentProcessed) is buffer dropped and budget released once.
        transfer.finishWrite()
        XCTAssertTrue(transfer.isReleased)
        XCTAssertEqual(budget.currentBytes, 0)
        transfer.finishWrite()
        XCTAssertEqual(budget.currentBytes, 0)

        // 2. Cancel BEFORE beginWrite immediately drops buffer and releases budget
        XCTAssertTrue(budget.reserve(payload.count))
        let preCancel = ReleasingBodyTransfer(data: payload) {
            budget.release(payload.count)
        }
        XCTAssertTrue(preCancel.releaseIfNotWriting())
        XCTAssertTrue(preCancel.isReleased)
        XCTAssertEqual(budget.currentBytes, 0)
        XCTAssertNil(preCancel.beginWrite())

        // 3. Even if stream/session owner deallocates during an in-flight write, finishWrite() still returns budget
        final class StreamOwner: @unchecked Sendable {
            var transfer: ReleasingBodyTransfer?
        }
        XCTAssertTrue(budget.reserve(payload.count))
        let ownedCount = payload.count
        var owner: StreamOwner? = StreamOwner()
        let detachedTransfer = ReleasingBodyTransfer(data: payload) { [weak owner] in
            budget.release(ownedCount)
            owner?.transfer = nil
        }
        owner?.transfer = detachedTransfer
        XCTAssertNotNil(detachedTransfer.beginWrite())
        owner = nil
        XCTAssertEqual(budget.currentBytes, ownedCount)
        detachedTransfer.finishWrite()
        XCTAssertEqual(budget.currentBytes, 0)
    }

    func testParseIncomingRequestHeadersHandlesHTTP2PseudoHeadersAndStripsSpoofedInternalMarker() throws {
        let serializedUser = CloudflareHeaderCodec.serializeResponseHeaders([
            ("Authorization", "Bearer gemini-secret"),
            ("Origin", "https://example.github.io"),
            ("Content-Type", "application/json"),
            ("Expect", "100-continue"),
            ("X-GG-Tunnel-Origin", "spoofed-value")
        ])
        let validHeaders: [(String, String)] = [
            (":method", "POST"),
            (":scheme", "https"),
            (":authority", "api.example.com"),
            (":path", "/v1/chat/completions"),
            ("cf-int-trace", "ignored"),
            (CloudflareHeaderCodec.requestUserHeaders, serializedUser),
            ("content-length", "42")
        ]
        switch CloudflareTunnelClient.parseIncomingRequestHeaders(validHeaders) {
        case .success(let sanitized):
            XCTAssertEqual(sanitized.method, "POST")
            XCTAssertEqual(sanitized.incomingHost, "api.example.com")
            XCTAssertEqual(sanitized.target.decodedPath, "/v1/chat/completions")
            XCTAssertEqual(sanitized.declaredContentLength, 42)
            let names = sanitized.headers.map { $0.0.lowercased() }
            XCTAssertTrue(names.contains("authorization"))
            XCTAssertTrue(names.contains("origin"))
            XCTAssertTrue(names.contains("content-type"))
            XCTAssertFalse(names.contains("expect"))
            XCTAssertFalse(names.contains(LocalHTTPServer.tunnelOriginHeader))
            XCTAssertFalse(names.contains("cf-int-trace"))
        case .failure(let err):
            XCTFail("Expected valid HTTP/2 request with pseudo-headers to succeed, got \(err)")
        }

        // Pseudo-header smuggled inside user headers or CRLF in value MUST be rejected 400
        let badSerialized = "\(CloudflareTunnelToken.encodeBase64Raw(Data(":injected".utf8))):\(CloudflareTunnelToken.encodeBase64Raw(Data("bad".utf8)))"
        let smuggled: [(String, String)] = [
            (":method", "GET"),
            (":path", "/v1/models"),
            (CloudflareHeaderCodec.requestUserHeaders, badSerialized)
        ]
        if case .failure(.invalid(let status, _)) = CloudflareTunnelClient.parseIncomingRequestHeaders(smuggled) {
            XCTAssertEqual(status, 400)
        } else {
            XCTFail("Expected smuggled pseudo-header inside user headers to fail with 400")
        }

        let crlfHeader: [(String, String)] = [
            (":method", "GET"),
            (":path", "/v1/models"),
            ("x-test", "ok\r\nInjected: 1")
        ]
        if case .failure(.invalid(let status, _)) = CloudflareTunnelClient.parseIncomingRequestHeaders(crlfHeader) {
            XCTAssertEqual(status, 400)
        } else {
            XCTFail("Expected CRLF header value to fail with 400")
        }
    }

    func testAsyncBufferedChannelNeverDropsElementsWhenPushRacesWithTimeout() async throws {
        let channel = AsyncBufferedChannel<Int>()
        let total = 200
        let producer = Task.detached {
            for i in 0..<total {
                if i % 5 == 0 {
                    try? await Task.sleep(for: .milliseconds(2))
                }
                channel.push(i)
            }
            channel.close()
        }

        var received: [Int] = []
        var timeoutCount = 0
        while true {
            let next = try await channel.receive(deadline: .now + .milliseconds(1))
            switch next {
            case .element(let value):
                received.append(value)
            case .timedOut:
                timeoutCount += 1
            case .closed:
                break
            }
            if case .closed = next { break }
        }
        await producer.value
        XCTAssertEqual(received, Array(0..<total), "Channel must never drop elements across push/timeout races")
        XCTAssertGreaterThan(timeoutCount, 0)
    }

    @MainActor
    func testLocalHTTPServerForbidsEmptyAPIKeyWhenCloudflareTunnelEnabled() throws {
        var config = ProxyConfig.default
        config.localAPIKey = ""
        config.allowLANAccess = false
        config.cloudflareTunnelEnabled = true

        let pool = WebViewSignerPool(config: config)
        let upstream = MakerSuiteClient(pool: pool, config: config)
        let invocations = InvocationStore(directory: nil, retain: false, maxStorageMB: 10, retentionDays: 1)
        let server = LocalHTTPServer(config: config, pool: pool, upstream: upstream, invocations: invocations)

        let req = ParsedHTTPRequest(method: "GET", path: "/v1/models", query: [:], headers: [:], body: Data())
        XCTAssertFalse(server.validateLocalAuth(req), "Empty API key must be rejected when Cloudflare Tunnel is enabled")

        config.localAPIKey = "gemini-ValidKey1234"
        server.updateConfig(config, restartIfRunning: false)
        XCTAssertFalse(server.validateLocalAuth(req))
        let authedReq = ParsedHTTPRequest(
            method: "GET", path: "/v1/models", query: [:],
            headers: ["authorization": "Bearer gemini-ValidKey1234"], body: Data()
        )
        XCTAssertTrue(server.validateLocalAuth(authedReq))

        let formattedHeaders = server.formatSanitizedHeaders([
            "content-type": "application/json",
            LocalHTTPServer.tunnelOriginHeader: "secret-internal-marker"
        ])
        XCTAssertTrue(formattedHeaders.contains("content-type: application/json"))
        XCTAssertFalse(formattedHeaders.lowercased().contains(LocalHTTPServer.tunnelOriginHeader))
    }

    func testProxyConfigDecodesLegacyJSONWithKeepaliveDefaultsEnabled() throws {
        let legacyJSON = #"{"port":18080,"allowLANAccess":false,"localAPIKey":"gemini-abc"}"#
        let decoded = try JSONDecoder().decode(ProxyConfig.self, from: Data(legacyJSON.utf8))
        XCTAssertTrue(decoded.sseKeepaliveEnabled)
        XCTAssertTrue(decoded.tunnelPreHeaderKeepaliveEnabled)
        XCTAssertFalse(decoded.cloudflareTunnelEnabled)
        XCTAssertEqual(decoded.cloudflareTunnelConnections, 1)

        let low = try JSONDecoder().decode(ProxyConfig.self, from: Data(#"{"cloudflareTunnelConnections":0}"#.utf8))
        let high = try JSONDecoder().decode(ProxyConfig.self, from: Data(#"{"cloudflareTunnelConnections":9}"#.utf8))
        XCTAssertEqual(low.cloudflareTunnelConnections, 1)
        XCTAssertEqual(high.cloudflareTunnelConnections, 4)
    }

    func testAggregatesMultiConnectionTunnelStatus() {
        let t1 = Date(timeIntervalSince1970: 100)
        let t2 = Date(timeIntervalSince1970: 200)
        let partial = CloudflareTunnelClient.aggregateSlotStates(
            slots: [
                0: .init(phase: .connected, location: "nrt10", connectionID: "c0", error: nil, connectedSince: t1),
                1: .init(phase: .reconnecting, error: "reconnecting"),
                2: .init(phase: .connected, location: "fra18", connectionID: "c2", error: nil, connectedSince: t2),
                3: .init(phase: .connected, location: "nrt10", connectionID: "c3", error: nil, connectedSince: t2)
            ],
            targetConnections: 4,
            hostnames: ["tunnel.example.com"]
        )
        XCTAssertEqual(partial.phase, .connected)
        XCTAssertEqual(partial.activeConnections, 3)
        XCTAssertEqual(partial.targetConnections, 4)
        XCTAssertEqual(partial.location, "nrt10, fra18")
        XCTAssertEqual(partial.connectedSince, t1)
        XCTAssertNil(partial.error)

        let allFailed = CloudflareTunnelClient.aggregateSlotStates(
            slots: [
                0: .init(phase: .failed, error: "bad token"),
                1: .init(phase: .failed, error: "bad token")
            ],
            targetConnections: 2,
            hostnames: []
        )
        XCTAssertEqual(allFailed.phase, .failed)
        XCTAssertEqual(allFailed.error, "bad token")
        XCTAssertEqual(allFailed.activeConnections, 0)
    }

    func testLoopbackReaderDeliversTailBytesBeforeSurfacingErrorAndRejectsTruncatedContentLength() async throws {
        final class QueueBox: @unchecked Sendable {
            private let lock = NSLock()
            private var items: [Result<LoopbackIO.ReceivePacket?, Error>]
            init(_ items: [Result<LoopbackIO.ReceivePacket?, Error>]) { self.items = items }
            func next() throws -> LoopbackIO.ReceivePacket? {
                let item = lock.withLock { items.isEmpty ? Result<LoopbackIO.ReceivePacket?, Error>.success(nil) : items.removeFirst() }
                return try item.get()
            }
        }

        // 1. Clean single-packet response with headers + body + FIN succeeds cleanly.
        let cleanRaw = Data("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\ndata: OK\n\n".utf8)
        let cleanBox = QueueBox([.success(LoopbackIO.ReceivePacket(data: cleanRaw, isComplete: true, error: nil))])
        var cleanReader = LoopbackHTTPResponseReader(receiveChunk: { _ in try cleanBox.next() })
        let cleanHead = try await cleanReader.readHead()
        XCTAssertEqual(cleanHead.statusCode, 200)
        let cleanBody = try await cleanReader.readNextBodyChunk()
        XCTAssertEqual(String(data: cleanBody ?? Data(), encoding: .utf8), "data: OK\n\n")
        let cleanEOF = try await cleanReader.readNextBodyChunk()
        XCTAssertNil(cleanEOF)

        // 2. Mid-stream disconnect carrying final bytes + NWError delivers final bytes FIRST, then throws the error.
        let errRaw = Data("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\ndata: partial\n\n".utf8)
        let errBox = QueueBox([.success(LoopbackIO.ReceivePacket(data: errRaw, isComplete: true, error: .posix(.ECONNRESET)))])
        var errReader = LoopbackHTTPResponseReader(receiveChunk: { _ in try errBox.next() })
        _ = try await errReader.readHead()
        let partialBody = try await errReader.readNextBodyChunk()
        XCTAssertEqual(String(data: partialBody ?? Data(), encoding: .utf8), "data: partial\n\n")
        do {
            _ = try await errReader.readNextBodyChunk()
            XCTFail("Expected concurrent NWError to be thrown after delivering final bytes")
        } catch let nwError as NWError {
            guard case .posix(.ECONNRESET) = nwError else {
                return XCTFail("Expected ECONNRESET, got \(nwError)")
            }
        }

        // 3. Declared Content-Length that closes early must throw truncation error instead of clean EOF.
        let shortRaw = Data("HTTP/1.1 200 OK\r\nContent-Length: 20\r\n\r\n12345678".utf8)
        let shortBox = QueueBox([.success(LoopbackIO.ReceivePacket(data: shortRaw, isComplete: true, error: nil))])
        var shortReader = LoopbackHTTPResponseReader(receiveChunk: { _ in try shortBox.next() })
        let shortHead = try await shortReader.readHead()
        XCTAssertEqual(shortHead.contentLength, 20)
        let firstPart = try await shortReader.readNextBodyChunk()
        XCTAssertEqual(String(data: firstPart ?? Data(), encoding: .utf8), "12345678")
        do {
            _ = try await shortReader.readNextBodyChunk()
            XCTFail("Expected truncated Content-Length response to throw")
        } catch {
            XCTAssertTrue(error.localizedDescription.contains("truncated"))
        }

        // 4. HTTP2UpstreamError.requestTimeout classifies as HTTP 504 without nested parentheses.
        let classified = MakerSuiteClient.UpstreamError.classifyTransportError(HTTP2UpstreamError.requestTimeout(seconds: 1800))
        if case .transportError(let status, let message)? = classified {
            XCTAssertEqual(status, 504)
            XCTAssertEqual(message, "上游等待响应超时（超过 1800 秒）")
        } else {
            XCTFail("Expected 504 transportError, got \(String(describing: classified))")
        }
    }

    func testStaleGenerationConfigRejectedAndStopCancelsDiscovery() async throws {
        let client = CloudflareTunnelClient(
            localPortProvider: { 18080 },
            edgeDiscoveryOverride: {
                try? await Task.sleep(for: .seconds(10))
                return []
            }
        )
        let payload = #"{"a":"acct","t":"\#(UUID().uuidString.lowercased())","s":"c2VjcmV0"}"#
        let rawToken = Data(payload.utf8).base64EncodedString()
        try client.start(rawToken: rawToken, connectionCount: 1)
        try? await Task.sleep(for: .milliseconds(50))

        // Stale generation (0) attempting to apply v99 must be rejected without poisoning generation 1.
        let staleReply = client.applyRemoteConfig(
            #"{"version":99,"config":{"ingress":[{"hostname":"old.example.com","service":"http://127.0.0.1:18080"},{"service":"http_status:404"}]}}"#,
            generation: 0
        )
        XCTAssertTrue(staleReply.contains("err"))
        XCTAssertNil(client.currentIngressConfig())

        // Current generation (1) with a lower config version (v2) must still apply cleanly.
        let freshReply = client.applyRemoteConfig(
            #"{"version":2,"config":{"ingress":[{"hostname":"new.example.com","service":"http://127.0.0.1:18080"},{"service":"http_status:404"}]}}"#,
            generation: 1
        )
        XCTAssertTrue(freshReply.contains("\"lastAppliedVersion\":2"))
        XCTAssertEqual(client.currentIngressConfig()?.forwardHostnames, ["new.example.com"])

        let startedStop = ContinuousClock.now
        await client.stop()
        let elapsed = ContinuousClock.now - startedStop
        XCTAssertLessThan(elapsed, .seconds(2))
    }

    func testEdgeTargetSelectionAvoidsInUseAndExcludedIPsAndDetectsEDUPCONN() {
        let endpoints = [
            TunnelEdgeEndpoint(host: "region1.v2.argotunnel.com", port: 7844, addresses: ["198.41.192.7", "198.41.192.27", "198.41.192.37", "198.41.192.47"]),
            TunnelEdgeEndpoint(host: "region2.v2.argotunnel.com", port: 7844, addresses: ["198.41.200.13", "198.41.200.23", "198.41.200.33", "198.41.200.43"])
        ]
        var inUse = Set<String>()
        var picked: [String] = []
        for slot in 0..<4 {
            var hostAttempts: [String: Int] = [:]
            let result = CloudflareTunnelClient.selectEdgeTarget(
                endpoints: endpoints,
                connIndex: slot,
                attempt: 0,
                hostAttempts: &hostAttempts,
                inUseAddresses: inUse,
                excludedAddresses: []
            )
            XCTAssertFalse(inUse.contains(result.connectHost))
            inUse.insert(result.connectHost)
            picked.append(result.connectHost)
        }
        XCTAssertEqual(Set(picked).count, 4)

        // When slot 3 hits EDUPCONN on its first IP, excluding it rotates immediately to another unused IP.
        var retryAttempts: [String: Int] = [:]
        let rotated = CloudflareTunnelClient.selectEdgeTarget(
            endpoints: endpoints,
            connIndex: 3,
            attempt: 0,
            hostAttempts: &retryAttempts,
            inUseAddresses: Set(picked.prefix(3)),
            excludedAddresses: [picked[3]]
        )
        XCTAssertFalse(Set(picked).contains(rotated.connectHost))

        XCTAssertTrue(CloudflareTunnelClient.isDuplicateConnectionCause("EDUPCONN"))
        XCTAssertTrue(CloudflareTunnelClient.isDuplicateConnectionCause("Duplicate connection detected"))
        XCTAssertTrue(CloudflareTunnelClient.isDuplicateConnectionCause("already connected to this server"))
        XCTAssertFalse(CloudflareTunnelClient.isDuplicateConnectionCause("Invalid tunnel credentials"))

        // Empty endpoints must not crash with divide-by-zero.
        var emptyAttempts: [String: Int] = [:]
        let safeFallback = CloudflareTunnelClient.selectEdgeTarget(
            endpoints: [],
            connIndex: 0,
            attempt: 3,
            hostAttempts: &emptyAttempts,
            inUseAddresses: [],
            excludedAddresses: []
        )
        XCTAssertFalse(safeFallback.connectHost.isEmpty)

        // Effective connection count caps to distinct available edge IPs when fewer than requested.
        let narrow = [TunnelEdgeEndpoint(host: "region1.v2.argotunnel.com", port: 7844, addresses: ["198.41.192.7", "198.41.192.27"])]
        XCTAssertEqual(CloudflareTunnelClient.effectiveConnectionCount(requested: 4, endpoints: narrow), 2)
        XCTAssertEqual(CloudflareTunnelClient.effectiveConnectionCount(requested: 4, endpoints: [TunnelEdgeEndpoint(host: "region1.v2.argotunnel.com", port: 7844)]), 4)

        // IPv4-first merging preserves IPv6 addresses as fallback instead of dropping them.
        let merged = CloudflareTunnelClient.mergeAddressesPreferringIPv4([
            ["198.41.192.7"],
            ["2606:4700:a0::8", "198.41.192.27", "198.41.192.7"],
            ["2606:4700:a0::2"]
        ])
        XCTAssertEqual(merged, ["198.41.192.7", "198.41.192.27", "2606:4700:a0::8", "2606:4700:a0::2"])
    }

    func testIngressCatchAllAndOriginRequestValidationMatchesCloudflared() throws {
        // Last catch-all rule with hostname "*" is valid per cloudflared, and disableChunkedEncoding=true + connectTimeout apply cleanly.
        // Official cloudflared JSON numeric connectTimeout is in whole seconds (e.g. 180 -> 180_000 ms, never silently clamped to 120s),
        // and explicit rule connectTimeout: 0 overrides top-level (0 = no extra dial timeout).
        let starCatchAll = try CloudflareIngressConfig.parse(
            #"{"version":1,"config":{"originRequest":{"connectTimeout":"15s"},"ingress":[{"hostname":"api.example.com","service":"http://127.0.0.1:18080","originRequest":{"httpHostHeader":"","noTLSVerify":false,"disableChunkedEncoding":true,"connectTimeout":180}},{"hostname":"zero.example.com","service":"http://127.0.0.1:18080","originRequest":{"connectTimeout":0}},{"hostname":"*","service":"http_status:404"}]}}"#
        )
        XCTAssertEqual(starCatchAll.forwardHostnames, ["api.example.com", "zero.example.com"])
        XCTAssertEqual(starCatchAll.match(hostHeader: "other.example.com", rawPath: "/"), .httpStatus(404))
        XCTAssertEqual(starCatchAll.matchRuleDecodedPath(hostHeader: "api.example.com", decodedPath: "/")?.connectTimeoutMs, 180_000)
        XCTAssertEqual(starCatchAll.matchRuleDecodedPath(hostHeader: "zero.example.com", decodedPath: "/")?.connectTimeoutMs, 0)
        XCTAssertEqual(starCatchAll.matchRuleDecodedPath(hostHeader: "other.example.com", decodedPath: "/")?.connectTimeoutMs, 15_000)
        // Negative and overflow durations must throw cleanly instead of trapping.
        XCTAssertThrowsError(try CloudflareIngressConfig.parse(
            #"{"version":5,"config":{"ingress":[{"hostname":"api.example.com","service":"http://127.0.0.1:18080","originRequest":{"connectTimeout":"-5s"}},{"service":"http_status:404"}]}}"#
        ))
        XCTAssertThrowsError(try CloudflareIngressConfig.parse(
            #"{"version":6,"config":{"ingress":[{"hostname":"api.example.com","service":"http://127.0.0.1:18080","originRequest":{"connectTimeout":"999999999999999999999h"}},{"service":"http_status:404"}]}}"#
        ))
        XCTAssertThrowsError(try CloudflareIngressConfig.parse(
            #"{"version":7,"config":{"ingress":[{"hostname":"api.example.com","service":"http://127.0.0.1:18080","originRequest":{"connectTimeout":999999999999}},{"service":"http_status:404"}]}}"#
        ))

        // Catch-all rule in the middle must be rejected.
        XCTAssertThrowsError(try CloudflareIngressConfig.parse(
            #"{"version":2,"config":{"ingress":[{"hostname":"*","service":"http_status:404"},{"hostname":"api.example.com","service":"http://127.0.0.1:18080"},{"service":"http_status:404"}]}}"#
        ))
        XCTAssertThrowsError(try CloudflareIngressConfig.parse(
            #"{"version":2,"config":{"ingress":[{"service":"http_status:404"},{"hostname":"api.example.com","service":"http://127.0.0.1:18080"},{"service":"http_status:404"}]}}"#
        ))

        // Unsupported active originRequest parameters must be rejected rather than silently ignored.
        XCTAssertThrowsError(try CloudflareIngressConfig.parse(
            #"{"version":3,"config":{"ingress":[{"hostname":"api.example.com","service":"http://127.0.0.1:18080","originRequest":{"httpHostHeader":"internal.local"}},{"service":"http_status:404"}]}}"#
        ))
        XCTAssertThrowsError(try CloudflareIngressConfig.parse(
            #"{"version":4,"config":{"originRequest":{"http2Origin":true},"ingress":[{"hostname":"api.example.com","service":"http://127.0.0.1:18080"},{"service":"http_status:404"}]}}"#
        ))
    }
}
