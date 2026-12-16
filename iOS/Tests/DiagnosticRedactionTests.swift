import XCTest
@testable import GGGateway

final class DiagnosticRedactionTests: XCTestCase {
    func testRedactsEveryCredentialWithoutMatchingCookieNameSuffixes() {
        let input = #"SAPISID=first; SID=second; sid=3; __Secure-1PSID="quoted value"; CUSTOM-SID=visible"#
        XCTAssertEqual(
            DiagnosticRedaction.sanitize(input),
            "SAPISID=<redacted>; SID=<redacted>; sid=<redacted>; __Secure-1PSID=<redacted>; CUSTOM-SID=visible"
        )
    }

    func testRedactsEntireSensitiveHeaderValues() {
        let input = "Cookie: unknown-name=sample\r\nAuthorization: Bearer sample\r\nSet-Cookie: SID=sample\r\nAccept: */*"
        XCTAssertEqual(
            DiagnosticRedaction.sanitize(input),
            "Cookie: <redacted>\r\nAuthorization: <redacted>\r\nSet-Cookie: <redacted>\r\nAccept: */*"
        )
    }

    func testRedactsBareAuthCredentialsAndQueryKeys() {
        let input = "Bearer aA9._~-+/= SAPISIDHASH 123_hash SAPISID1PHASH 124_hash SAPISID3PHASH 125_hash https://example.test/?foo=1&KEY=percent%2Fencoded#anchor"
        XCTAssertEqual(
            DiagnosticRedaction.sanitize(input),
            "Bearer <redacted> SAPISIDHASH <redacted> SAPISID1PHASH <redacted> SAPISID3PHASH <redacted> https://example.test/?foo=1&KEY=<redacted>#anchor"
        )
    }

    func testRedactsQuotedJSONAuthAndKeepsOtherFields() {
        let input = #"{"authorization":"Bearer x\"escaped","url":"https://example.test/?key=abcdef&p=2","message":"visible"}"#
        let expected = #"{"authorization":"<redacted>","url":"https://example.test/?key=<redacted>&p=2","message":"visible"}"#
        XCTAssertEqual(DiagnosticRedaction.sanitize(input), expected)
        XCTAssertEqual(DiagnosticRedaction.sanitize(expected), expected)
    }

    func testRedactsTruncatedAndReversedJSONCookieValues() {
        let truncated = "[\n    {\n        \"name\": \"SAPISID\",\n        \"value\": \"Ywib6G09wKgsuOaT/AEkL0kk2J1] 检测到等级：Pro"
        let sanitized = DiagnosticRedaction.sanitize(truncated)
        XCTAssertFalse(sanitized.contains("Ywib6G09wKgsuOaT"))
        XCTAssertEqual(DiagnosticRedaction.sanitize(sanitized), sanitized)

        let reversed = #"{"value":"secret]with}brackets","name":"__Secure-1PSIDRTS"}"#
        let sanitizedReversed = DiagnosticRedaction.sanitize(reversed)
        XCTAssertEqual(sanitizedReversed, #"{"value":"<redacted>","name":"__Secure-1PSIDRTS"}"#)
        XCTAssertEqual(DiagnosticRedaction.sanitize(sanitizedReversed), sanitizedReversed)

        let rtsForward = #"{"name":"__Secure-3PSIDRTS","value":"a]b}c"}"#
        let sanitizedRts = DiagnosticRedaction.sanitize(rtsForward)
        XCTAssertEqual(sanitizedRts, #"{"name":"__Secure-3PSIDRTS","value":"<redacted>"}"#)
        XCTAssertEqual(DiagnosticRedaction.sanitize(sanitizedRts), sanitizedRts)

        let alphabetical = #"[{"domain":".google.com","expirationDate":1800000000,"hostOnly":false,"httpOnly":true,"value":"secret","name":"SAPISID"}]"#
        XCTAssertTrue(DiagnosticRedaction.looksLikeCookie(truncated))
        XCTAssertTrue(DiagnosticRedaction.looksLikeCookie(alphabetical))
        XCTAssertTrue(DiagnosticRedaction.looksLikeCookie(String(alphabetical.prefix(80))))
        XCTAssertTrue(DiagnosticRedaction.looksLikeCookie("__Secure-1PSIDRTS=abc; __Secure-3PSIDRTS=def"))
        XCTAssertFalse(DiagnosticRedaction.looksLikeCookie("账号 1"))
    }
}
