import Darwin
import Foundation

struct ParsedHTTPRequest: Sendable {
    let method: String
    let path: String
    let query: [String: String]
    let headers: [String: String]
    let body: Data
}

struct HTTPRequestHead: Sendable {
    enum Framing: Sendable {
        case fixed(Int)
        case chunked
    }

    let method: String
    let path: String
    let query: [String: String]
    let headers: [String: String]
    let version: String
    let framing: Framing
    let expectsContinue: Bool

    func request(body: Data) -> ParsedHTTPRequest {
        ParsedHTTPRequest(method: method, path: path, query: query, headers: headers, body: body)
    }
}

struct HTTPRequestError: LocalizedError {
    let status: Int
    let message: String
    var errorDescription: String? { message }
}

struct HTTPWireParser: Sendable {
    static let maxHeaderBytes = 64 * 1024
    static let maxBodyBytes = 32 * 1024 * 1024
    private static let crlf = Data([13, 10])
    private static let headerEnd = Data([13, 10, 13, 10])
    private static let uniqueHeaders: Set<String> = ["host", "content-length", "transfer-encoding", "origin", "expect"]

    private let receive: @Sendable () async throws -> Data?
    private var buffer = Data()
    private var cursor = 0

    init(receive: @escaping @Sendable () async throws -> Data?) {
        self.receive = receive
    }

    mutating func readHead() async throws -> HTTPRequestHead? {
        guard let header = try await readLine(
            delimiter: Self.headerEnd, limit: Self.maxHeaderBytes, overflowStatus: 431,
            allowEmptyEOF: true
        ) else { return nil }
        guard let text = String(data: header, encoding: .utf8) else {
            throw HTTPRequestError(status: 400, message: "Invalid HTTP header encoding")
        }
        let lines = text.components(separatedBy: "\r\n")
        let parts = lines[0].split(separator: " ", omittingEmptySubsequences: false)
        guard parts.count == 3, Self.isToken(parts[0]),
              parts[2] == "HTTP/1.1" || parts[2] == "HTTP/1.0",
              parts[1].utf8.allSatisfy({ (33...126).contains($0) }) else {
            throw HTTPRequestError(status: 400, message: "Malformed HTTP request line")
        }
        let path: String
        var query: [String: String] = [:]
        if parts[0] == "OPTIONS" && parts[1] == "*" {
            path = "*"
        } else if parts[1].hasPrefix("/"),
                  let target = URLComponents(string: "http://placeholder\(parts[1])"),
                  target.scheme == "http", target.host == "placeholder",
                  target.port == nil, target.user == nil, target.password == nil,
                  target.fragment == nil, target.path.hasPrefix("/") {
            path = target.path
            for item in target.queryItems ?? [] { query[item.name] = item.value ?? "" }
        } else {
            throw HTTPRequestError(status: 400, message: "Malformed HTTP request line")
        }

        var fields: [String: [String]] = [:]
        for line in lines.dropFirst() {
            let (name, value) = try Self.parseHeader(line)
            guard fields[name] == nil || !Self.uniqueHeaders.contains(name) else {
                throw HTTPRequestError(status: 400, message: "Duplicate HTTP framing or routing header")
            }
            fields[name, default: []].append(value)
        }
        let headers = fields.mapValues { $0.joined(separator: ", ") }

        let framing: HTTPRequestHead.Framing
        if let transfer = headers["transfer-encoding"] {
            guard transfer.lowercased() == "chunked", headers["content-length"] == nil, parts[2] == "HTTP/1.1" else {
                throw HTTPRequestError(status: 400, message: "Invalid Transfer-Encoding")
            }
            framing = .chunked
        } else if let length = headers["content-length"] {
            guard !length.isEmpty, length.utf8.allSatisfy({ (48...57).contains($0) }) else {
                throw HTTPRequestError(status: 400, message: "Invalid Content-Length")
            }
            // Leading zeroes are valid and do not contribute to the length.
            let digits = length.drop(while: { $0 == "0" })
            guard let count = digits.isEmpty ? 0 : Int(digits), count <= Self.maxBodyBytes else {
                throw HTTPRequestError(status: 413, message: "Request body exceeds 32 MiB")
            }
            framing = .fixed(count)
        } else {
            framing = .fixed(0)
        }

        if let expect = headers["expect"], expect.lowercased() != "100-continue" || parts[2] != "HTTP/1.1" {
            throw HTTPRequestError(status: 417, message: "Unsupported Expect header")
        }

        return HTTPRequestHead(
            method: String(parts[0]).uppercased(), path: path, query: query,
            headers: headers, version: String(parts[2]), framing: framing,
            expectsContinue: headers["expect"] != nil
        )
    }

