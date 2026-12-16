import Foundation

struct ResponseCaptureBuffer {
    static let byteLimit = 4 * 1024 * 1024
    private static let maxChunks = 500
    private static let maxMergedParts = 4_096

    private let fieldLimit: Int
    private var clientData = Data()
    private var clientDataTruncated = false
    private var upstream: ChunkList
    private var client: ChunkList
    private var merger: MakerSuiteChunkMerger

    var mergeWasTruncated: Bool { merger.wasTruncated }

    init(maxBytes: Int = Self.byteLimit, coalesceSignedTail: Bool = false) {
        let fieldLimit = max(0, maxBytes) / 4
        self.fieldLimit = min(fieldLimit, CaptureText.fieldByteLimit)
        upstream = ChunkList(remainingBytes: self.fieldLimit)
        client = ChunkList(remainingBytes: self.fieldLimit)
        merger = MakerSuiteChunkMerger(
            coalesceSignedTail: coalesceSignedTail,
            maxBytes: self.fieldLimit,
            maxParts: Self.maxMergedParts
        )
    }

    var clientRawResponse: String {
        CaptureText.limited(CaptureText.decodePrefix(clientData), to: fieldLimit, truncated: clientDataTruncated)
    }

    var upstreamChunks: [String] { upstream.snapshot }
    var clientChunks: [String] { client.snapshot }

    mutating func appendClientFrame(_ frame: String, chunk: (() -> String)? = nil) {
        if !clientDataTruncated {
            let bytes = frame.utf8
            let prefix = bytes.prefix(fieldLimit - clientData.count)
            clientData.append(contentsOf: prefix)
            clientDataTruncated = prefix.endIndex != bytes.endIndex
        }
        if let chunk { client.append(frame.utf8.count > fieldLimit ? CaptureText.truncationNotice : chunk()) }
    }

    mutating func replaceClientResponse(_ text: String) {
        clientData = Data()
        clientDataTruncated = false
        appendClientFrame(text)
    }

    mutating func appendUpstreamChunk(
        _ chunk: GeminiDecodedChunk, forMerge: Bool
    ) {
        if forMerge {
            merger.append(chunk)
        }
        if chunk.wireByteCount > fieldLimit {
            upstream.wasTruncated = true
            return
        }
        guard upstream.canAppend else {
            upstream.wasTruncated = true
            return
        }
        upstream.append(chunk.toGeminiJSONValue().encodedString(pretty: true))
    }

    func mergedUpstream() -> JSONValue? {
        guard merger.hasAnyChunk else { return nil }
        return merger.buildJSONValue()
    }

    func describe(_ value: JSONValue?, truncated: Bool = false, preencoded: String? = nil) -> String {
        guard let value else {
            return CaptureText.limited("", to: fieldLimit, truncated: truncated)
        }
        let encoded = preencoded ?? value.encodedString(pretty: true)
        let notice = fieldLimit >= CaptureText.truncationNotice.utf8.count ? CaptureText.truncationNotice : ""
        let targetWithNotice = max(0, fieldLimit - notice.utf8.count)
        if !truncated && encoded.utf8.count <= fieldLimit {
            return encoded
        }
        if encoded.utf8.count <= targetWithNotice {
            return encoded + notice
        }
        // Trim body text inside the JSON structure first so terminal metadata
        // (finishReason/finish_reason, usageMetadata/usage, responseId) stays intact when persisted.
        if let fitted = Self.fitResponseJSON(value, within: targetWithNotice) {
            return fitted + notice
        }
        return CaptureText.limited(encoded, to: fieldLimit, truncated: true)
    }

    private static func fitResponseJSON(_ value: JSONValue, within maxBytes: Int) -> String? {
        guard maxBytes > 0, case .object(let root) = value else { return nil }
        if root["candidates"] != nil {
            return fitGeminiResponse(root, within: maxBytes)
        }
        if root["choices"] != nil {
            return fitOpenAIResponse(root, within: maxBytes)
        }
        return nil
    }

