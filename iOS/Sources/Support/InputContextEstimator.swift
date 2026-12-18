import Foundation

/// Per-share-key input context estimate.
///
/// Mirrors the desktop (`contextLimit.js`) and Android (`InputContextEstimator.kt`) implementations:
///  - CJK / full-width / emoji code points count as 1 token each
///  - every other 4 characters count as 1 token (rounded up)
///  - each inline/file media part counts as 258 tokens
enum InputContextEstimator {
    static let maxInputTokens = 10_000_000
    private static let mediaPartTokens = 258

    static func estimateTextTokens(_ text: String?) -> Int {
        guard let text, !text.isEmpty else { return 0 }
        var tokens = 0
        var other = 0
        for scalar in text.unicodeScalars {
            if isCjkCodePoint(scalar.value) {
                tokens += 1
            } else {
                other += 1
            }
        }
        tokens += (other + 3) / 4
        return tokens
    }

    private static func isCjkCodePoint(_ cp: UInt32) -> Bool {
        (cp >= 0x2E80 && cp <= 0x9FFF)
            || (cp >= 0xAC00 && cp <= 0xD7AF)
            || (cp >= 0xF900 && cp <= 0xFAFF)
            || (cp >= 0xFE30 && cp <= 0xFE4F)
            || (cp >= 0xFF00 && cp <= 0xFFEF)
            || cp > 0xFFFF
    }

    private static func present(_ value: JSONValue?) -> JSONValue? {
        guard let value else { return nil }
        if case .null = value { return nil }
        return value
    }

    private static func scanParts(_ parts: [JSONValue]?, add: (Int) -> Void) {
        guard let parts else { return }
        for part in parts {
            if let text = part["text"]?.stringValue, !text.isEmpty {
                add(estimateTextTokens(text))
            }
            if present(part["inlineData"]) != nil || present(part["inline_data"]) != nil
                || present(part["fileData"]) != nil || present(part["file_data"]) != nil {
                add(mediaPartTokens)
            }
            if let call = present(part["functionCall"]) ?? present(part["function_call"]) {
                add(estimateTextTokens(call.encodedString()))
            }
            if let response = present(part["functionResponse"]) ?? present(part["function_response"]) {
                add(estimateTextTokens(response.encodedString()))
            }
        }
    }

    static func estimateGemini(_ body: JSONValue) -> Int {
        var tokens = 0
        let add: (Int) -> Void = { tokens += $0 }
        let system = present(body["systemInstruction"]) ?? present(body["system_instruction"])
        scanParts(system?["parts"]?.arrayValue, add: add)
        if let contents = body["contents"]?.arrayValue {
            for content in contents {
                scanParts(content["parts"]?.arrayValue, add: add)
            }
        }
        if let tools = body["tools"]?.arrayValue, !tools.isEmpty {
            add(estimateTextTokens(JSONValue.array(tools).encodedString()))
        }
        return max(0, tokens)
    }

    static func rejectionMessage(estimated: Int, limit: Int) -> String {
        "输入上下文过长：估算约 \(estimated) tokens，超过该分享 Key 的上限 \(limit) tokens（未请求上游，不消耗额度）。"
    }
}