    func needsContinue(_ head: HTTPRequestHead) -> Bool {
        guard head.expectsContinue else { return false }
        switch head.framing {
        case .fixed(let count): return buffer.count - cursor < count
        case .chunked: return true
        }
    }

    mutating func readBody(_ head: HTTPRequestHead) async throws -> Data {
        if case .fixed(let count) = head.framing {
            return try await readBytes(count)
        }

        var body = Data()
        while let line = try await readLine(delimiter: Self.crlf, limit: Self.maxHeaderBytes) {
            let hex = line.prefix(while: Self.isHexDigit)
            let suffix = line.dropFirst(hex.count)
            let extensions = suffix.drop(while: { $0 == 9 || $0 == 32 })
            guard !hex.isEmpty, suffix.isEmpty || extensions.first == 59,
                  extensions.allSatisfy({ $0 == 9 || (32...126).contains($0) }) else {
                throw HTTPRequestError(status: 400, message: "Invalid chunk size")
            }
            let significant = hex.drop(while: { $0 == 48 })
            guard let size = significant.isEmpty ? 0 : Int(String(decoding: significant, as: UTF8.self), radix: 16),
                  size <= Self.maxBodyBytes - body.count else {
                throw HTTPRequestError(status: 413, message: "Chunked body exceeds 32 MiB")
            }
            if size == 0 {
                try await readTrailers()
                return body
            }
            let chunk = try await readBytes(size + 2)
            guard chunk.suffix(2).elementsEqual(Self.crlf) else {
                throw HTTPRequestError(status: 400, message: "Missing chunk terminator")
            }
            body.append(contentsOf: chunk.prefix(size))
        }
        throw Self.unexpectedEOF
    }

    private mutating func readTrailers() async throws {
        var remaining = Self.maxHeaderBytes
        while let line = try await readLine(delimiter: Self.crlf, limit: remaining, overflowStatus: 431) {
            if line.isEmpty { return }
            remaining -= line.count + Self.crlf.count
            guard let text = String(data: line, encoding: .utf8) else {
                throw HTTPRequestError(status: 400, message: "Invalid trailer encoding")
            }
            _ = try Self.parseHeader(text)
        }
        throw Self.unexpectedEOF
    }

    private mutating func readBytes(_ count: Int) async throws -> Data {
        while buffer.count - cursor < count {
            guard try await appendPacket() else { throw Self.unexpectedEOF }
        }
        let start = cursor
        cursor += count
        return Data(buffer[start..<cursor])
    }

    private mutating func readLine(
        delimiter: Data, limit: Int, overflowStatus: Int = 400, allowEmptyEOF: Bool = false
    ) async throws -> Data? {
        var scanFrom = cursor
        while true {
            let range = buffer.range(of: delimiter, in: scanFrom..<buffer.count)
            let end = range?.upperBound ?? buffer.count
            guard end - cursor <= limit else {
                throw HTTPRequestError(status: overflowStatus, message: "HTTP header or chunk metadata too large")
            }
            if let range {
                let start = cursor
                cursor = range.upperBound
                return Data(buffer[start..<range.lowerBound])
            }
            let nextScan = max(0, buffer.count - cursor - delimiter.count + 1)
            guard try await appendPacket() else {
                if allowEmptyEOF && buffer.count == cursor { return nil }
                throw Self.unexpectedEOF
            }
            scanFrom = cursor + nextScan
        }
    }

    private mutating func appendPacket() async throws -> Bool {
        while let packet = try await receive() {
            guard !packet.isEmpty else { continue }
            if cursor > 0 {
                buffer = Data(buffer.dropFirst(cursor))
                cursor = 0
            }
            buffer.append(packet)
            return true
        }
        return false
    }

    private static let unexpectedEOF = HTTPRequestError(status: 400, message: "Incomplete HTTP request")

    private static func parseHeader(_ line: String) throws -> (String, String) {
        guard let colon = line.firstIndex(of: ":"),
              isToken(line[..<colon]),
              line[line.index(after: colon)...].utf8.allSatisfy({ $0 == 9 || $0 >= 32 && $0 != 127 }) else {
            throw HTTPRequestError(status: 400, message: "Malformed HTTP header")
        }
        return (
            line[..<colon].lowercased(),
            line[line.index(after: colon)...].trimmingCharacters(in: CharacterSet(charactersIn: " \t"))
        )
    }