    private static func fitGeminiResponse(_ root: [String: JSONValue], within maxBytes: Int) -> String? {
        guard case .array(let candidates) = root["candidates"], !candidates.isEmpty,
              case .object(var cand) = candidates[0] else {
            return nil
        }

        func encode(_ currentRoot: [String: JSONValue], _ currentCand: [String: JSONValue]) -> String {
            var nextRoot = currentRoot
            var nextCandidates = candidates
            nextCandidates[0] = .object(currentCand)
            nextRoot["candidates"] = .array(nextCandidates)
            return JSONValue.object(nextRoot).encodedString(pretty: true)
        }

        var workingRoot = root

        // If groundingMetadata causes the response (or even the body-free shell) to exceed maxBytes,
        // drop groundingMetadata first so valid body text is not needlessly discarded.
        if cand["groundingMetadata"] != nil {
            var withoutGrounding = cand
            withoutGrounding.removeValue(forKey: "groundingMetadata")
            let trialFull = encode(workingRoot, withoutGrounding)
            if trialFull.utf8.count <= maxBytes {
                return trialFull
            }
            var shellOnly = cand
            shellOnly.removeValue(forKey: "content")
            if encode(workingRoot, shellOnly).utf8.count > maxBytes {
                cand = withoutGrounding
            }
        }

        if case .object(let content) = cand["content"], case .array(let parts) = content["parts"], !parts.isEmpty {
            func encodeParts(_ subset: [JSONValue]) -> String {
                var nextCand = cand
                if subset.isEmpty {
                    nextCand.removeValue(forKey: "content")
                } else {
                    var nextContent = content
                    nextContent["parts"] = .array(subset)
                    nextCand["content"] = .object(nextContent)
                }
                return encode(workingRoot, nextCand)
            }

            // Ensure the body-free shell fits (dropping remaining optional large metadata if needed).
            var shellEncoded = encodeParts([])
            if shellEncoded.utf8.count > maxBytes, cand.removeValue(forKey: "groundingMetadata") != nil {
                shellEncoded = encodeParts([])
            }
            if shellEncoded.utf8.count > maxBytes, workingRoot.removeValue(forKey: "promptFeedback") != nil {
                shellEncoded = encodeParts([])
            }
            guard shellEncoded.utf8.count <= maxBytes else { return nil }

            // Binary-search the maximum number of complete leading parts that fit in O(log P).
            var loParts = 0
            var hiParts = parts.count
            var best = shellEncoded
            while loParts < hiParts {
                let mid = (loParts + hiParts + 1) / 2
                let trial = encodeParts(Array(parts.prefix(mid)))
                if trial.utf8.count <= maxBytes {
                    best = trial
                    loParts = mid
                } else {
                    hiParts = mid - 1
                }
            }

            // If the next boundary part is a text part, binary-search its UTF-8 prefix in O(log L).
            if loParts < parts.count,
               case .object(let boundaryObj) = parts[loParts],
               case .string(let text) = boundaryObj["text"],
               !text.isEmpty {
                let prefixParts = Array(parts.prefix(loParts))
                let utf8 = Array(text.utf8)
                func encodeWithBoundaryPrefix(_ prefixLen: Int) -> String {
                    var p = boundaryObj
                    p["text"] = .string(CaptureText.decodePrefix(utf8.prefix(prefixLen)))
                    return encodeParts(prefixParts + [.object(p)])
                }
                let zeroBoundary = encodeWithBoundaryPrefix(0)
                if zeroBoundary.utf8.count <= maxBytes {
                    var loText = 0
                    var hiText = utf8.count
                    best = zeroBoundary
                    while loText < hiText {
                        let mid = (loText + hiText + 1) / 2
                        let trial = encodeWithBoundaryPrefix(mid)
                        if trial.utf8.count <= maxBytes {
                            best = trial
                            loText = mid
                        } else {
                            hiText = mid - 1
                        }
                    }
                }
            }
            return best
        }

        if cand.removeValue(forKey: "groundingMetadata") != nil {
            let trial = encode(workingRoot, cand)
            if trial.utf8.count <= maxBytes { return trial }
        }
        if workingRoot.removeValue(forKey: "promptFeedback") != nil {
            let trial = encode(workingRoot, cand)
            if trial.utf8.count <= maxBytes { return trial }
        }
        return nil
    }

