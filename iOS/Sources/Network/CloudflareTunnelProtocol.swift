import Foundation
import Network
import Security

struct CloudflareTunnelToken: Equatable, Sendable {
    let accountTag: String
    let tunnelID: UUID
    let tunnelSecret: Data
    let endpoint: String
    let rawToken: String

    var tunnelIDBytes: Data {
        withUnsafeBytes(of: tunnelID.uuid) { Data($0) }
    }

    private static let tokenRegex = try! NSRegularExpression(
        pattern: #"(?:^|[\s="'])(eyJ[A-Za-z0-9+/_-]{16,}={0,2})(?:$|[\s"'])"#
    )

    static func extractRawToken(from input: String) -> String? {
        let trimmed = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        if trimmed.hasPrefix("eyJ"), trimmed.rangeOfCharacter(from: .whitespacesAndNewlines) == nil {
            return trimmed
        }
        let range = NSRange(trimmed.startIndex..., in: trimmed)
        guard let match = tokenRegex.firstMatch(in: trimmed, range: range),
              match.numberOfRanges > 1,
              let tokenRange = Range(match.range(at: 1), in: trimmed) else {
            return nil
        }
        return String(trimmed[tokenRange])
    }

    static func parse(_ input: String) throws -> CloudflareTunnelToken {
        guard let raw = extractRawToken(from: input) else {
            throw CloudflareTunnelProtocolError.invalidToken("未识别到有效的 Cloudflare Tunnel Token。")
        }
        guard let jsonData = decodeBase64Flexible(raw) else {
            throw CloudflareTunnelProtocolError.invalidToken("Cloudflare Tunnel Token 的 Base64 格式无效。")
        }
        guard let parsed = try? JSONValue.parse(jsonData),
              let obj = parsed.objectValue else {
            throw CloudflareTunnelProtocolError.invalidToken("Cloudflare Tunnel Token 内容不是有效的 JSON。")
        }
        let accountTag = obj["a"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let tunnelIDRaw = obj["t"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let secretB64 = obj["s"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let endpoint = obj["e"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !accountTag.isEmpty, !tunnelIDRaw.isEmpty, !secretB64.isEmpty else {
            throw CloudflareTunnelProtocolError.invalidToken("Cloudflare Tunnel Token 缺少必要字段（a / t / s）。")
        }
        guard let tunnelID = UUID(uuidString: tunnelIDRaw) else {
            throw CloudflareTunnelProtocolError.invalidToken("Cloudflare Tunnel Token 中的隧道 ID 格式无效。")
        }
        guard let secretBytes = decodeBase64Flexible(secretB64), !secretBytes.isEmpty else {
            throw CloudflareTunnelProtocolError.invalidToken("Cloudflare Tunnel Token 中的密钥无效。")
        }
        return CloudflareTunnelToken(
            accountTag: accountTag,
            tunnelID: tunnelID,
            tunnelSecret: secretBytes,
            endpoint: endpoint,
            rawToken: raw
        )
    }

    static func decodeBase64Flexible(_ encoded: String) -> Data? {
        var cleaned = encoded
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "-", with: "+")
            .replacingOccurrences(of: "_", with: "/")
        let remainder = cleaned.count % 4
        if remainder == 2 {
            cleaned.append("==")
        } else if remainder == 3 {
            cleaned.append("=")
        } else if remainder == 1 {
            return nil
        }
        return Data(base64Encoded: cleaned)
    }

    static func encodeBase64Raw(_ data: Data) -> String {
        data.base64EncodedString().replacingOccurrences(of: "=", with: "")
    }
}

enum CloudflareTunnelProtocolError: LocalizedError, Equatable, Sendable {
    case invalidToken(String)
    case invalidConfig(String)
    case invalidCapnpFrame(String)

    var errorDescription: String? {
        switch self {
        case .invalidToken(let message),
             .invalidConfig(let message),
             .invalidCapnpFrame(let message):
            return message
        }
    }
}

enum CloudflareHeaderCodec {
    static let internalUpgradeHeader = "cf-cloudflared-proxy-connection-upgrade"
    static let internalTCPProxySrcHeader = "cf-cloudflared-proxy-src"
    static let controlStreamUpgrade = "control-stream"
    static let configurationUpdateUpgrade = "update-configuration"
    static let websocketUpgrade = "websocket"

    static let requestUserHeaders = "cf-cloudflared-request-headers"
    static let responseUserHeaders = "cf-cloudflared-response-headers"
    static let responseMetaHeader = "cf-cloudflared-response-meta"

    static let responseMetaOrigin = #"{"src":"origin"}"#
    static let responseMetaCloudflared = #"{"src":"cloudflared"}"#

    static func isControlHeader(_ headerName: String) -> Bool {
        let lower = headerName.lowercased()
        return lower.hasPrefix(":")
            || lower.hasPrefix("cf-int-")
            || lower.hasPrefix("cf-cloudflared-")
            || lower.hasPrefix("cf-proxy-")
    }

    static func isWebsocketClientHeader(_ headerName: String) -> Bool {
        let lower = headerName.lowercased()
        return lower == "sec-websocket-accept" || lower == "connection" || lower == "upgrade"
    }

    static func serializeResponseHeaders(_ headers: [(String, String)]) -> String {
        var parts: [String] = []
        parts.reserveCapacity(headers.count)
        for (name, value) in headers {
            if isControlHeader(name) && !isWebsocketClientHeader(name) { continue }
            let encodedName = CloudflareTunnelToken.encodeBase64Raw(Data(name.utf8))
            let encodedValue = CloudflareTunnelToken.encodeBase64Raw(Data(value.utf8))
            parts.append("\(encodedName):\(encodedValue)")
        }
        return parts.joined(separator: ";")
    }

    static func deserializeHeaders(_ serialized: String) -> [(String, String)] {
        guard !serialized.isEmpty else { return [] }
        var result: [(String, String)] = []
        for pair in serialized.split(separator: ";", omittingEmptySubsequences: true) {
            guard let colon = pair.firstIndex(of: ":") else { continue }
            let namePart = String(pair[..<colon])
            let valuePart = String(pair[pair.index(after: colon)...])
            guard !namePart.isEmpty, !valuePart.contains(":") else { continue }
            guard let nameData = CloudflareTunnelToken.decodeBase64Flexible(namePart),
                  let valueData = CloudflareTunnelToken.decodeBase64Flexible(valuePart),
                  let name = String(data: nameData, encoding: .utf8),
                  let value = String(data: valueData, encoding: .utf8) else {
                continue
            }
            result.append((name, value))
        }
        return result
    }

    static func extractHostnamesFromConfig(_ configJSON: String) -> [String] {
        if let parsed = try? CloudflareIngressConfig.parse(configJSON) {
            return parsed.forwardHostnames
        }
        guard let root = try? JSONValue.parse(configJSON),
              let rootObj = root.objectValue else { return [] }
        let configObj = rootObj["config"]?.objectValue ?? rootObj
        guard let ingress = configObj["ingress"]?.arrayValue else { return [] }
        var seen = Set<String>()
        var hostnames: [String] = []
        for item in ingress {
            if let host = item["hostname"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines),
               !host.isEmpty, seen.insert(host).inserted {
                hostnames.append(host)
            }
        }
        return hostnames
    }
}

enum CloudflareIngressAction: Equatable, Sendable {
    case forwardLocal(port: UInt16)
    case httpStatus(Int)
    case helloWorld
}

struct CloudflareIngressRule: @unchecked Sendable {
    let hostname: String
    let pathPattern: String
    let pathRegex: NSRegularExpression?
    let action: CloudflareIngressAction
    let connectTimeoutMs: Int?

    init(
        hostname: String,
        pathPattern: String,
        pathRegex: NSRegularExpression?,
        action: CloudflareIngressAction,
        connectTimeoutMs: Int? = nil
    ) {
        self.hostname = hostname
        self.pathPattern = pathPattern
        self.pathRegex = pathRegex
        self.action = action
        self.connectTimeoutMs = connectTimeoutMs
    }

    func matches(normalizedHost: String, decodedPath: String) -> Bool {
        let hostMatch = hostname.isEmpty || hostname == "*" || Self.matchHost(ruleHost: hostname, requestHost: normalizedHost)
        let pathMatch: Bool
        if let pathRegex {
            let range = NSRange(decodedPath.startIndex..., in: decodedPath)
            pathMatch = pathRegex.firstMatch(in: decodedPath, range: range) != nil
        } else {
            pathMatch = true
        }
        return hostMatch && pathMatch
    }

    static func matchHost(ruleHost: String, requestHost: String) -> Bool {
        if ruleHost == requestHost { return true }
        if ruleHost.hasPrefix("*.") {
            let suffix = String(ruleHost.dropFirst()) // ".example.com"
            return requestHost.hasSuffix(suffix) && requestHost.count > suffix.count
        }
        return false
    }
}

struct ParsedTunnelRequestTarget: Equatable, Sendable {
    let rawTarget: String
    let decodedPath: String
    let queryItems: [(String, String)]

    static func == (lhs: ParsedTunnelRequestTarget, rhs: ParsedTunnelRequestTarget) -> Bool {
        lhs.rawTarget == rhs.rawTarget
            && lhs.decodedPath == rhs.decodedPath
            && lhs.queryItems.count == rhs.queryItems.count
            && zip(lhs.queryItems, rhs.queryItems).allSatisfy { $0.0 == $1.0 && $0.1 == $1.1 }
    }
}

struct CloudflareIngressConfig: Sendable {
    let version: Int
    let rules: [CloudflareIngressRule]

    var forwardHostnames: [String] {
        var seen = Set<String>()
        var result: [String] = []
        for rule in rules {
            guard case .forwardLocal = rule.action else { continue }
            guard !rule.hostname.isEmpty, rule.hostname != "*" else { continue }
            if seen.insert(rule.hostname).inserted {
                result.append(rule.hostname)
            }
        }
        return result
    }

    func match(hostHeader: String, rawPath: String) -> CloudflareIngressAction {
        let decodedPath = Self.parseCanonicalTarget(rawPath)?.decodedPath ?? Self.fallbackDecodedPath(rawPath)
        return matchDecodedPath(hostHeader: hostHeader, decodedPath: decodedPath)
    }

    func matchRuleDecodedPath(hostHeader: String, decodedPath: String) -> CloudflareIngressRule? {
        let normalizedHost = Self.stripHostPort(hostHeader).lowercased()
        for rule in rules where rule.matches(normalizedHost: normalizedHost, decodedPath: decodedPath) {
            return rule
        }
        return rules.last
    }

    func matchDecodedPath(hostHeader: String, decodedPath: String) -> CloudflareIngressAction {
        matchRuleDecodedPath(hostHeader: hostHeader, decodedPath: decodedPath)?.action ?? .httpStatus(503)
    }

    /// Mirrors `HTTPWireParser.readHead()` verbatim so tunnel ingress matching and LocalHTTPServer
    /// observe the exact same decoded path (preserving empty segments) and query items.
    static func parseCanonicalTarget(_ rawPath: String, method: String = "GET") -> ParsedTunnelRequestTarget? {
        let candidate = rawPath.isEmpty ? "/" : rawPath
        guard candidate.utf8.allSatisfy({ (33...126).contains($0) }) else { return nil }
        if method == "OPTIONS" && candidate == "*" {
            return ParsedTunnelRequestTarget(rawTarget: "*", decodedPath: "*", queryItems: [])
        }
        guard candidate.hasPrefix("/"),
              let components = URLComponents(string: "http://placeholder\(candidate)"),
              components.scheme == "http",
              components.host == "placeholder",
              components.port == nil,
              components.user == nil,
              components.password == nil,
              components.fragment == nil,
              components.path.hasPrefix("/") else {
            return nil
        }
        let items = (components.queryItems ?? []).map { ($0.name, $0.value ?? "") }
        return ParsedTunnelRequestTarget(rawTarget: candidate, decodedPath: components.path, queryItems: items)
    }

    private static func fallbackDecodedPath(_ rawPath: String) -> String {
        let noFrag = rawPath.split(separator: "#", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? rawPath
        let noQuery = noFrag.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? noFrag
        guard !noQuery.isEmpty else { return "/" }
        let decoded = noQuery.removingPercentEncoding ?? noQuery
        return decoded.hasPrefix("/") ? decoded : "/\(decoded)"
    }

    static func parse(_ rawJSON: String) throws -> CloudflareIngressConfig {
        guard let root = try? JSONValue.parse(rawJSON),
              let rootObj = root.objectValue else {
            throw CloudflareTunnelProtocolError.invalidConfig("Invalid configuration JSON")
        }
        let version = rootObj["version"]?.intValue ?? 0
        let configObj = rootObj["config"]?.objectValue ?? rootObj

        if configObj["warp-routing"]?["enabled"]?.boolValue == true {
            throw CloudflareTunnelProtocolError.invalidConfig("warp-routing is not supported")
        }
        let topConnectTimeoutMs = try validateOriginRequest(configObj["originRequest"]?.objectValue, scope: "Top-level originRequest")

        guard let ingressArray = configObj["ingress"]?.arrayValue else {
            throw CloudflareTunnelProtocolError.invalidConfig("Configuration is missing ingress rules")
        }
        guard !ingressArray.isEmpty else {
            throw CloudflareTunnelProtocolError.invalidConfig("Configuration ingress list is empty")
        }

        var parsedRules: [CloudflareIngressRule] = []
        parsedRules.reserveCapacity(ingressArray.count)
        let lastIndex = ingressArray.count - 1

        for (idx, item) in ingressArray.enumerated() {
            guard let obj = item.objectValue else {
                throw CloudflareTunnelProtocolError.invalidConfig("Ingress rule #\(idx) must be a JSON object")
            }
            let rawHost = (obj["hostname"]?.stringValue ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            let rawPath = (obj["path"]?.stringValue ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let rawService = (obj["service"]?.stringValue ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            guard !rawService.isEmpty else {
                throw CloudflareTunnelProtocolError.invalidConfig("Ingress rule #\(idx) is missing service")
            }
            let ruleConnectTimeoutMs = try validateOriginRequest(obj["originRequest"]?.objectValue, scope: "Ingress rule #\(idx) originRequest")
            try validateHostname(rawHost, index: idx)

            let isCatchAll = (rawHost.isEmpty || rawHost == "*") && rawPath.isEmpty
            if idx < lastIndex && isCatchAll {
                throw CloudflareTunnelProtocolError.invalidConfig("Ingress rule #\(idx) is a catch-all rule and must be the last rule")
            }
            if idx == lastIndex && !isCatchAll {
                throw CloudflareTunnelProtocolError.invalidConfig("Last ingress rule must be a catch-all rule")
            }

            let regex: NSRegularExpression?
            if !rawPath.isEmpty {
                do {
                    regex = try NSRegularExpression(pattern: rawPath)
                } catch {
                    throw CloudflareTunnelProtocolError.invalidConfig("Ingress rule #\(idx) has invalid path regex: \(error.localizedDescription)")
                }
            } else {
                regex = nil
            }
            let action = try parseService(rawService, index: idx)
            parsedRules.append(CloudflareIngressRule(
                hostname: rawHost,
                pathPattern: rawPath,
                pathRegex: regex,
                action: action,
                connectTimeoutMs: ruleConnectTimeoutMs ?? topConnectTimeoutMs
            ))
        }

        return CloudflareIngressConfig(version: version, rules: parsedRules)
    }

    private static func validateOriginRequest(_ originRequest: [String: JSONValue]?, scope: String) throws -> Int? {
        guard let originRequest else { return nil }
        if originRequest["access"]?["required"]?.boolValue == true {
            throw CloudflareTunnelProtocolError.invalidConfig(
                "\(scope) requires Cloudflare Access origin verification, which is not supported"
            )
        }
        let nonEmptyStringKeys = ["httpHostHeader", "originServerName", "caPool", "proxyType"]
        for key in nonEmptyStringKeys {
            if let value = originRequest[key]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines), !value.isEmpty {
                throw CloudflareTunnelProtocolError.invalidConfig("\(scope).\(key) is not supported by GG Gateway")
            }
        }
        // Note: disableChunkedEncoding=true is already satisfied because GG Gateway forwards
        // fixed Content-Length bodies to loopback.
        let trueBoolKeys = ["noTLSVerify", "http2Origin", "bastionMode", "matchSNItoHost"]
        for key in trueBoolKeys {
            if originRequest[key]?.boolValue == true {
                throw CloudflareTunnelProtocolError.invalidConfig("\(scope).\(key) is not supported by GG Gateway")
            }
        }
        if let proxyPort = originRequest["proxyPort"]?.intValue, proxyPort > 0 {
            throw CloudflareTunnelProtocolError.invalidConfig("\(scope).proxyPort is not supported by GG Gateway")
        }
        if let ipRules = originRequest["ipRules"]?.arrayValue, !ipRules.isEmpty {
            throw CloudflareTunnelProtocolError.invalidConfig("\(scope).ipRules is not supported by GG Gateway")
        }
        return try parseDurationMilliseconds(originRequest["connectTimeout"], field: "\(scope).connectTimeout")
    }

    private static let maxConnectTimeoutMs: Int64 = Int64(Int32.max)

    private static func parseDurationMilliseconds(_ value: JSONValue?, field: String) throws -> Int? {
        guard let value, !value.isNull else { return nil }
        switch value {
        case .int(let seconds):
            guard seconds >= 0 else {
                throw CloudflareTunnelProtocolError.invalidConfig("\(field) cannot be negative")
            }
            if seconds == 0 { return 0 }
            let (ms, overflow) = seconds.multipliedReportingOverflow(by: 1_000)
            guard !overflow, ms >= 1, ms <= maxConnectTimeoutMs else {
                throw CloudflareTunnelProtocolError.invalidConfig("\(field) is out of supported range")
            }
            return Int(ms)
        case .double(let seconds):
            guard seconds.isFinite && seconds >= 0 else {
                throw CloudflareTunnelProtocolError.invalidConfig("\(field) must be a non-negative number")
            }
            if seconds == 0 { return 0 }
            let ms = (seconds * 1_000.0).rounded()
            guard ms.isFinite && ms >= 1.0 && ms <= Double(maxConnectTimeoutMs) else {
                throw CloudflareTunnelProtocolError.invalidConfig("\(field) is out of supported range")
            }
            return Int(ms)
        case .string(let raw):
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.isEmpty { return nil }
            guard let totalMs = parseGoDurationMs(trimmed) else {
                throw CloudflareTunnelProtocolError.invalidConfig("\(field) has invalid duration: \(raw)")
            }
            if totalMs == 0 { return 0 }
            guard totalMs >= 1 && totalMs <= maxConnectTimeoutMs else {
                throw CloudflareTunnelProtocolError.invalidConfig("\(field) is out of supported range")
            }
            return Int(totalMs)
        default:
            throw CloudflareTunnelProtocolError.invalidConfig("\(field) has unsupported type")
        }
    }

    private static func parseGoDurationMs(_ text: String) -> Int64? {
        if text.hasPrefix("-") { return nil }
        if text == "0" { return 0 }
        let pattern = #"([0-9]+(?:\.[0-9]+)?)(ns|us|µs|μs|ms|s|m|h)"#
        guard let regex = try? NSRegularExpression(pattern: pattern) else { return nil }
        let nsRange = NSRange(text.startIndex..., in: text)
        let matches = regex.matches(in: text, range: nsRange)
        guard !matches.isEmpty else { return nil }
        var consumed = 0
        var totalMs = 0.0
        for m in matches {
            if m.range.location != consumed { return nil }
            consumed = m.range.location + m.range.length
            guard let numRange = Range(m.range(at: 1), in: text),
                  let unitRange = Range(m.range(at: 2), in: text),
                  let num = Double(text[numRange]), num.isFinite else { return nil }
            let delta: Double
            switch text[unitRange] {
            case "ns": delta = num / 1_000_000.0
            case "us", "µs", "μs": delta = num / 1_000.0
            case "ms": delta = num
            case "s": delta = num * 1_000.0
            case "m": delta = num * 60_000.0
            case "h": delta = num * 3_600_000.0
            default: return nil
            }
            totalMs += delta
            if !totalMs.isFinite || totalMs > Double(maxConnectTimeoutMs) {
                return nil
            }
        }
        guard consumed == nsRange.length else { return nil }
        let rounded = totalMs.rounded()
        guard rounded.isFinite && rounded >= 0.0 && rounded <= Double(maxConnectTimeoutMs) else {
            return nil
        }
        if totalMs > 0.0 && rounded == 0.0 {
            return nil
        }
        return Int64(rounded)
    }

    private static func validateHostname(_ hostname: String, index: Int) throws {
        guard !hostname.isEmpty, hostname != "*" else { return }
        if hostname.contains(":") {
            throw CloudflareTunnelProtocolError.invalidConfig("Ingress rule #\(index) hostname cannot contain a port: \(hostname)")
        }
        let starCount = hostname.filter { $0 == "*" }.count
        if starCount > 1 || (starCount == 1 && !hostname.hasPrefix("*.")) {
            throw CloudflareTunnelProtocolError.invalidConfig("Ingress rule #\(index) has unsupported wildcard hostname: \(hostname)")
        }
    }

    private static func parseService(_ service: String, index: Int) throws -> CloudflareIngressAction {
        let lower = service.lowercased()
        if lower == "hello_world" || lower == "hello-world" {
            return .helloWorld
        }
        if lower.hasPrefix("http_status:") {
            let suffix = String(service.dropFirst("http_status:".count))
            guard suffix.count == 3, let code = Int(suffix), (100...599).contains(code) else {
                throw CloudflareTunnelProtocolError.invalidConfig("Ingress rule #\(index) has invalid http_status: \(service)")
            }
            return .httpStatus(code)
        }
        guard let components = URLComponents(string: service),
              let scheme = components.scheme?.lowercased(),
              scheme == "http",
              let host = components.host?.lowercased(),
              host == "127.0.0.1" || host == "localhost" || host == "::1" || host == "[::1]",
              components.user == nil,
              components.password == nil,
              components.path.isEmpty || components.path == "/",
              components.query == nil,
              components.fragment == nil else {
            throw CloudflareTunnelProtocolError.invalidConfig("Ingress rule #\(index) service is not supported by GG Gateway: \(service)")
        }
        let portValue = components.port ?? 80
        guard (1...65535).contains(portValue), let port = UInt16(exactly: portValue) else {
            throw CloudflareTunnelProtocolError.invalidConfig("Ingress rule #\(index) has invalid port: \(portValue)")
        }
        return .forwardLocal(port: port)
    }

    static func stripHostPort(_ hostHeader: String) -> String {
        let trimmed = hostHeader.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        if trimmed.hasPrefix("[") {
            if let end = trimmed.firstIndex(of: "]") {
                return String(trimmed[...end])
            }
            return trimmed
        }
        let colons = trimmed.indices.filter { trimmed[$0] == ":" }
        if colons.count == 1, let colon = colons.first, colon > trimmed.startIndex {
            return String(trimmed[..<colon])
        }
        return trimmed
    }
}

enum CloudflareEdgeTLS {
    static let http2SNI = "h2.cftunnel.com"
    static let defaultEdgePort: UInt16 = 7844
    static let srvRecord = "_v2-origintunneld._tcp.argotunnel.com"
    static let fallbackEdgeHosts = ["region1.v2.argotunnel.com", "region2.v2.argotunnel.com"]

    // Official Cloudflare Origin CA root certificates (ECC, RSA, Origin Pull) used to verify edge nodes.
    private static let originCAPEMs: [String] = [
        """
        -----BEGIN CERTIFICATE-----
        MIICiTCCAi6gAwIBAgIUXZP3MWb8MKwBE1Qbawsp1sfA/Y4wCgYIKoZIzj0EAwIw
        gY8xCzAJBgNVBAYTAlVTMRMwEQYDVQQIEwpDYWxpZm9ybmlhMRYwFAYDVQQHEw1T
        YW4gRnJhbmNpc2NvMRkwFwYDVQQKExBDbG91ZEZsYXJlLCBJbmMuMTgwNgYDVQQL
        Ey9DbG91ZEZsYXJlIE9yaWdpbiBTU0wgRUNDIENlcnRpZmljYXRlIEF1dGhvcml0
        eTAeFw0xOTA4MjMyMTA4MDBaFw0yOTA4MTUxNzAwMDBaMIGPMQswCQYDVQQGEwJV
        UzETMBEGA1UECBMKQ2FsaWZvcm5pYTEWMBQGA1UEBxMNU2FuIEZyYW5jaXNjbzEZ
        MBcGA1UEChMQQ2xvdWRGbGFyZSwgSW5jLjE4MDYGA1UECxMvQ2xvdWRGbGFyZSBP
        cmlnaW4gU1NMIEVDQyBDZXJ0aWZpY2F0ZSBBdXRob3JpdHkwWTATBgcqhkjOPQIB
        BggqhkjOPQMBBwNCAASR+sGALuaGshnUbcxKry+0LEXZ4NY6JUAtSeA6g87K3jaA
        xpIg9G50PokpfWkhbarLfpcZu0UAoYy2su0EhN7wo2YwZDAOBgNVHQ8BAf8EBAMC
        AQYwEgYDVR0TAQH/BAgwBgEB/wIBAjAdBgNVHQ4EFgQUhTBdOypw1O3VkmcH/es5
        tBoOOKcwHwYDVR0jBBgwFoAUhTBdOypw1O3VkmcH/es5tBoOOKcwCgYIKoZIzj0E
        AwIDSQAwRgIhAKilfntP2ILGZjwajktkBtXE1pB4Y/fjAfLkIRUzrI15AiEA5UCL
        XYZZ9m2c3fKwIenMMojL1eqydsgqj/wK4p5kagQ=
        -----END CERTIFICATE-----
        """,
        """
        -----BEGIN CERTIFICATE-----
        MIIEADCCAuigAwIBAgIID+rOSdTGfGcwDQYJKoZIhvcNAQELBQAwgYsxCzAJBgNV
        BAYTAlVTMRkwFwYDVQQKExBDbG91ZEZsYXJlLCBJbmMuMTQwMgYDVQQLEytDbG91
        ZEZsYXJlIE9yaWdpbiBTU0wgQ2VydGlmaWNhdGUgQXV0aG9yaXR5MRYwFAYDVQQH
        Ew1TYW4gRnJhbmNpc2NvMRMwEQYDVQQIEwpDYWxpZm9ybmlhMB4XDTE5MDgyMzIx
        MDgwMFoXDTI5MDgxNTE3MDAwMFowgYsxCzAJBgNVBAYTAlVTMRkwFwYDVQQKExBD
        bG91ZEZsYXJlLCBJbmMuMTQwMgYDVQQLEytDbG91ZEZsYXJlIE9yaWdpbiBTU0wg
        Q2VydGlmaWNhdGUgQXV0aG9yaXR5MRYwFAYDVQQHEw1TYW4gRnJhbmNpc2NvMRMw
        EQYDVQQIEwpDYWxpZm9ybmlhMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKC
        AQEAwEiVZ/UoQpHmFsHvk5isBxRehukP8DG9JhFev3WZtG76WoTthvLJFRKFCHXm
        V6Z5/66Z4S09mgsUuFwvJzMnE6Ej6yIsYNCb9r9QORa8BdhrkNn6kdTly3mdnykb
        OomnwbUfLlExVgNdlP0XoRoeMwbQ4598foiHblO2B/LKuNfJzAMfS7oZe34b+vLB
        yrP/1bgCSLdc1AxQc1AC0EsQQhgcyTJNgnG4va1c7ogPlwKyhbDyZ4e59N5lbYPJ
        SmXI/cAe3jXj1FBLJZkwnoDKe0v13xeF+nF32smSH0qB7aJX2tBMW4TWtFPmzs5I
        lwrFSySWAdwYdgxw180yKU0dvwIDAQABo2YwZDAOBgNVHQ8BAf8EBAMCAQYwEgYD
        VR0TAQH/BAgwBgEB/wIBAjAdBgNVHQ4EFgQUJOhTV118NECHqeuU27rhFnj8KaQw
        HwYDVR0jBBgwFoAUJOhTV118NECHqeuU27rhFnj8KaQwDQYJKoZIhvcNAQELBQAD
        ggEBAHwOf9Ur1l0Ar5vFE6PNrZWrDfQIMyEfdgSKofCdTckbqXNTiXdgbHs+TWoQ
        wAB0pfJDAHJDXOTCWRyTeXOseeOi5Btj5CnEuw3P0oXqdqevM1/+uWp0CM35zgZ8
        VD4aITxity0djzE6Qnx3Syzz+ZkoBgTnNum7d9A66/V636x4vTeqbZFBr9erJzgz
        hhurjcoacvRNhnjtDRM0dPeiCJ50CP3wEYuvUzDHUaowOsnLCjQIkWbR7Ni6KEIk
        MOz2U0OBSif3FTkhCgZWQKOOLo1P42jHC3ssUZAtVNXrCk3fw9/E15k8NPkBazZ6
        0iykLhH1trywrKRMVw67F44IE8Y=
        -----END CERTIFICATE-----
        """,
        """
        -----BEGIN CERTIFICATE-----
        MIIGCjCCA/KgAwIBAgIIV5G6lVbCLmEwDQYJKoZIhvcNAQENBQAwgZAxCzAJBgNV
        BAYTAlVTMRkwFwYDVQQKExBDbG91ZEZsYXJlLCBJbmMuMRQwEgYDVQQLEwtPcmln
        aW4gUHVsbDEWMBQGA1UEBxMNU2FuIEZyYW5jaXNjbzETMBEGA1UECBMKQ2FsaWZv
        cm5pYTEjMCEGA1UEAxMab3JpZ2luLXB1bGwuY2xvdWRmbGFyZS5uZXQwHhcNMTkx
        MDEwMTg0NTAwWhcNMjkxMTAxMTcwMDAwWjCBkDELMAkGA1UEBhMCVVMxGTAXBgNV
        BAoTEENsb3VkRmxhcmUsIEluYy4xFDASBgNVBAsTC09yaWdpbiBQdWxsMRYwFAYD
        VQQHEw1TYW4gRnJhbmNpc2NvMRMwEQYDVQQIEwpDYWxpZm9ybmlhMSMwIQYDVQQD
        ExpvcmlnaW4tcHVsbC5jbG91ZGZsYXJlLm5ldDCCAiIwDQYJKoZIhvcNAQEBBQAD
        ggIPADCCAgoCggIBAN2y2zojYfl0bKfhp0AJBFeV+jQqbCw3sHmvEPwLmqDLqynI
        42tZXR5y914ZB9ZrwbL/K5O46exd/LujJnV2b3dzcx5rtiQzso0xzljqbnbQT20e
        ihx/WrF4OkZKydZzsdaJsWAPuplDH5P7J82q3re88jQdgE5hqjqFZ3clCG7lxoBw
        hLaazm3NJJlUfzdk97ouRvnFGAuXd5cQVx8jYOOeU60sWqmMe4QHdOvpqB91bJoY
        QSKVFjUgHeTpN8tNpKJfb9LIn3pun3bC9NKNHtRKMNX3Kl/sAPq7q/AlndvA2Kw3
        Dkum2mHQUGdzVHqcOgea9BGjLK2h7SuX93zTWL02u799dr6Xkrad/WShHchfjjRn
        aL35niJUDr02YJtPgxWObsrfOU63B8juLUphW/4BOjjJyAG5l9j1//aUGEi/sEe5
        lqVv0P78QrxoxR+MMXiJwQab5FB8TG/ac6mRHgF9CmkX90uaRh+OC07XjTdfSKGR
        PpM9hB2ZhLol/nf8qmoLdoD5HvODZuKu2+muKeVHXgw2/A6wM7OwrinxZiyBk5Hh
        CvaADH7PZpU6z/zv5NU5HSvXiKtCzFuDu4/Zfi34RfHXeCUfHAb4KfNRXJwMsxUa
        +4ZpSAX2G6RnGU5meuXpU5/V+DQJp/e69XyyY6RXDoMywaEFlIlXBqjRRA2pAgMB
        AAGjZjBkMA4GA1UdDwEB/wQEAwIBBjASBgNVHRMBAf8ECDAGAQH/AgECMB0GA1Ud
        DgQWBBRDWUsraYuA4REzalfNVzjann3F6zAfBgNVHSMEGDAWgBRDWUsraYuA4REz
        alfNVzjann3F6zANBgkqhkiG9w0BAQ0FAAOCAgEAkQ+T9nqcSlAuW/90DeYmQOW1
        QhqOor5psBEGvxbNGV2hdLJY8h6QUq48BCevcMChg/L1CkznBNI40i3/6heDn3IS
        zVEwXKf34pPFCACWVMZxbQjkNRTiH8iRur9EsaNQ5oXCPJkhwg2+IFyoPAAYURoX
        VcI9SCDUa45clmYHJ/XYwV1icGVI8/9b2JUqklnOTa5tugwIUi5sTfipNcJXHhgz
        6BKYDl0/UP0lLKbsUETXeTGDiDpxZYIgbcFrRDDkHC6BSvdWVEiH5b9mH2BON60z
        0O0j8EEKTwi9jnafVtZQXP/D8yoVowdFDjXcKkOPF/1gIh9qrFR6GdoPVgB3SkLc
        5ulBqZaCHm563jsvWb/kXJnlFxW+1bsO9BDD6DweBcGdNurgmH625wBXksSdD7y/
        fakk8DagjbjKShYlPEFOAqEcliwjF45eabL0t27MJV61O/jHzHL3dknXeE4BDa2j
        bA+JbyJeUMtU7KMsxvx82RmhqBEJJDBCJ3scVptvhDMRrtqDBW5JShxoAOcpFQGm
        iYWicn46nPDjgTU0bX1ZPpTpryXbvciVL5RkVBuyX2ntcOLDPlZWgxZCBp96x07F
        AnOzKgZk4RzZPNAxCXERVxajn/FLcOhglVAKo5H0ac+AitlQ0ip55D2/mf8o72tM
        fVQ6VpyjEXdiIXWUq/o=
        -----END CERTIFICATE-----
        """
    ]

    static let originAnchorCertificates: [SecCertificate] = originCAPEMs.compactMap { pem in
        let base64 = pem
            .components(separatedBy: .newlines)
            .filter { !$0.hasPrefix("-----") }
            .joined()
        guard let der = Data(base64Encoded: base64) else { return nil }
        return SecCertificateCreateWithData(nil, der as CFData)
    }

    private static let verifyQueue = DispatchQueue(label: "com.gggateway.app.cftunnel.tls-verify", qos: .userInitiated)
    private static let oidSAN: [UInt8] = [0x55, 0x1D, 0x11] // 2.5.29.17
    private static let oidEKU: [UInt8] = [0x55, 0x1D, 0x25] // 2.5.29.37
    private static let oidServerAuth: [UInt8] = [0x2B, 0x06, 0x01, 0x05, 0x05, 0x07, 0x03, 0x01] // 1.3.6.1.5.5.7.3.1

    static func makeTLSOptions(sniHost: String = http2SNI, verifyHostname: Bool = true) -> NWProtocolTLS.Options {
        let options = NWProtocolTLS.Options()
        let secOptions = options.securityProtocolOptions
        sec_protocol_options_set_tls_server_name(secOptions, sniHost)
        sec_protocol_options_set_min_tls_protocol_version(secOptions, .TLSv12)
        // Intentionally do NOT set ALPN (matching cloudflared HTTP/2 edge protocol).
        sec_protocol_options_set_verify_block(secOptions, { _, secTrust, completion in
            let trust = sec_trust_copy_ref(secTrust).takeRetainedValue()
            let accepted = evaluateTrust(trust, sniHost: sniHost, verifyHostname: verifyHostname)
            completion(accepted)
        }, verifyQueue)
        return options
    }

    static func evaluateTrust(_ trust: SecTrust, sniHost: String, verifyHostname: Bool) -> Bool {
        // Avoid blocking TLS handshake on port-80 OCSP fetches (e.g. ocsp.cloudflare.com).
        SecTrustSetNetworkFetchAllowed(trust, false)
        let anchors = originAnchorCertificates

        // Path 1: Standard Apple SSL policy (succeeds for any WebPKI or <=825d leaf cert).
        let sslPolicy = SecPolicyCreateSSL(true, verifyHostname ? (sniHost as CFString) : nil)
        SecTrustSetPolicies(trust, sslPolicy)
        if !anchors.isEmpty {
            SecTrustSetAnchorCertificates(trust, anchors as CFArray)
            SecTrustSetAnchorCertificatesOnly(trust, false)
        }
        var sslError: CFError?
        if SecTrustEvaluateWithError(trust, &sslError) {
            return true
        }

        // Path 2: Cloudflare's official *.cftunnel.com Origin CA leaf certificate has a 15-year lifetime
        // (e.g. 2023-2038), which Apple's iOS 13+ SSL policy unconditionally rejects (>825 days) even with
        // custom anchors. Strictly pin ONLY to Cloudflare's 3 Origin CA roots with BasicX509 cryptographic
        // chain & expiry verification, then enforce RFC 6125 SAN hostname matching and serverAuth EKU.
        guard !anchors.isEmpty else {
            DiagnosticLogger.shared.warn("Tunnel", "Cloudflare 边缘 TLS 校验失败：未加载 Origin CA 锚点")
            return false
        }
        SecTrustSetAnchorCertificates(trust, anchors as CFArray)
        SecTrustSetAnchorCertificatesOnly(trust, true)
        SecTrustSetPolicies(trust, SecPolicyCreateBasicX509())
        var x509Error: CFError?
        guard SecTrustEvaluateWithError(trust, &x509Error) else {
            let sslDesc = (sslError as Error?)?.localizedDescription ?? "unknown"
            let x509Desc = (x509Error as Error?)?.localizedDescription ?? "unknown"
            DiagnosticLogger.shared.warn("Tunnel", "Cloudflare 边缘 TLS 证书链校验失败（SSL: \(sslDesc) | X509: \(x509Desc)）")
            return false
        }

        guard let chain = SecTrustCopyCertificateChain(trust) as? [SecCertificate],
              let leaf = chain.first else {
            DiagnosticLogger.shared.warn("Tunnel", "Cloudflare 边缘 TLS 证书链为空")
            return false
        }
        let leafDER = SecCertificateCopyData(leaf) as Data
        let leafOK = verifyLeafDER(leafDER, expectedHost: verifyHostname ? sniHost : nil)
        if !leafOK {
            DiagnosticLogger.shared.warn("Tunnel", "Cloudflare 边缘叶子证书 SAN/EKU 校验未通过（期望主机 \(sniHost)）")
        }
        return leafOK
    }

    static func verifyLeafDER(_ der: Data, expectedHost: String?) -> Bool {
        let bytes = [UInt8](der)
        guard let extensions = extractX509Extensions(bytes) else { return false }

        var dnsSANs: [String] = []
        var ekuOIDs: [[UInt8]]? = nil

        for ext in extensions {
            if ext.oid == oidSAN {
                dnsSANs.append(contentsOf: parseSANDNSNames(ext.value))
            } else if ext.oid == oidEKU {
                ekuOIDs = parseEKUOIDs(ext.value)
            }
        }

        // If EKU is present, it MUST include id-kp-serverAuth.
        if let ekuOIDs, !ekuOIDs.contains(oidServerAuth) {
            return false
        }

        if let expectedHost {
            let target = expectedHost.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            guard !target.isEmpty, dnsSANs.contains(where: { matchesRFC6125DNSName(pattern: $0, host: target) }) else {
                return false
            }
        }
        return true
    }

    private struct DERElement {
        let tag: UInt8
        let contentStart: Int
        let contentEnd: Int
        let nextOffset: Int
    }

    private static func readDERElement(_ bytes: [UInt8], at offset: Int, limit: Int) -> DERElement? {
        guard offset + 2 <= limit else { return nil }
        let tag = bytes[offset]
        let lenByte = bytes[offset + 1]
        var cursor = offset + 2
        let length: Int
        if (lenByte & 0x80) == 0 {
            length = Int(lenByte)
        } else {
            let numOctets = Int(lenByte & 0x7F)
            guard numOctets >= 1, numOctets <= 4, cursor + numOctets <= limit else { return nil }
            var acc = 0
            for _ in 0..<numOctets {
                acc = (acc << 8) | Int(bytes[cursor])
                cursor += 1
            }
            length = acc
        }
        let end = cursor + length
        guard end <= limit else { return nil }
        return DERElement(tag: tag, contentStart: cursor, contentEnd: end, nextOffset: end)
    }

    private static func extractX509Extensions(_ bytes: [UInt8]) -> [(oid: [UInt8], value: [UInt8])]? {
        guard let cert = readDERElement(bytes, at: 0, limit: bytes.count), cert.tag == 0x30,
              let tbs = readDERElement(bytes, at: cert.contentStart, limit: cert.contentEnd), tbs.tag == 0x30 else {
            return nil
        }
        var cursor = tbs.contentStart
        var extWrapper: DERElement?
        while cursor < tbs.contentEnd {
            guard let elem = readDERElement(bytes, at: cursor, limit: tbs.contentEnd) else { return nil }
            if elem.tag == 0xA3 {
                extWrapper = elem
                break
            }
            cursor = elem.nextOffset
        }
        guard let wrapper = extWrapper,
              let extSeq = readDERElement(bytes, at: wrapper.contentStart, limit: wrapper.contentEnd),
              extSeq.tag == 0x30 else {
            return nil
        }
        var result: [(oid: [UInt8], value: [UInt8])] = []
        var extCursor = extSeq.contentStart
        while extCursor < extSeq.contentEnd {
            guard let ext = readDERElement(bytes, at: extCursor, limit: extSeq.contentEnd), ext.tag == 0x30 else {
                return nil
            }
            extCursor = ext.nextOffset
            guard let oidElem = readDERElement(bytes, at: ext.contentStart, limit: ext.contentEnd), oidElem.tag == 0x06 else {
                continue
            }
            var inner = oidElem.nextOffset
            guard var nextElem = readDERElement(bytes, at: inner, limit: ext.contentEnd) else { continue }
            if nextElem.tag == 0x01 { // optional critical BOOLEAN
                inner = nextElem.nextOffset
                guard let octElem = readDERElement(bytes, at: inner, limit: ext.contentEnd) else { continue }
                nextElem = octElem
            }
            guard nextElem.tag == 0x04 else { continue } // OCTET STRING extnValue
            let oid = Array(bytes[oidElem.contentStart..<oidElem.contentEnd])
            let val = Array(bytes[nextElem.contentStart..<nextElem.contentEnd])
            result.append((oid: oid, value: val))
        }
        return result
    }

    private static func parseSANDNSNames(_ extValue: [UInt8]) -> [String] {
        guard let seq = readDERElement(extValue, at: 0, limit: extValue.count), seq.tag == 0x30 else {
            return []
        }
        var names: [String] = []
        var cursor = seq.contentStart
        while cursor < seq.contentEnd {
            guard let entry = readDERElement(extValue, at: cursor, limit: seq.contentEnd) else { break }
            cursor = entry.nextOffset
            if entry.tag == 0x82, // [2] IMPLICIT IA5String (dNSName)
               let str = String(bytes: extValue[entry.contentStart..<entry.contentEnd], encoding: .ascii) {
                names.append(str.lowercased())
            }
        }
        return names
    }

    private static func parseEKUOIDs(_ extValue: [UInt8]) -> [[UInt8]] {
        guard let seq = readDERElement(extValue, at: 0, limit: extValue.count), seq.tag == 0x30 else {
            return []
        }
        var oids: [[UInt8]] = []
        var cursor = seq.contentStart
        while cursor < seq.contentEnd {
            guard let entry = readDERElement(extValue, at: cursor, limit: seq.contentEnd) else { break }
            cursor = entry.nextOffset
            if entry.tag == 0x06 {
                oids.append(Array(extValue[entry.contentStart..<entry.contentEnd]))
            }
        }
        return oids
    }

    private static func matchesRFC6125DNSName(pattern: String, host: String) -> Bool {
        let p = pattern.lowercased()
        let h = host.lowercased()
        if p == h { return true }
        // Single-label leftmost wildcard only (e.g. *.cftunnel.com matches h2.cftunnel.com, NOT a.b.cftunnel.com or cftunnel.com).
        guard p.hasPrefix("*.") else { return false }
        let suffix = String(p.dropFirst()) // ".cftunnel.com"
        guard h.hasSuffix(suffix), h.count > suffix.count else { return false }
        let prefix = h.dropLast(suffix.count)
        return !prefix.isEmpty && !prefix.contains(".")
    }
}

enum TunnelRpcMessage: Equatable, Sendable {
    case bootstrapReturn(answerID: UInt32, importedCapID: UInt32?)
    case registerSuccess(answerID: UInt32, connectionUUID: String, locationName: String, remotelyManaged: Bool)
    case registerRejected(answerID: UInt32, cause: String, retryAfterNanos: Int64, shouldRetry: Bool)
    case unregisterAck(answerID: UInt32)
    case rpcException(answerID: UInt32?, reason: String)
    case other(messageWhich: UInt16)
}

enum CloudflareCapnpRpc {
    static let defaultClientVersion = "2026.12.0"
    static let registrationServerInterfaceID: UInt64 = 0xf71695ec7fe85497
    static let methodRegisterConnection: UInt16 = 0
    static let methodUnregisterConnection: UInt16 = 1

    private static let msgAbort: UInt16 = 1
    private static let msgCall: UInt16 = 2
    private static let msgReturn: UInt16 = 3
    private static let msgFinish: UInt16 = 4
    private static let msgBootstrap: UInt16 = 8

    static func encodeBootstrap(questionID: UInt32 = 0) -> Data {
        var w = SegmentBuilder()
        let rootPtr = w.allocWords(1)
        let msg = w.allocStruct(dataWords: 1, ptrCount: 1)
        w.writeStructPtr(at: rootPtr, target: msg)
        w.putU16(at: msg.dataByteOffset, msgBootstrap)

        let boot = w.allocStruct(dataWords: 1, ptrCount: 1)
        w.writeStructPtr(at: msg.ptrWord(0), target: boot)
        w.putU32(at: boot.dataByteOffset, questionID)
        return w.toFramedData()
    }

    static func encodeRegisterConnection(
        questionID: UInt32 = 1,
        bootstrapQuestionID: UInt32 = 0,
        token: CloudflareTunnelToken,
        clientID: Data,
        connIndex: UInt8 = 0,
        numPreviousAttempts: UInt8 = 0,
        version: String = defaultClientVersion,
        arch: String = "darwin_arm64",
        features: [String] = ["serialized_headers", "allow_remote_config"]
    ) -> Data {
        var w = SegmentBuilder()
        let rootPtr = w.allocWords(1)
        let msg = w.allocStruct(dataWords: 1, ptrCount: 1)
        w.writeStructPtr(at: rootPtr, target: msg)
        w.putU16(at: msg.dataByteOffset, msgCall)

        let call = w.allocStruct(dataWords: 3, ptrCount: 3)
        w.writeStructPtr(at: msg.ptrWord(0), target: call)
        w.putU32(at: call.dataByteOffset + 0, questionID)
        w.putU16(at: call.dataByteOffset + 4, methodRegisterConnection)
        w.putU16(at: call.dataByteOffset + 6, 0) // sendResultsTo = caller
        w.putU64(at: call.dataByteOffset + 8, registrationServerInterfaceID)

        // target: MessageTarget -> promisedAnswer(bootstrapQuestionID)
        let target = w.allocStruct(dataWords: 1, ptrCount: 1)
        w.writeStructPtr(at: call.ptrWord(0), target: target)
        w.putU16(at: target.dataByteOffset + 4, 1) // which = promisedAnswer
        let promised = w.allocStruct(dataWords: 1, ptrCount: 1)
        w.writeStructPtr(at: target.ptrWord(0), target: promised)
        w.putU32(at: promised.dataByteOffset + 0, bootstrapQuestionID)

        // params: Payload
        let payload = w.allocStruct(dataWords: 0, ptrCount: 2)
        w.writeStructPtr(at: call.ptrWord(1), target: payload)

        // RegistrationServer_registerConnection_Params (data=8B=1w, ptrs=3)
        let params = w.allocStruct(dataWords: 1, ptrCount: 3)
        w.writeStructPtr(at: payload.ptrWord(0), target: params)
        w.putU8(at: params.dataByteOffset + 0, connIndex)

        // ptr(0): TunnelAuth (data=0w, ptrs=2)
        let auth = w.allocStruct(dataWords: 0, ptrCount: 2)
        w.writeStructPtr(at: params.ptrWord(0), target: auth)
        w.writeText(at: auth.ptrWord(0), token.accountTag)
        w.writeData(at: auth.ptrWord(1), token.tunnelSecret)

        // ptr(1): tunnelId (16 bytes)
        w.writeData(at: params.ptrWord(1), token.tunnelIDBytes)

        // ptr(2): ConnectionOptions (data=8B=1w, ptrs=2)
        let options = w.allocStruct(dataWords: 1, ptrCount: 2)
        w.writeStructPtr(at: params.ptrWord(2), target: options)
        w.putU8(at: options.dataByteOffset + 0, 0) // replaceExisting = false
        w.putU8(at: options.dataByteOffset + 1, 0) // compressionQuality = 0
        w.putU8(at: options.dataByteOffset + 2, numPreviousAttempts)

        // ClientInfo (data=0w, ptrs=4)
        let clientInfo = w.allocStruct(dataWords: 0, ptrCount: 4)
        w.writeStructPtr(at: options.ptrWord(0), target: clientInfo)
        w.writeData(at: clientInfo.ptrWord(0), clientID)
        w.writeTextList(at: clientInfo.ptrWord(1), features)
        w.writeText(at: clientInfo.ptrWord(2), version)
        w.writeText(at: clientInfo.ptrWord(3), arch)

        // originLocalIp = 127.0.0.1
        w.writeData(at: options.ptrWord(1), Data([127, 0, 0, 1]))

        return w.toFramedData()
    }

    static func encodeUnregisterConnection(
        questionID: UInt32 = 2,
        bootstrapQuestionID: UInt32 = 0,
        importedCapID: UInt32? = nil
    ) -> Data {
        var w = SegmentBuilder()
        let rootPtr = w.allocWords(1)
        let msg = w.allocStruct(dataWords: 1, ptrCount: 1)
        w.writeStructPtr(at: rootPtr, target: msg)
        w.putU16(at: msg.dataByteOffset, msgCall)

        let call = w.allocStruct(dataWords: 3, ptrCount: 3)
        w.writeStructPtr(at: msg.ptrWord(0), target: call)
        w.putU32(at: call.dataByteOffset + 0, questionID)
        w.putU16(at: call.dataByteOffset + 4, methodUnregisterConnection)
        w.putU16(at: call.dataByteOffset + 6, 0)
        w.putU64(at: call.dataByteOffset + 8, registrationServerInterfaceID)

        let target = w.allocStruct(dataWords: 1, ptrCount: 1)
        w.writeStructPtr(at: call.ptrWord(0), target: target)
        if let importedCapID {
            w.putU16(at: target.dataByteOffset + 4, 0) // importedCap
            w.putU32(at: target.dataByteOffset + 0, importedCapID)
        } else {
            w.putU16(at: target.dataByteOffset + 4, 1) // promisedAnswer
            let promised = w.allocStruct(dataWords: 1, ptrCount: 1)
            w.writeStructPtr(at: target.ptrWord(0), target: promised)
            w.putU32(at: promised.dataByteOffset + 0, bootstrapQuestionID)
        }

        let payload = w.allocStruct(dataWords: 0, ptrCount: 2)
        w.writeStructPtr(at: call.ptrWord(1), target: payload)
        let emptyParams = w.allocStruct(dataWords: 0, ptrCount: 0)
        w.writeStructPtr(at: payload.ptrWord(0), target: emptyParams)
        return w.toFramedData()
    }

    static func encodeFinish(questionID: UInt32, releaseResultCaps: Bool) -> Data {
        var w = SegmentBuilder()
        let rootPtr = w.allocWords(1)
        let msg = w.allocStruct(dataWords: 1, ptrCount: 1)
        w.writeStructPtr(at: rootPtr, target: msg)
        w.putU16(at: msg.dataByteOffset, msgFinish)

        let finish = w.allocStruct(dataWords: 1, ptrCount: 0)
        w.writeStructPtr(at: msg.ptrWord(0), target: finish)
        w.putU32(at: finish.dataByteOffset + 0, questionID)
        // releaseResultCaps defaults to true in rpc.capnp (XOR: bit 32 = 0 -> true, 1 -> false).
        let flags: UInt8 = releaseResultCaps ? 0 : 1
        w.putU8(at: finish.dataByteOffset + 4, flags)
        return w.toFramedData()
    }

    static func tryDecodeNext(_ data: Data) throws -> (TunnelRpcMessage, Int)? {
        let bytes = [UInt8](data)
        guard bytes.count >= 8 else { return nil }
        let segCountMinusOne = readU32LE(bytes, 0)
        let segCount = Int(segCountMinusOne) + 1
        guard segCount >= 1, segCount <= 64 else {
            throw CloudflareTunnelProtocolError.invalidCapnpFrame("Invalid Cap'n Proto segment count: \(segCount)")
        }
        let headerWords = (segCount + 2) / 2
        let headerBytes = headerWords * 8
        guard bytes.count >= headerBytes else { return nil }

        var segSizes: [Int] = []
        segSizes.reserveCapacity(segCount)
        var totalWords = 0
        for i in 0..<segCount {
            let words = Int(readU32LE(bytes, 4 + i * 4))
            guard words >= 0, words <= 1_048_576 else {
                throw CloudflareTunnelProtocolError.invalidCapnpFrame("Invalid Cap'n Proto segment size: \(words)")
            }
            segSizes.append(words)
            totalWords += words
        }
        let totalBytes = headerBytes + totalWords * 8
        guard bytes.count >= totalBytes else { return nil }

        var segments: [[UInt8]] = []
        segments.reserveCapacity(segCount)
        var offset = headerBytes
        for words in segSizes {
            let len = words * 8
            segments.append(Array(bytes[offset..<(offset + len)]))
            offset += len
        }
        let reader = MessageReader(segments: segments)
        let message = try decodeMessage(reader)
        return (message, totalBytes)
    }

    private static func decodeMessage(_ reader: MessageReader) throws -> TunnelRpcMessage {
        guard let msg = reader.readStruct(segIdx: 0, ptrWord: 0) else {
            return .other(messageWhich: 0xffff)
        }
        let which = reader.u16(msg, byteOffset: 0)
        switch which {
        case msgAbort:
            let exc = reader.readStruct(msg, ptrIndex: 0)
            let reason = exc.flatMap { reader.readText($0, ptrIndex: 0) } ?? "Remote RPC abort"
            return .rpcException(answerID: nil, reason: reason)
        case msgReturn:
            guard let ret = reader.readStruct(msg, ptrIndex: 0) else {
                return .other(messageWhich: which)
            }
            let answerID = reader.u32(ret, byteOffset: 0)
            let retWhich = reader.u16(ret, byteOffset: 6)
            switch retWhich {
            case 0: // results: Payload
                guard let payload = reader.readStruct(ret, ptrIndex: 0) else {
                    return .other(messageWhich: which)
                }
                if answerID == 0 {
                    let capID = extractFirstCapID(reader, payload: payload)
                    return .bootstrapReturn(answerID: answerID, importedCapID: capID)
                }
                if answerID == 2 {
                    return .unregisterAck(answerID: answerID)
                }
                if answerID == 1,
                   let regResults = reader.readStruct(payload, ptrIndex: 0),
                   let connResp = reader.readStruct(regResults, ptrIndex: 0) {
                    let respWhich = reader.u16(connResp, byteOffset: 0)
                    if respWhich == 0 {
                        // error: ConnectionError
                        guard let connErr = reader.readStruct(connResp, ptrIndex: 0) else {
                            return .registerRejected(answerID: answerID, cause: "Unknown registration error", retryAfterNanos: 0, shouldRetry: true)
                        }
                        let retryAfter = reader.i64(connErr, byteOffset: 0)
                        let shouldRetry = (reader.u8(connErr, byteOffset: 8) & 1) != 0
                        let cause = reader.readText(connErr, ptrIndex: 0) ?? "Registration rejected"
                        return .registerRejected(answerID: answerID, cause: cause, retryAfterNanos: retryAfter, shouldRetry: shouldRetry)
                    } else if respWhich == 1 {
                        // connectionDetails: ConnectionDetails
                        guard let details = reader.readStruct(connResp, ptrIndex: 0) else {
                            return .registerSuccess(answerID: answerID, connectionUUID: "", locationName: "", remotelyManaged: false)
                        }
                        let uuidBytes = reader.readData(details, ptrIndex: 0) ?? Data()
                        let uuidStr = formatUUID(uuidBytes)
                        let location = reader.readText(details, ptrIndex: 1) ?? ""
                        let remotelyManaged = (reader.u8(details, byteOffset: 0) & 1) != 0
                        return .registerSuccess(
                            answerID: answerID,
                            connectionUUID: uuidStr,
                            locationName: location,
                            remotelyManaged: remotelyManaged
                        )
                    }
                }
                return .other(messageWhich: which)
            case 1: // exception: Exception
                let exc = reader.readStruct(ret, ptrIndex: 0)
                let reason = exc.flatMap { reader.readText($0, ptrIndex: 0) } ?? "Remote RPC exception"
                return .rpcException(answerID: answerID, reason: reason)
            default:
                return .other(messageWhich: which)
            }
        default:
            return .other(messageWhich: which)
        }
    }

    private static func extractFirstCapID(_ reader: MessageReader, payload: StructRef) -> UInt32? {
        let capTable = reader.readStructList(payload, ptrIndex: 1)
        for desc in capTable {
            let descWhich = reader.u16(desc, byteOffset: 0)
            if descWhich == 1 || descWhich == 2 {
                return reader.u32(desc, byteOffset: 4)
            }
        }
        return nil
    }

    private static func formatUUID(_ bytes: Data) -> String {
        guard bytes.count == 16 else {
            return bytes.map { String(format: "%02x", $0) }.joined()
        }
        let u: uuid_t = (
            bytes[0], bytes[1], bytes[2], bytes[3],
            bytes[4], bytes[5], bytes[6], bytes[7],
            bytes[8], bytes[9], bytes[10], bytes[11],
            bytes[12], bytes[13], bytes[14], bytes[15]
        )
        return UUID(uuid: u).uuidString.lowercased()
    }

    private static func readU32LE(_ bytes: [UInt8], _ offset: Int) -> UInt32 {
        UInt32(bytes[offset])
            | (UInt32(bytes[offset + 1]) << 8)
            | (UInt32(bytes[offset + 2]) << 16)
            | (UInt32(bytes[offset + 3]) << 24)
    }

    private struct StructAlloc {
        let startWord: Int
        let dataWords: Int
        let ptrCount: Int
        var dataByteOffset: Int { startWord * 8 }
        func ptrWord(_ index: Int) -> Int { startWord + dataWords + index }
    }

    private struct SegmentBuilder {
        private var bytes: [UInt8] = []
        private var wordCount: Int { bytes.count / 8 }

        mutating func allocWords(_ count: Int) -> Int {
            let start = wordCount
            if count > 0 {
                bytes.append(contentsOf: repeatElement(0, count: count * 8))
            }
            return start
        }

        mutating func allocStruct(dataWords: Int, ptrCount: Int) -> StructAlloc {
            let start = allocWords(dataWords + ptrCount)
            return StructAlloc(startWord: start, dataWords: dataWords, ptrCount: ptrCount)
        }

        mutating func writeStructPtr(at ptrWord: Int, target: StructAlloc) {
            let relOffset = target.startWord - (ptrWord + 1)
            let lo = (UInt32(bitPattern: Int32(relOffset)) << 2)
            let hi = UInt32(target.dataWords & 0xffff) | (UInt32(target.ptrCount & 0xffff) << 16)
            putU32(at: ptrWord * 8, lo)
            putU32(at: ptrWord * 8 + 4, hi)
        }

        mutating func writeData(at ptrWord: Int, _ data: Data) {
            let byteLen = data.count
            let words = (byteLen + 7) / 8
            let startWord = allocWords(words)
            let dst = startWord * 8
            for (i, b) in data.enumerated() {
                bytes[dst + i] = b
            }
            writeListPtr(at: ptrWord, targetWord: startWord, elemSizeCode: 2, count: byteLen)
        }

        mutating func writeText(at ptrWord: Int, _ text: String) {
            var raw = Data(text.utf8)
            raw.append(0)
            writeData(at: ptrWord, raw)
        }

        mutating func writeTextList(at ptrWord: Int, _ items: [String]) {
            let startWord = allocWords(items.count)
            writeListPtr(at: ptrWord, targetWord: startWord, elemSizeCode: 6, count: items.count)
            for (i, item) in items.enumerated() {
                writeText(at: startWord + i, item)
            }
        }

        private mutating func writeListPtr(at ptrWord: Int, targetWord: Int, elemSizeCode: UInt32, count: Int) {
            let relOffset = targetWord - (ptrWord + 1)
            let lo = (UInt32(bitPattern: Int32(relOffset)) << 2) | 1
            let hi = (elemSizeCode & 7) | (UInt32(count) << 3)
            putU32(at: ptrWord * 8, lo)
            putU32(at: ptrWord * 8 + 4, hi)
        }

        mutating func putU8(at byteOffset: Int, _ v: UInt8) {
            bytes[byteOffset] = v
        }

        mutating func putU16(at byteOffset: Int, _ v: UInt16) {
            bytes[byteOffset] = UInt8(v & 0xff)
            bytes[byteOffset + 1] = UInt8((v >> 8) & 0xff)
        }

        mutating func putU32(at byteOffset: Int, _ v: UInt32) {
            bytes[byteOffset] = UInt8(v & 0xff)
            bytes[byteOffset + 1] = UInt8((v >> 8) & 0xff)
            bytes[byteOffset + 2] = UInt8((v >> 16) & 0xff)
            bytes[byteOffset + 3] = UInt8((v >> 24) & 0xff)
        }

        mutating func putU64(at byteOffset: Int, _ v: UInt64) {
            putU32(at: byteOffset, UInt32(v & 0xffff_ffff))
            putU32(at: byteOffset + 4, UInt32((v >> 32) & 0xffff_ffff))
        }

        func toFramedData() -> Data {
            var out = Data(capacity: 8 + bytes.count)
            let wCount = UInt32(wordCount)
            out.append(contentsOf: [0, 0, 0, 0]) // segmentCount - 1 = 0
            out.append(contentsOf: [
                UInt8(wCount & 0xff),
                UInt8((wCount >> 8) & 0xff),
                UInt8((wCount >> 16) & 0xff),
                UInt8((wCount >> 24) & 0xff)
            ])
            out.append(contentsOf: bytes)
            return out
        }
    }

    private struct StructRef {
        let segIdx: Int
        let dataWord: Int
        let dataWords: Int
        let ptrWords: Int
        var ptrSectionWord: Int { dataWord + dataWords }
    }

    private struct MessageReader {
        let segments: [[UInt8]]

        private func readWord(segIdx: Int, wordIdx: Int) -> UInt64 {
            guard segIdx >= 0, segIdx < segments.count else { return 0 }
            let seg = segments[segIdx]
            let off = wordIdx * 8
            guard off >= 0, off + 8 <= seg.count else { return 0 }
            var val: UInt64 = 0
            for i in 0..<8 {
                val |= UInt64(seg[off + i]) << (i * 8)
            }
            return val
        }

        private func resolveFar(segIdx: Int, ptrWord: Int) -> (segIdx: Int, ptrWord: Int, rawPtr: UInt64, overrideTargetWord: Int?)? {
            let raw = readWord(segIdx: segIdx, wordIdx: ptrWord)
            if raw == 0 { return nil }
            let kind = raw & 3
            if kind != 2 {
                return (segIdx, ptrWord, raw, nil)
            }
            let doubleFar = ((raw >> 2) & 1) != 0
            let landingPadWord = Int((raw >> 3) & 0x1fff_ffff)
            let targetSeg = Int((raw >> 32) & 0xffff_ffff)
            guard targetSeg >= 0, targetSeg < segments.count else { return nil }
            if !doubleFar {
                let padWord = readWord(segIdx: targetSeg, wordIdx: landingPadWord)
                return (targetSeg, landingPadWord, padWord, nil)
            } else {
                let farRef = readWord(segIdx: targetSeg, wordIdx: landingPadWord)
                let contentWord = Int((farRef >> 3) & 0x1fff_ffff)
                let contentSeg = Int((farRef >> 32) & 0xffff_ffff)
                let tagWord = readWord(segIdx: targetSeg, wordIdx: landingPadWord + 1)
                return (contentSeg, landingPadWord, tagWord, contentWord)
            }
        }

        func readStruct(segIdx: Int, ptrWord: Int) -> StructRef? {
            guard let resolved = resolveFar(segIdx: segIdx, ptrWord: ptrWord) else { return nil }
            let raw = resolved.rawPtr
            guard (raw & 3) == 0 else { return nil }
            let signedOffset = Int(Int32(bitPattern: UInt32(raw & 0xffff_ffff)) >> 2)
            let dataWords = Int((raw >> 32) & 0xffff)
            let ptrWords = Int((raw >> 48) & 0xffff)
            let targetWord = resolved.overrideTargetWord ?? (resolved.ptrWord + 1 + signedOffset)
            guard targetWord >= 0, resolved.segIdx >= 0, resolved.segIdx < segments.count else { return nil }
            return StructRef(segIdx: resolved.segIdx, dataWord: targetWord, dataWords: dataWords, ptrWords: ptrWords)
        }

        func readStruct(_ parent: StructRef, ptrIndex: Int) -> StructRef? {
            guard ptrIndex < parent.ptrWords else { return nil }
            return readStruct(segIdx: parent.segIdx, ptrWord: parent.ptrSectionWord + ptrIndex)
        }

        func readData(_ parent: StructRef, ptrIndex: Int) -> Data? {
            guard ptrIndex < parent.ptrWords else { return nil }
            guard let resolved = resolveFar(segIdx: parent.segIdx, ptrWord: parent.ptrSectionWord + ptrIndex) else { return nil }
            let raw = resolved.rawPtr
            guard (raw & 3) == 1 else { return nil }
            let signedOffset = Int(Int32(bitPattern: UInt32(raw & 0xffff_ffff)) >> 2)
            let elemSize = Int((raw >> 32) & 7)
            guard elemSize == 2 else { return nil }
            let count = Int((raw >> 35) & 0x1fff_ffff)
            let targetWord = resolved.overrideTargetWord ?? (resolved.ptrWord + 1 + signedOffset)
            guard resolved.segIdx >= 0, resolved.segIdx < segments.count else { return nil }
            let seg = segments[resolved.segIdx]
            let byteOff = targetWord * 8
            guard byteOff >= 0, byteOff + count <= seg.count else { return nil }
            return Data(seg[byteOff..<(byteOff + count)])
        }

        func readText(_ parent: StructRef, ptrIndex: Int) -> String? {
            guard let data = readData(parent, ptrIndex: ptrIndex) else { return nil }
            if let last = data.last, last == 0 {
                return String(data: data.dropLast(), encoding: .utf8)
            }
            return String(data: data, encoding: .utf8)
        }

        func readStructList(_ parent: StructRef, ptrIndex: Int) -> [StructRef] {
            guard ptrIndex < parent.ptrWords else { return [] }
            guard let resolved = resolveFar(segIdx: parent.segIdx, ptrWord: parent.ptrSectionWord + ptrIndex) else { return [] }
            let raw = resolved.rawPtr
            guard (raw & 3) == 1 else { return [] }
            let signedOffset = Int(Int32(bitPattern: UInt32(raw & 0xffff_ffff)) >> 2)
            let elemSize = Int((raw >> 32) & 7)
            let targetWord = resolved.overrideTargetWord ?? (resolved.ptrWord + 1 + signedOffset)
            guard elemSize == 7 else { return [] }
            let tag = readWord(segIdx: resolved.segIdx, wordIdx: targetWord)
            guard (tag & 3) == 0 else { return [] }
            let elemCount = Int(Int32(bitPattern: UInt32(tag & 0xffff_ffff)) >> 2)
            let dw = Int((tag >> 32) & 0xffff)
            let pw = Int((tag >> 48) & 0xffff)
            let stride = dw + pw
            guard elemCount >= 0, elemCount <= 4096, stride >= 0 else { return [] }
            var list: [StructRef] = []
            list.reserveCapacity(elemCount)
            for i in 0..<elemCount {
                list.append(StructRef(segIdx: resolved.segIdx, dataWord: targetWord + 1 + i * stride, dataWords: dw, ptrWords: pw))
            }
            return list
        }

        func u8(_ ref: StructRef, byteOffset: Int) -> UInt8 {
            guard byteOffset < ref.dataWords * 8, ref.segIdx >= 0, ref.segIdx < segments.count else { return 0 }
            let seg = segments[ref.segIdx]
            let idx = ref.dataWord * 8 + byteOffset
            guard idx >= 0, idx < seg.count else { return 0 }
            return seg[idx]
        }

        func u16(_ ref: StructRef, byteOffset: Int) -> UInt16 {
            UInt16(u8(ref, byteOffset: byteOffset)) | (UInt16(u8(ref, byteOffset: byteOffset + 1)) << 8)
        }

        func u32(_ ref: StructRef, byteOffset: Int) -> UInt32 {
            UInt32(u8(ref, byteOffset: byteOffset))
                | (UInt32(u8(ref, byteOffset: byteOffset + 1)) << 8)
                | (UInt32(u8(ref, byteOffset: byteOffset + 2)) << 16)
                | (UInt32(u8(ref, byteOffset: byteOffset + 3)) << 24)
        }

        func i64(_ ref: StructRef, byteOffset: Int) -> Int64 {
            let lo = UInt64(u32(ref, byteOffset: byteOffset))
            let hi = UInt64(u32(ref, byteOffset: byteOffset + 4))
            return Int64(bitPattern: lo | (hi << 32))
        }
    }
}