    private static func isToken(_ text: Substring) -> Bool {
        !text.isEmpty && text.utf8.allSatisfy {
            (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0)
                || "!#$%&'*+-.^_`|~".utf8.contains($0)
        }
    }

    private static func isHexDigit(_ byte: UInt8) -> Bool {
        (48...57).contains(byte) || (65...70).contains(byte) || (97...102).contains(byte)
    }
}

enum GatewayRoutePath {
    static func canonical(_ rawPath: String, compatible: Bool) -> String {
        guard compatible, rawPath.hasPrefix("/") else { return rawPath }
        let collapsed = collapseSlashes(rawPath)
        if collapsed.hasSuffix("/models") {
            return isGeminiModelListPath(collapsed) ? "/v1beta/models" : "/v1/models"
        }
        if collapsed.hasSuffix("/chat/completions") { return "/v1/chat/completions" }
        if let rewritten = rewriteGeminiAction(collapsed) { return rewritten }
        return collapsed
    }

    private static func isGeminiModelListPath(_ collapsed: String) -> Bool {
        let segments = collapsed.split(separator: "/")
        guard segments.count >= 2 else { return false }
        for segment in segments.dropLast().reversed() {
            if segment == "v1beta" { return true }
            if segment == "v1" { return false }
        }
        return false
    }

    static func parseGeminiAction(_ path: String) -> (model: String, isStream: Bool)? {
        let prefixes = ["/v1beta/models/", "/v1/models/"]
        for prefix in prefixes where path.hasPrefix(prefix) {
            let rest = path.dropFirst(prefix.count)
            if rest.hasSuffix(":streamGenerateContent") {
                let model = rest.dropLast(":streamGenerateContent".count)
                guard isValidModelSegment(model) else { return nil }
                let decoded = String(model).removingPercentEncoding ?? String(model)
                return (decoded, true)
            }
            if rest.hasSuffix(":generateContent") {
                let model = rest.dropLast(":generateContent".count)
                guard isValidModelSegment(model) else { return nil }
                let decoded = String(model).removingPercentEncoding ?? String(model)
                return (decoded, false)
            }
        }
        return nil
    }

    private static func isValidModelSegment(_ segment: Substring) -> Bool {
        !segment.isEmpty && !segment.contains("/") && !segment.contains(":")
    }

    private static func collapseSlashes(_ path: String) -> String {
        var out = ""
        out.reserveCapacity(path.count)
        var previousSlash = false
        for ch in path {
            if ch == "/" {
                if !previousSlash { out.append("/") }
                previousSlash = true
            } else {
                out.append(ch)
                previousSlash = false
            }
        }
        if out.count > 1 && out.hasSuffix("/") {
            out.removeLast()
        }
        return out
    }

    private static func rewriteGeminiAction(_ collapsed: String) -> String? {
        let action: String
        if collapsed.hasSuffix(":streamGenerateContent") {
            action = "streamGenerateContent"
        } else if collapsed.hasSuffix(":generateContent") {
            action = "generateContent"
        } else {
            return nil
        }
        guard let lastSlash = collapsed.lastIndex(of: "/") else { return nil }
        let tail = collapsed[collapsed.index(after: lastSlash)...]
        let model = tail.dropLast(action.count + 1)
        guard isValidModelSegment(model) else { return nil }
        let prefix = collapsed[..<lastSlash]
        if prefix.hasSuffix("/v1beta/models") {
            return "/v1beta/models/\(model):\(action)"
        }
        if prefix.hasSuffix("/v1/models") {
            return "/v1/models/\(model):\(action)"
        }
        if prefix.hasSuffix("/models") {
            return "/v1beta/models/\(model):\(action)"
        }
        return nil
    }
}

enum LocalBrowserAccess {
    @TaskLocal static var allowedOrigin: String?

    static func origin(
        for head: HTTPRequestHead, port: UInt16, hasAPIKey: Bool, allowLANAccess: Bool = false
    ) throws -> String? {
        let host = head.headers["host"]?.lowercased()
        if let host {
            guard isAllowedHost(host, port: port, allowLANAccess: allowLANAccess) else {
                throw HTTPRequestError(
                    status: 403,
                    message: allowLANAccess ? "Host is not allowed" : "Only loopback hosts are allowed"
                )
            }
        } else if head.version == "HTTP/1.1" {
            throw HTTPRequestError(status: 400, message: "Missing Host header")
        }

        let origin = head.headers["origin"]
        let site = head.headers["sec-fetch-site"]?.lowercased()
        let sameOrigin = origin.map { origin in
            guard let host else { return false }
            let normalizedHost = port == 80 && host.hasSuffix(":80") ? String(host.dropLast(3)) : host
            return origin.lowercased() == "http://\(normalizedHost)"
        } ?? (site != "cross-site" && site != "same-site")
        guard !sameOrigin else { return nil }

        guard hasAPIKey, let origin, origin == "null" || isWebOrigin(origin) else {
            throw HTTPRequestError(status: 403, message: "Cross-origin request denied")
        }
        return origin
    }