    private static func fitOpenAIResponse(_ root: [String: JSONValue], within maxBytes: Int) -> String? {
        guard case .array(let choices) = root["choices"], !choices.isEmpty,
              case .object(let choice) = choices[0],
              case .object(var message) = choice["message"] else {
            return nil
        }

        func encode(_ currentMsg: [String: JSONValue]) -> String {
            var nextChoice = choice
            nextChoice["message"] = .object(currentMsg)
            var nextChoices = choices
            nextChoices[0] = .object(nextChoice)
            var nextRoot = root
            nextRoot["choices"] = .array(nextChoices)
            return JSONValue.object(nextRoot).encodedString(pretty: true)
        }

        func shrinkStringField(_ key: String) -> String? {
            guard case .string(let text) = message[key], !text.isEmpty else { return nil }
            let utf8 = Array(text.utf8)
            func encodeWithPrefix(_ prefixLen: Int) -> String {
                var nextMsg = message
                nextMsg[key] = .string(CaptureText.decodePrefix(utf8.prefix(prefixLen)))
                return encode(nextMsg)
            }
            if encodeWithPrefix(0).utf8.count <= maxBytes {
                var lo = 0
                var hi = utf8.count
                var best = encodeWithPrefix(0)
                while lo < hi {
                    let mid = (lo + hi + 1) / 2
                    let trial = encodeWithPrefix(mid)
                    if trial.utf8.count <= maxBytes {
                        best = trial
                        lo = mid
                    } else {
                        hi = mid - 1
                    }
                }
                return best
            }
            message.removeValue(forKey: key)
            let removed = encode(message)
            return removed.utf8.count <= maxBytes ? removed : nil
        }

        for dropKey in ["annotations", "tool_calls"] {
            if message[dropKey] != nil {
                var trialMsg = message
                trialMsg.removeValue(forKey: dropKey)
                let trial = encode(trialMsg)
                if trial.utf8.count <= maxBytes { return trial }
            }
        }
        if let fitted = shrinkStringField("reasoning_content") { return fitted }
        if let fitted = shrinkStringField("content") { return fitted }
        for dropKey in ["annotations", "tool_calls"] {
            if message.removeValue(forKey: dropKey) != nil {
                let trial = encode(message)
                if trial.utf8.count <= maxBytes { return trial }
            }
        }
        return nil
    }

    private struct ChunkList {
        var remainingBytes: Int
        var wasTruncated = false
        private var chunks: [String] = []

        init(remainingBytes: Int) { self.remainingBytes = remainingBytes }

        var canAppend: Bool {
            !wasTruncated && chunks.count < maxChunks - 1 && remainingBytes > CaptureText.truncationNotice.utf8.count
        }

        var snapshot: [String] {
            let notice = CaptureText.truncationNotice
            guard wasTruncated, remainingBytes >= notice.utf8.count, chunks.last?.hasSuffix(notice) != true else { return chunks }
            return chunks + [notice]
        }

        mutating func append(_ makeText: @autoclosure () -> String) {
            guard canAppend else {
                wasTruncated = true
                return
            }
            let text = makeText()
            let space = remainingBytes - CaptureText.truncationNotice.utf8.count
            let entry = CaptureText.limited(text, to: min(space, 64 * 1024))
            chunks.append(entry)
            remainingBytes -= entry.utf8.count
            if text.utf8.count > space { wasTruncated = true }
        }
    }
}
