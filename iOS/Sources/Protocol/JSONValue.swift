import Foundation

enum JSONValue: Codable, Equatable, Sendable {
    case null
    case bool(Bool)
    case int(Int64)
    case double(Double)
    case string(String)
    case array([JSONValue])
    case object([String: JSONValue])

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() {
            self = .null
        } else if let b = try? container.decode(Bool.self) {
            self = .bool(b)
        } else if let i = try? container.decode(Int64.self) {
            self = .int(i)
        } else if let d = try? container.decode(Double.self) {
            self = .double(d)
        } else if let s = try? container.decode(String.self) {
            self = .string(s)
        } else if let arr = try? container.decode([JSONValue].self) {
            self = .array(arr)
        } else if let obj = try? container.decode([String: JSONValue].self) {
            self = .object(obj)
        } else {
            throw DecodingError.dataCorruptedError(in: container, debugDescription: "Unsupported JSON value")
        }
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .null:
            try container.encodeNil()
        case .bool(let b):
            try container.encode(b)
        case .int(let i):
            try container.encode(i)
        case .double(let d):
            try container.encode(d)
        case .string(let s):
            try container.encode(s)
        case .array(let arr):
            try container.encode(arr)
        case .object(let obj):
            try container.encode(obj)
        }
    }

    static func parse(_ data: Data) throws -> JSONValue {
        do {
            return try JSONDecoder().decode(JSONValue.self, from: data)
        } catch {
            guard let sanitized = sanitizingLoneSurrogates(in: data) else {
                throw error
            }
            return try JSONDecoder().decode(JSONValue.self, from: sanitized)
        }
    }

    static func parse(_ string: String) throws -> JSONValue {
        guard let data = string.data(using: .utf8) else {
            throw NSError(domain: "JSONValue", code: -1, userInfo: [NSLocalizedDescriptionKey: "Invalid UTF-8"])
        }
        return try parse(data)
    }

    /// Replaces unpaired UTF-16 surrogate escapes (`\uD800`–`\uDFFF`) and raw CESU-8/WTF-8
    /// surrogate byte sequences inside JSON string literals with U+FFFD (`\ufffd` / EF BF BD),
    /// while preserving valid surrogate pairs (e.g. `\ud83d\ude08`) and escaped backslashes (`\\ude08`).
    /// Returns `nil` when no lone surrogates are present so callers avoid redundant decoding.
    static func sanitizingLoneSurrogates(in data: Data) -> Data? {
        data.withUnsafeBytes { raw -> Data? in
            let bytes = raw.bindMemory(to: UInt8.self)
            let count = bytes.count
            var modified: [UInt8]? = nil
            var inString = false
            var i = 0

            while i < count {
                let b = bytes[i]
                if !inString {
                    if b == 0x22 { // '"'
                        inString = true
                    }
                    i += 1
                    continue
                }

                if b == 0x22 { // '"'
                    inString = false
                    i += 1
                    continue
                }

                if b == 0x5C { // '\'
                    guard i + 1 < count else {
                        i += 1
                        continue
                    }
                    if bytes[i + 1] != 0x75 { // not '\u' (covers '\\', '\"', '\n', etc.)
                        i += 2
                        continue
                    }
                    if let codeUnit = parseUnicodeEscape(in: bytes, at: i) {
                        if isHighSurrogate(codeUnit) {
                            if let low = parseUnicodeEscape(in: bytes, at: i + 6), isLowSurrogate(low) {
                                i += 12
                                continue
                            }
                            if modified == nil { modified = Array(bytes) }
                            writeEscapedReplacement(into: &modified!, at: i)
                            i += 6
                            continue
                        }
                        if isLowSurrogate(codeUnit) {
                            if modified == nil { modified = Array(bytes) }
                            writeEscapedReplacement(into: &modified!, at: i)
                            i += 6
                            continue
                        }
                        i += 6
                        continue
                    }
                    i += 2
                    continue
                }

                // Raw CESU-8 / WTF-8 encoded UTF-16 surrogate (ED A0..BF 80..BF).
                if b == 0xED, i + 2 < count,
                   bytes[i + 1] >= 0xA0, bytes[i + 1] <= 0xBF,
                   bytes[i + 2] >= 0x80, bytes[i + 2] <= 0xBF {
                    if modified == nil { modified = Array(bytes) }
                    modified![i] = 0xEF
                    modified![i + 1] = 0xBF
                    modified![i + 2] = 0xBD
                    i += 3
                    continue
                }

                i += 1
            }

            return modified.map { Data($0) }
        }
    }

    private static func isHighSurrogate(_ unit: UInt16) -> Bool {
        unit >= 0xD800 && unit <= 0xDBFF
    }

    private static func isLowSurrogate(_ unit: UInt16) -> Bool {
        unit >= 0xDC00 && unit <= 0xDFFF
    }

    private static func parseUnicodeEscape(in bytes: UnsafeBufferPointer<UInt8>, at index: Int) -> UInt16? {
        guard index + 6 <= bytes.count, bytes[index] == 0x5C, bytes[index + 1] == 0x75 else {
            return nil
        }
        var value: UInt16 = 0
        for offset in 2..<6 {
            let b = bytes[index + offset]
            let digit: UInt16
            if b >= 0x30 && b <= 0x39 {
                digit = UInt16(b - 0x30)
            } else if b >= 0x41 && b <= 0x46 {
                digit = UInt16(b - 0x41 + 10)
            } else if b >= 0x61 && b <= 0x66 {
                digit = UInt16(b - 0x61 + 10)
            } else {
                return nil
            }
            value = (value << 4) | digit
        }
        return value
    }

    private static func writeEscapedReplacement(into buffer: inout [UInt8], at index: Int) {
        buffer[index] = 0x5C     // '\'
        buffer[index + 1] = 0x75 // 'u'
        buffer[index + 2] = 0x66 // 'f'
        buffer[index + 3] = 0x66 // 'f'
        buffer[index + 4] = 0x66 // 'f'
        buffer[index + 5] = 0x64 // 'd'
    }

    func encodedData(pretty: Bool = false) throws -> Data {
        let encoder = JSONEncoder()
        if pretty {
            encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        } else {
            encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        }
        return try encoder.encode(self)
    }

    func encodedString(pretty: Bool = false) -> String {
        (try? String(data: encodedData(pretty: pretty), encoding: .utf8)) ?? "null"
    }

    var isNull: Bool {
        if case .null = self { return true }
        return false
    }

    var boolValue: Bool? {
        if case .bool(let b) = self { return b }
        return nil
    }

    var intValue: Int? {
        switch self {
        case .int(let i):
            return Int(exactly: i)
        case .double(let d):
            if d.rounded() == d, let i = Int(exactly: d) { return i }
            return nil
        default:
            return nil
        }
    }

    var protoIntValue: Int? {
        switch self {
        case .int, .double:
            return intValue
        case .string(let raw):
            let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !text.isEmpty,
                  text.range(of: #"^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$"#, options: .regularExpression) != nil else {
                return nil
            }
            if let exact = Int(text) { return exact }
            guard let d = Double(text), d.isFinite, d.rounded() == d, let exact = Int(exactly: d) else {
                return nil
            }
            return exact
        default:
            return nil
        }
    }

    var int64Value: Int64? {
        switch self {
        case .int(let i): return i
        case .double(let d):
            if d.rounded() == d, d >= Double(Int64.min), d < Double(Int64.max) { return Int64(d) }
            return nil
        default: return nil
        }
    }

    var doubleValue: Double? {
        switch self {
        case .double(let d): return d
        case .int(let i): return Double(i)
        default: return nil
        }
    }

    var stringValue: String? {
        if case .string(let s) = self { return s }
        return nil
    }

    var arrayValue: [JSONValue]? {
        if case .array(let a) = self { return a }
        return nil
    }

    var objectValue: [String: JSONValue]? {
        if case .object(let o) = self { return o }
        return nil
    }

    subscript(key: String) -> JSONValue? {
        get {
            if case .object(let o) = self { return o[key] }
            return nil
        }
        set {
            if case .object(var o) = self {
                o[key] = newValue
                self = .object(o)
            }
        }
    }

    subscript(index: Int) -> JSONValue? {
        get {
            if case .array(let a) = self, index >= 0, index < a.count { return a[index] }
            return nil
        }
    }

    var stringifiedScalar: String {
        switch self {
        case .null: return "null"
        case .bool(let b): return b ? "true" : "false"
        case .int(let i): return String(i)
        case .double(let d): return String(d)
        case .string(let s): return s
        case .array, .object: return encodedString()
        }
    }
}