    static func allowsPrivateNetwork(for headers: [String: String], origin: String?) -> Bool {
        guard origin != nil else { return false }
        return headers["access-control-request-private-network"]?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased() == "true"
    }

    static func isAllowedHost(_ host: String, port: UInt16, allowLANAccess: Bool) -> Bool {
        let hostname: String
        let portSuffix = ":\(port)"
        if host.hasSuffix(portSuffix) {
            hostname = String(host.dropLast(portSuffix.count))
        } else if port == 80 {
            hostname = host
        } else {
            return false
        }
        if hostname == "localhost" || hostname == "127.0.0.1" || hostname == "[::1]" {
            return true
        }
        return allowLANAccess && isPrivateLANIPv4(hostname)
    }

    static func isPrivateLANIPv4(_ host: String) -> Bool {
        let parts = host.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 4 else { return false }
        var octets: [Int] = []
        octets.reserveCapacity(4)
        for part in parts {
            guard !part.isEmpty, part.count <= 3,
                  part.utf8.allSatisfy({ (48...57).contains($0) }),
                  part.count == 1 || part.first != "0",
                  let value = Int(part), (0...255).contains(value) else {
                return false
            }
            octets.append(value)
        }
        let (a, b) = (octets[0], octets[1])
        return a == 10
            || (a == 172 && (16...31).contains(b))
            || (a == 192 && b == 168)
            || (a == 169 && b == 254)
            || (a == 100 && (64...127).contains(b))
    }

    static func preferredLANIPv4() -> String? {
        var ifaddr: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&ifaddr) == 0, let first = ifaddr else { return nil }
        defer { freeifaddrs(ifaddr) }

        var candidates: [(priority: Int, name: String, ip: String)] = []
        var pointer: UnsafeMutablePointer<ifaddrs>? = first
        while let current = pointer {
            defer { pointer = current.pointee.ifa_next }
            let flags = Int32(current.pointee.ifa_flags)
            let required = IFF_UP | IFF_RUNNING
            guard (flags & required) == required, (flags & IFF_LOOPBACK) == 0,
                  let addr = current.pointee.ifa_addr,
                  addr.pointee.sa_family == UInt8(AF_INET) else { continue }
            let name = String(cString: current.pointee.ifa_name)
            if name.hasPrefix("pdp_ip") || name.hasPrefix("lo") { continue }

            var hostBuffer = [CChar](repeating: 0, count: Int(NI_MAXHOST))
            let result = getnameinfo(
                addr,
                socklen_t(addr.pointee.sa_len),
                &hostBuffer,
                socklen_t(hostBuffer.count),
                nil,
                0,
                NI_NUMERICHOST
            )
            guard result == 0 else { continue }
            let nulIndex = hostBuffer.firstIndex(of: 0) ?? hostBuffer.endIndex
            let ip = String(decoding: hostBuffer[..<nulIndex].map { UInt8(bitPattern: $0) }, as: UTF8.self)
            guard isPrivateLANIPv4(ip) else { continue }
            let priority: Int
            if name == "en0" {
                priority = 0
            } else if name.hasPrefix("en") {
                priority = 1
            } else if name.hasPrefix("bridge") {
                priority = 2
            } else {
                priority = 3
            }
            candidates.append((priority, name, ip))
        }
        return candidates.min(by: { lhs, rhs in
            if lhs.priority != rhs.priority { return lhs.priority < rhs.priority }
            if lhs.name != rhs.name { return lhs.name < rhs.name }
            return lhs.ip < rhs.ip
        })?.ip
    }

    private static func isWebOrigin(_ origin: String) -> Bool {
        guard origin.utf8.allSatisfy({ (33...126).contains($0) }), !origin.contains(","),
              let url = URLComponents(string: origin),
              url.scheme == "http" || url.scheme == "https",
              let host = url.host, !host.isEmpty, url.user == nil, url.password == nil,
              url.path.isEmpty, url.query == nil, url.fragment == nil else { return false }
        return true
    }
}
