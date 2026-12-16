import Foundation

struct GeminiPromptFeedback: Equatable, Sendable {
    let blockReason: String
    let blockReasonMessage: String

    var isBlocked: Bool {
        !blockReason.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
        blockReason.uppercased() != "BLOCK_REASON_UNSPECIFIED"
    }

    func toJSONValue() -> JSONValue {
        var obj: [String: JSONValue] = ["blockReason": .string(blockReason)]
        if !blockReasonMessage.isEmpty {
            obj["blockReasonMessage"] = .string(blockReasonMessage)
        }
        return .object(obj)
    }
}

struct GeminiUsageMetadata: Equatable, Sendable {
    var promptTokenCount: Int = 0
    var candidatesTokenCount: Int = 0
    var thoughtsTokenCount: Int = 0
    var toolUsePromptTokenCount: Int = 0
    var cachedContentTokenCount: Int = 0
    var totalTokenCount: Int = 0

    func toJSONValue() -> JSONValue {
        var obj: [String: JSONValue] = [
            "promptTokenCount": .int(Int64(promptTokenCount)),
            "candidatesTokenCount": .int(Int64(candidatesTokenCount)),
            "totalTokenCount": .int(Int64(totalTokenCount))
        ]
        if thoughtsTokenCount > 0 {
            obj["thoughtsTokenCount"] = .int(Int64(thoughtsTokenCount))
        }
        if cachedContentTokenCount > 0 {
            obj["cachedContentTokenCount"] = .int(Int64(cachedContentTokenCount))
        }
        if toolUsePromptTokenCount > 0 {
            obj["toolUsePromptTokenCount"] = .int(Int64(toolUsePromptTokenCount))
        }
        return .object(obj)
    }
}

struct GeminiPartDecoded: Equatable, Sendable {
    var text: String?
    var thought: Bool = false
    var thoughtSignature: String?
    var inlineData: (mimeType: String, data: String)?
    var fileData: (mimeType: String, fileUri: String)?
    var functionCall: (id: String?, name: String, args: JSONValue)?
    var functionResponse: (id: String?, name: String, response: JSONValue)?
    var executableCode: (language: String, code: String)?
    var codeExecutionResult: (outcome: String, output: String)?

    var isTextOnly: Bool {
        text != nil
            && inlineData == nil
            && fileData == nil
            && functionCall == nil
            && functionResponse == nil
            && executableCode == nil
            && codeExecutionResult == nil
    }

    static func == (lhs: GeminiPartDecoded, rhs: GeminiPartDecoded) -> Bool {
        lhs.text == rhs.text &&
        lhs.thought == rhs.thought &&
        lhs.thoughtSignature == rhs.thoughtSignature &&
        lhs.inlineData?.mimeType == rhs.inlineData?.mimeType &&
        lhs.inlineData?.data == rhs.inlineData?.data &&
        lhs.fileData?.mimeType == rhs.fileData?.mimeType &&
        lhs.fileData?.fileUri == rhs.fileData?.fileUri &&
        lhs.functionCall?.id == rhs.functionCall?.id &&
        lhs.functionCall?.name == rhs.functionCall?.name &&
        lhs.functionCall?.args == rhs.functionCall?.args &&
        lhs.functionResponse?.id == rhs.functionResponse?.id &&
        lhs.functionResponse?.name == rhs.functionResponse?.name &&
        lhs.functionResponse?.response == rhs.functionResponse?.response &&
        lhs.executableCode?.language == rhs.executableCode?.language &&
        lhs.executableCode?.code == rhs.executableCode?.code &&
        lhs.codeExecutionResult?.outcome == rhs.codeExecutionResult?.outcome &&
        lhs.codeExecutionResult?.output == rhs.codeExecutionResult?.output
    }

    func toJSONValue() -> JSONValue {
        var obj: [String: JSONValue] = [:]
        if let inlineData {
            obj["inlineData"] = .object([
                "mimeType": .string(inlineData.mimeType),
                "data": .string(inlineData.data)
            ])
        } else if let fileData {
            obj["fileData"] = .object([
                "mimeType": .string(fileData.mimeType),
                "fileUri": .string(fileData.fileUri)
            ])
        } else if let functionCall {
            var fc: [String: JSONValue] = [
                "name": .string(functionCall.name),
                "args": functionCall.args
            ]
            if let id = functionCall.id, !id.isEmpty {
                fc["id"] = .string(id)
            }
            obj["functionCall"] = .object(fc)
        } else if let functionResponse {
            var fr: [String: JSONValue] = [
                "name": .string(functionResponse.name),
                "response": functionResponse.response
            ]
            if let id = functionResponse.id, !id.isEmpty {
                fr["id"] = .string(id)
            }
            obj["functionResponse"] = .object(fr)
        } else if let executableCode {
            obj["executableCode"] = .object([
                "language": .string(executableCode.language),
                "code": .string(executableCode.code)
            ])
        } else if let codeExecutionResult {
            obj["codeExecutionResult"] = .object([
                "outcome": .string(codeExecutionResult.outcome),
                "output": .string(codeExecutionResult.output)
            ])
        } else if let text {
            obj["text"] = .string(text)
        }

        if thought {
            obj["thought"] = .bool(true)
        }
        if let thoughtSignature, !thoughtSignature.isEmpty {
            obj["thoughtSignature"] = .string(thoughtSignature)
        }
        return .object(obj)
    }
}

struct GeminiDecodedChunk: Sendable {
    var parts: [GeminiPartDecoded] = []
    var finishReason: String?
    var finishMessage: String?
    var promptFeedback: GeminiPromptFeedback?
    var usageMetadata: GeminiUsageMetadata?
    var responseID: String?
    var groundingMetadata: GeminiGroundingMetadata?
    var hasCandidate: Bool = false
    var continuationToken: String?
    var wireByteCount = 0

    func toGeminiJSONValue() -> JSONValue {
        toGeminiJSONValue(grounding: groundingMetadata?.toJSONValue(keepingWireIndices: true))
    }

    func toGeminiJSONValue(grounding: JSONValue?) -> JSONValue {
        var payload: [String: JSONValue] = [:]
        if hasCandidate {
            var candidate: [String: JSONValue] = [:]
            if !parts.isEmpty {
                candidate["content"] = .object([
                    "role": .string("model"),
                    "parts": .array(parts.map { $0.toJSONValue() })
                ])
            }
            if let finishReason, !finishReason.isEmpty {
                candidate["finishReason"] = .string(finishReason)
            }
            if let finishMessage, !finishMessage.isEmpty {
                candidate["finishMessage"] = .string(finishMessage)
            }
            candidate["groundingMetadata"] = grounding
            if !candidate.isEmpty {
                candidate["index"] = .int(0)
                payload["candidates"] = .array([.object(candidate)])
            }
        }
        if let promptFeedback {
            payload["promptFeedback"] = promptFeedback.toJSONValue()
        }
        if let usageMetadata {
            payload["usageMetadata"] = usageMetadata.toJSONValue()
        }
        if let responseID, !responseID.isEmpty {
            payload["responseId"] = .string(responseID)
        }
        return .object(payload)
    }
}

final class WireStreamDecoder {
    private struct Frame {
        var needComma = false
        var afterComma = false
    }

    enum DecodeError: LocalizedError {
        case bufferOverflow
        case malformedStream(String)
        case upstreamStatus(MakerSuiteHTTPError)

        var errorDescription: String? {
            switch self {
            case .bufferOverflow: return "Upstream wire buffer exceeded maximum allowed size"
            case .malformedStream(let msg): return "Malformed MakerSuite wire stream: \(msg)"
            case .upstreamStatus(let failure): return failure.message
            }
        }
    }

    private static let nullTail: [UInt8] = Array("ull".utf8)

    private let maxBufferedBytes = 16 * 1024 * 1024
    private var buffer = Data()
    private var scanned = 0
    private var depth = 0
    private var inString = false
    private var escape = false
    private var start = -1
    private var prefixDone = false
    private var opened = false
    private var closed = false
    private var chunkCount = 0
    private var topLevelElements = 0
    private var batchHasFrames = false
    private var nullTailIndex = 0
    private var capturingStatus = false
    private var statusTargetDepth = 0
    private var statusBytes = Data()
    private var pendingUpstreamStatus: MakerSuiteHTTPError?
    private var frames = [Frame(), Frame()]
    private var activeGenerationID: Int?
    private var sawFinishReason = false
    private var sawPromptBlock = false

    func takePendingUpstreamStatus() -> MakerSuiteHTTPError? {
        let status = pendingUpstreamStatus
        pendingUpstreamStatus = nil
        return status
    }

    func feed(_ fragment: Data) throws -> [GeminiDecodedChunk] {
        if let pending = takePendingUpstreamStatus() {
            throw DecodeError.upstreamStatus(pending)
        }
        guard fragment.count <= maxBufferedBytes - buffer.count else {
            throw DecodeError.bufferOverflow
        }
        buffer.append(fragment)
        var chunks: [GeminiDecodedChunk] = []

        if !prefixDone {
            trimLeadingWhitespace()
            if buffer.isEmpty {
                return chunks
            }
            let xssiPrefix = Data(")]}'".utf8)
            if buffer.count < xssiPrefix.count && xssiPrefix.starts(with: buffer) {
                return chunks
            }
            if buffer.starts(with: xssiPrefix) {
                buffer = Data(buffer.dropFirst(xssiPrefix.count))
            }
            prefixDone = true
        }

        var consumed = 0
        while scanned < buffer.count {
            let i = scanned
            let ch = buffer[buffer.startIndex + i]
            scanned += 1

            if capturingStatus {
                guard statusBytes.count < maxBufferedBytes else {
                    throw DecodeError.bufferOverflow
                }
                statusBytes.append(ch)
                consumed = i + 1
                if escape {
                    escape = false
                    continue
                }
                if ch == UInt8(ascii: "\\") && inString {
                    escape = true
                    continue
                }
                if ch == UInt8(ascii: "\"") {
                    inString.toggle()
                    continue
                }
                if inString {
                    continue
                }
                if ch == UInt8(ascii: "[") || ch == UInt8(ascii: "{") {
                    depth += 1
                } else if ch == UInt8(ascii: "]") || ch == UInt8(ascii: "}") {
                    depth -= 1
                    if depth == statusTargetDepth {
                        capturingStatus = false
                        let parsed: JSONValue
                        do {
                            parsed = try JSONValue.parse(statusBytes)
                        } catch {
                            throw DecodeError.malformedStream("invalid rpc status trailer")
                        }
                        guard case .array(let items) = parsed, let code = items.first?.intValue else {
                            throw DecodeError.malformedStream("invalid rpc status trailer")
                        }
                        let rawStatus = String(data: statusBytes, encoding: .utf8) ?? ""
                        statusBytes.removeAll(keepingCapacity: false)
                        if code != 0 {
                            let failure = MakerSuiteHTTPError.fromRPCStatus(code: code, rawBody: rawStatus)
                            if chunks.isEmpty {
                                throw DecodeError.upstreamStatus(failure)
                            }
                            // Deliver already-decoded chunks from this batch first so framing boundaries
                            // never drop output or falsely classify mid-stream errors as pre-first-chunk.
                            pendingUpstreamStatus = failure
                            break
                        }
                        if statusTargetDepth == 0 {
                            closed = true
                        } else {
                            frames[0].needComma = true
                        }
                    }
                }
                continue
            }

            if nullTailIndex > 0 {
                guard ch == Self.nullTail[nullTailIndex - 1] else {
                    throw DecodeError.malformedStream("wire batch or chunk is not an array")
                }
                consumed = i + 1
                if nullTailIndex == Self.nullTail.count {
                    nullTailIndex = 0
                    frames[0].needComma = true
                    frames[0].afterComma = false
                    topLevelElements += 1
                } else {
                    nullTailIndex += 1
                }
                continue
            }

            if start < 0 {
                if ch == 0x20 || ch == 0x09 || ch == 0x0d || ch == 0x0a {
                    consumed = i + 1
                    continue
                }
                if closed {
                    throw DecodeError.malformedStream("unexpected data after wire response")
                }
                if depth == 0 {
                    if opened || ch != UInt8(ascii: "[") {
                        throw DecodeError.malformedStream("wire response is not an array")
                    }
                    opened = true
                    depth = 1
                    consumed = i + 1
                    continue
                }

                let frameIdx = depth - 1
                if ch == UInt8(ascii: "]") && !frames[frameIdx].afterComma {
                    depth -= 1
                    if depth == 0 {
                        closed = true
                    } else {
                        frames[0].needComma = true
                    }
                    consumed = i + 1
                    continue
                }

                if frames[frameIdx].needComma {
                    if ch != UInt8(ascii: ",") {
                        throw DecodeError.malformedStream("missing wire array separator")
                    }
                    frames[frameIdx].needComma = false
                    frames[frameIdx].afterComma = true
                    consumed = i + 1
                    continue
                }

                let isStatusLeadByte = (ch >= UInt8(ascii: "0") && ch <= UInt8(ascii: "9")) || ch == UInt8(ascii: "-")
                if depth == 1 && topLevelElements == 0 && !frames[0].afterComma && ch == UInt8(ascii: ",") {
                    // Sparse JSPB error envelope: [,[code,"message",...]]
                    topLevelElements = 1
                    frames[0].afterComma = true
                    consumed = i + 1
                    continue
                }
                if depth == 1 && ch == UInt8(ascii: "n") {
                    nullTailIndex = 1
                    consumed = i + 1
                    continue
                }
                if depth == 1 && topLevelElements == 0 && !frames[0].afterComma && isStatusLeadByte {
                    capturingStatus = true
                    statusTargetDepth = 0
                    statusBytes = Data([UInt8(ascii: "["), ch])
                    inString = false
                    escape = false
                    consumed = i + 1
                    continue
                }
                if depth == 2 && !batchHasFrames && !frames[1].afterComma && isStatusLeadByte {
                    capturingStatus = true
                    statusTargetDepth = 1
                    statusBytes = Data([UInt8(ascii: "["), ch])
                    inString = false
                    escape = false
                    consumed = i + 1
                    continue
                }

                if ch != UInt8(ascii: "[") {
                    throw DecodeError.malformedStream("wire batch or chunk is not an array")
                }
                depth += 1
                frames[frameIdx].afterComma = false
                if depth == 3 {
                    batchHasFrames = true
                    start = i
                } else {
                    topLevelElements += 1
                    batchHasFrames = false
                    frames[1] = Frame()
                    consumed = i + 1
                }
                continue
            }

            if escape {
                escape = false
                continue
            }
            if ch == UInt8(ascii: "\\") && inString {
                escape = true
                continue
            }
            if ch == UInt8(ascii: "\"") {
                inString.toggle()
                continue
            }
            if inString {
                continue
            }

            if ch == UInt8(ascii: "[") || ch == UInt8(ascii: "{") {
                depth += 1
            } else if ch == UInt8(ascii: "]") || ch == UInt8(ascii: "}") {
                depth -= 1
                if depth == 2 && start >= 0 {
                    let sIdx = buffer.startIndex + start
                    let eIdx = buffer.startIndex + i + 1
                    let slice = Data(buffer[sIdx..<eIdx])
                    if let parsed = try MakerSuiteWireDecoder.parseChunk(slice, activeGenerationID: &activeGenerationID) {
                        if parsed.finishReason != nil { sawFinishReason = true }
                        if parsed.promptFeedback?.isBlocked == true { sawPromptBlock = true }
                        chunks.append(parsed)
                    }
                    chunkCount += 1
                    start = -1
                    frames[1].needComma = true
                }
            }

            if start < 0 {
                consumed = scanned
            }
        }

        if consumed > 0 {
            buffer = Data(buffer.dropFirst(consumed))
            scanned -= consumed
            if start >= 0 {
                start -= consumed
            }
        }

        return chunks
    }

    func finish() throws {
        if let pending = takePendingUpstreamStatus() {
            throw DecodeError.upstreamStatus(pending)
        }
        let remainder = buffer.filter { $0 != 0x20 && $0 != 0x09 && $0 != 0x0d && $0 != 0x0a }
        if !closed || depth != 0 || inString || capturingStatus || nullTailIndex != 0 || chunkCount == 0 || !remainder.isEmpty {
            throw DecodeError.malformedStream("empty or incomplete wire response")
        }
        guard sawFinishReason || sawPromptBlock else {
            throw DecodeError.malformedStream("generation ended before a finish frame")
        }
    }

    private func trimLeadingWhitespace() {
        var idx = 0
        while idx < buffer.count {
            let b = buffer[buffer.startIndex + idx]
            if b == 0x20 || b == 0x09 || b == 0x0d || b == 0x0a {
                idx += 1
            } else {
                break
            }
        }
        if idx > 0 {
            buffer = Data(buffer.dropFirst(idx))
        }
    }
}

enum MakerSuiteWireDecoder {
    private enum FrameSlot {
        static let candidates = 0
        static let promptFeedback = 1
        static let usage = 2
        static let generation = 4
        static let responseID = 7
    }

    private enum CandidateSlot {
        static let content = 0
        static let finishReason = 1
        static let finishMessage = 3
        static let grounding = 7
        static let continuation = 8
    }

    fileprivate static func parseChunk(_ data: Data, activeGenerationID: inout Int?) throws -> GeminiDecodedChunk? {
        let json = try JSONValue.parse(data)
        guard case .array = json else {
            throw WireStreamDecoder.DecodeError.malformedStream("chunk is not array")
        }

        // The Playground routes by the second field of frame[4]. Its protobuf getter defaults to 0.
        let generationID: Int?
        if let metadata = json[FrameSlot.generation], case .array = metadata {
            let id = metadata[1]
            generationID = id?.intValue ?? id?.stringValue.flatMap { Int($0) } ?? 0
        } else {
            generationID = nil
        }
        if let generationID, let activeGenerationID, generationID != activeGenerationID {
            return nil
        }

        let candidate = json[FrameSlot.candidates].flatMap(decodeCandidate)
        let feedback = json[FrameSlot.promptFeedback].flatMap(decodePromptFeedback)
        if let generationID, activeGenerationID == nil {
            let hasCandidateOutput = candidate.map { !$0.parts.isEmpty || $0.finishReason != nil } ?? false
            guard hasCandidateOutput || feedback?.isBlocked == true else { return nil }
            activeGenerationID = generationID
        }

        let usage = json[FrameSlot.usage].flatMap(decodeUsage)
        let responseID = json[FrameSlot.responseID]?.stringValue.flatMap { $0.isEmpty ? nil : $0 }
        guard candidate != nil || feedback != nil || usage != nil || responseID != nil else {
            return nil
        }

        return GeminiDecodedChunk(
            parts: candidate?.parts ?? [],
            finishReason: candidate?.finishReason,
            finishMessage: candidate?.finishMessage,
            promptFeedback: feedback,
            usageMetadata: usage,
            responseID: responseID,
            groundingMetadata: candidate?.grounding,
            hasCandidate: candidate != nil,
            continuationToken: candidate?.continuationToken,
            wireByteCount: data.count
        )
    }

    static func mergeChunks(_ chunks: [GeminiDecodedChunk], coalesceSignedTail: Bool = false) -> JSONValue {
        var merger = MakerSuiteChunkMerger(coalesceSignedTail: coalesceSignedTail)
        for chunk in chunks {
            merger.append(chunk)
        }
        return merger.buildJSONValue()
    }

    // Coalesce adjacent text-only parts sharing the same `thought` flag while preserving
    // non-text parts and thought-signature boundaries (OpenAI may join a signed tail for citation coordinates).
    static func appendMergedParts(
        _ parts: [GeminiPartDecoded], to output: inout [GeminiPartDecoded], coalesceSignedTail: Bool = false
    ) {
        for part in parts {
            guard canCoalesce(part, onto: output.last, coalesceSignedTail: coalesceSignedTail),
                  let text = part.text else {
                output.append(part)
                continue
            }
            let index = output.count - 1
            output[index].text?.append(contentsOf: text)
            if let signature = part.thoughtSignature, !signature.isEmpty {
                output[index].thoughtSignature = signature
            }
        }
    }

    static func appendGroundedParts(
        _ parts: [GeminiPartDecoded], to output: inout [GeminiPartDecoded], coalesceSignedTail: Bool = false
    ) {
        appendMergedParts(parts, to: &output, coalesceSignedTail: coalesceSignedTail)
    }

    fileprivate static func canCoalesce(
        _ part: GeminiPartDecoded, onto last: GeminiPartDecoded?, coalesceSignedTail: Bool
    ) -> Bool {
        guard let last,
              part.isTextOnly,
              last.isTextOnly,
              part.thought == last.thought,
              last.thoughtSignature?.isEmpty != false,
              coalesceSignedTail || part.thoughtSignature?.isEmpty != false else {
            return false
        }
        return true
    }

    // MARK: - Helpers

    private static func decodePromptFeedback(_ raw: JSONValue) -> GeminiPromptFeedback? {
        guard case .array(let fields) = raw, !fields.isEmpty,
              let code = fields[0].intValue, code >= 0 else {
            return nil
        }
        let reason = blockReasonName(code)
        let msg = fields.count > 2 ? (fields[2].stringValue ?? "") : ""
        return GeminiPromptFeedback(blockReason: reason, blockReasonMessage: msg)
    }

    private static func decodeCandidate(_ raw: JSONValue) -> (
        parts: [GeminiPartDecoded], finishReason: String?, finishMessage: String?, grounding: GeminiGroundingMetadata?,
        continuationToken: String?
    )? {
        guard let candidate = raw[0], case .array(let fields) = candidate else { return nil }

        var parts: [GeminiPartDecoded] = []
        if fields.count > CandidateSlot.content,
           case .array(let content) = fields[CandidateSlot.content],
           !content.isEmpty,
           case .array(let rawParts) = content[0] {
            for item in rawParts {
                if let decoded = decodePart(item) {
                    parts.append(decoded)
                }
            }
        }

        var finishReason: String?
        if let code = candidate[CandidateSlot.finishReason]?.intValue, code > 0 {
            finishReason = finishReasonName(code)
        }
        let grounding = candidate[CandidateSlot.grounding].flatMap { GeminiGroundingMetadata(wire: $0) }
        let token = candidate[CandidateSlot.continuation]?.stringValue.flatMap { $0.isEmpty ? nil : $0 }
        guard !parts.isEmpty || finishReason != nil || grounding != nil || token != nil else { return nil }

        let finishMessage = candidate[CandidateSlot.finishMessage]?.stringValue.flatMap { $0.isEmpty ? nil : $0 }
        return (parts, finishReason, finishMessage, grounding, token)
    }

    private static func looksLikeContentBlock(_ raw: JSONValue) -> Bool {
        guard case .array(let fields) = raw, fields.count == 2 else { return false }
        guard case .array = fields[0], let role = fields[1].stringValue, !role.isEmpty else { return false }
        return true
    }

    private static func decodePart(_ raw: JSONValue) -> GeminiPartDecoded? {
        guard case .array(let part) = raw, !part.isEmpty else { return nil }
        if looksLikeContentBlock(raw) { return nil }

        let partSlots = MakerSuiteWireEncoder.PartSlot.self
        var thought = false
        if part.count > partSlots.thought,
           (part[partSlots.thought].intValue == 1 ||
            part[partSlots.thought].boolValue == true) {
            thought = true
        }
        if part.count > partSlots.legacyThought,
           (part[partSlots.legacyThought].boolValue == true ||
            part[partSlots.legacyThought].intValue == 1) {
            thought = true
        }

        let signature: String? = (part.count > partSlots.thoughtSignature)
            ? part[partSlots.thoughtSignature].stringValue
            : nil

        if part.count > partSlots.inlineData,
           case .array(let inline) = part[partSlots.inlineData],
           inline.count >= 2 {
            let mime = inline[0].stringValue ?? ""
            let data = inline[1].stringValue ?? ""
            return GeminiPartDecoded(thought: thought, thoughtSignature: signature, inlineData: (mime, data))
        }

        if part.count > partSlots.functionCall,
           !part[partSlots.functionCall].isNull,
           let fc = decodeFunctionCall(part[partSlots.functionCall], signature: signature) {
            return fc
        }
        if part.count > partSlots.legacyFunctionCall,
           !part[partSlots.legacyFunctionCall].isNull,
           let fc = decodeFunctionCall(part[partSlots.legacyFunctionCall], signature: signature) {
            return fc
        }

        if part.count > partSlots.fileData,
           case .array(let file) = part[partSlots.fileData],
           file.count >= 2 {
            let mime = file[0].stringValue ?? ""
            let uri = file[1].stringValue ?? ""
            return GeminiPartDecoded(thoughtSignature: signature, fileData: (mime, uri))
        }

        if part.count > partSlots.executableCode,
           case .array(let code) = part[partSlots.executableCode],
           code.count >= 2 {
            let lang = (code[0].intValue == 1) ? "PYTHON" : "LANGUAGE_UNSPECIFIED"
            let src = code[1].stringValue ?? ""
            return GeminiPartDecoded(thoughtSignature: signature, executableCode: (lang, src))
        }

        if part.count > partSlots.codeResult,
           case .array(let res) = part[partSlots.codeResult],
           res.count >= 2 {
            let code = res[0].intValue ?? 1
            let outcome: String
            switch code {
            case 2: outcome = "OUTCOME_FAILED"
            case 3: outcome = "OUTCOME_DEADLINE_EXCEEDED"
            default: outcome = "OUTCOME_OK"
            }
            let output = res[1].stringValue ?? ""
            return GeminiPartDecoded(thoughtSignature: signature, codeExecutionResult: (outcome, output))
        }

        let text = (part.count > partSlots.text) ? (part[partSlots.text].stringValue ?? "") : ""
        if text.isEmpty && (signature == nil || signature?.isEmpty == true) && !thought {
            return nil
        }
        return GeminiPartDecoded(text: text, thought: thought, thoughtSignature: signature)
    }

    private static func decodeFunctionCall(_ raw: JSONValue, signature: String?) -> GeminiPartDecoded? {
        guard case .array(let call) = raw, !call.isEmpty else { return nil }
        let name = call[0].stringValue ?? ""
        let args = call.count > 1 ? decodeArgsValue(call[1]) : .object([:])
        let id = (call.count > 2) ? call[2].stringValue : nil
        return GeminiPartDecoded(thoughtSignature: signature, functionCall: (id, name, args))
    }

    private static func decodeArgsValue(_ raw: JSONValue) -> JSONValue {
        guard case .array(let value) = raw else {
            return raw.isNull ? .object([:]) : raw
        }
        guard !value.isEmpty, case .array(let entries) = value[0] else {
            return .object([:])
        }
        var out: [String: JSONValue] = [:]
        for entry in entries {
            guard case .array(let pair) = entry, pair.count >= 2,
                  let key = pair[0].stringValue else { continue }
            out[key] = decodeScalar(pair[1])
        }
        return .object(out)
    }

    private static func decodeScalar(_ raw: JSONValue) -> JSONValue {
        guard case .array(let value) = raw else { return raw }
        if value.count == 1, value[0].intValue == 0 { return .null }
        if value.isEmpty { return .null }
        if value.count > 3 {
            if let flag = value[3].boolValue { return .bool(flag) }
            if let flag = value[3].intValue, flag == 0 || flag == 1 { return .bool(flag == 1) }
        }
        if value.count > 1, !value[1].isNull {
            if case .int(let i) = value[1] { return .int(i) }
            if case .double(let d) = value[1] { return .double(d) }
        }
        if value.count > 2, let text = value[2].stringValue { return .string(text) }
        if value.count > 4, !value[4].isNull { return decodeArgsValue(value[4]) }
        if value.count > 5, let list = value[5].arrayValue {
            if list.isEmpty { return .array([]) }
            if let items = list.first?.arrayValue { return .array(items.map(decodeScalar)) }
        }
        return .null
    }

    private static func decodeUsage(_ raw: JSONValue) -> GeminiUsageMetadata? {
        guard case .array(let usage) = raw else { return nil }
        var meta = GeminiUsageMetadata()
        var hasAny = false
        if usage.count > 0, let v = usage[0].intValue { meta.promptTokenCount = v; hasAny = true }
        if usage.count > 1, let v = usage[1].intValue { meta.candidatesTokenCount = v; hasAny = true }
        if usage.count > 2, let v = usage[2].intValue { meta.totalTokenCount = v; hasAny = true }
        if usage.count > 3, let v = usage[3].intValue { meta.cachedContentTokenCount = v; hasAny = true }
        if usage.count > 7, let v = usage[7].intValue { meta.toolUsePromptTokenCount = v; hasAny = true }
        if usage.count > 9, let v = usage[9].intValue { meta.thoughtsTokenCount = v; hasAny = true }
        if meta.totalTokenCount == 0 {
            meta.totalTokenCount = meta.promptTokenCount + meta.candidatesTokenCount + meta.thoughtsTokenCount + meta.toolUsePromptTokenCount
        }
        return hasAny ? meta : nil
    }

    private static func blockReasonName(_ code: Int) -> String {
        switch code {
        case 0: return "BLOCK_REASON_UNSPECIFIED"
        case 1: return "SAFETY"
        case 2: return "OTHER"
        case 3: return "BLOCKLIST"
        case 4: return "PROHIBITED_CONTENT"
        case 5: return "IMAGE_SAFETY"
        default: return "UNKNOWN_BLOCK_REASON_\(code)"
        }
    }

    private static func finishReasonName(_ code: Int) -> String {
        switch code {
        case 1: return "STOP"
        case 2: return "MAX_TOKENS"
        case 3: return "SAFETY"
        case 4: return "RECITATION"
        case 5: return "LANGUAGE"
        case 6: return "OTHER"
        case 7: return "BLOCKLIST"
        case 8: return "PROHIBITED_CONTENT"
        case 9: return "SPII"
        case 10: return "MALFORMED_FUNCTION_CALL"
        case 11: return "IMAGE_SAFETY"
        case 12: return "UNEXPECTED_TOOL_CALL"
        case 13: return "TOO_MANY_TOOL_CALLS"
        case 14: return "IMAGE_PROHIBITED_CONTENT"
        case 15: return "NO_IMAGE"
        case 16: return "IMAGE_RECITATION"
        case 17: return "IMAGE_OTHER"
        case 22: return "CONTINUATION"
        default: return "UNKNOWN_FINISH_REASON_\(code)"
        }
    }

    static func isSafetyFinishReason(_ reason: String?) -> Bool {
        switch reason?.trimmingCharacters(in: .whitespacesAndNewlines).uppercased() {
        case "SAFETY", "RECITATION", "LANGUAGE", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII",
             "IMAGE_SAFETY", "IMAGE_PROHIBITED_CONTENT", "IMAGE_RECITATION", "ESCALATION", "MODEL_ARMOR":
            return true
        default:
            return false
        }
    }
}

struct MakerSuiteChunkMerger: Sendable {
    let coalesceSignedTail: Bool
    private let maxBytes: Int?
    private let maxParts: Int?
    private var contentBytesUsed = 0
    private var scalarBytesUsed = 0
    private(set) var wasTruncated = false
    private(set) var hasAnyChunk = false

    private var bytesUsed: Int { contentBytesUsed + scalarBytesUsed }

    private var parts: [GeminiPartDecoded] = []
    private var finishReason: String?
    private var finishMessage: String?
    private var responseID: String?
    private var usage = GeminiUsageMetadata()
    private var hasUsage = false
    private var feedback: GeminiPromptFeedback?
    private var grounding = GeminiGroundingMetadata()

    init(coalesceSignedTail: Bool = false, maxBytes: Int? = nil, maxParts: Int? = nil) {
        self.coalesceSignedTail = coalesceSignedTail
        self.maxBytes = maxBytes
        self.maxParts = maxParts
    }

    mutating func append(_ chunk: GeminiDecodedChunk) {
        hasAnyChunk = true
        if let pf = chunk.promptFeedback {
            setPromptFeedback(pf)
        }
        if chunk.hasCandidate {
            if !wasTruncated {
                appendParts(chunk.parts)
            }
            if let r = chunk.finishReason, !r.isEmpty {
                finishReason = boundedScalar(replacing: finishReason, with: r, fieldLimit: 128)
            }
            if let m = chunk.finishMessage, !m.isEmpty {
                finishMessage = boundedScalar(replacing: finishMessage, with: m, fieldLimit: 1_024)
            }
        }
        if let metadata = chunk.groundingMetadata {
            if let maxBytes {
                if !wasTruncated {
                    let cost = metadata.estimatedByteCount
                    if bytesUsed + cost <= maxBytes {
                        grounding.merge(metadata)
                        contentBytesUsed += cost
                    } else {
                        wasTruncated = true
                    }
                }
            } else {
                grounding.merge(metadata)
            }
        }
        if let u = chunk.usageMetadata {
            hasUsage = true
            usage.promptTokenCount = max(usage.promptTokenCount, u.promptTokenCount)
            usage.candidatesTokenCount = max(usage.candidatesTokenCount, u.candidatesTokenCount)
            usage.thoughtsTokenCount = max(usage.thoughtsTokenCount, u.thoughtsTokenCount)
            usage.toolUsePromptTokenCount = max(usage.toolUsePromptTokenCount, u.toolUsePromptTokenCount)
            usage.cachedContentTokenCount = max(usage.cachedContentTokenCount, u.cachedContentTokenCount)
            usage.totalTokenCount = max(usage.totalTokenCount, u.totalTokenCount)
        }
        if let rid = chunk.responseID, !rid.isEmpty {
            responseID = boundedScalar(replacing: responseID, with: rid, fieldLimit: 256)
        }
    }

    private mutating func boundedScalar(replacing current: String?, with incoming: String, fieldLimit: Int) -> String? {
        guard let maxBytes else {
            return incoming
        }
        let previousCost = current?.utf8.count ?? 0
        let cap = min(fieldLimit, max(0, maxBytes))
        let bounded: String
        if incoming.utf8.count > cap {
            bounded = CaptureText.decodePrefix(incoming.utf8.prefix(cap))
            wasTruncated = true
        } else {
            bounded = incoming
        }
        let newCost = bounded.utf8.count
        let remainingForThisField = max(0, maxBytes - (bytesUsed - previousCost))
        if newCost <= remainingForThisField {
            scalarBytesUsed = scalarBytesUsed - previousCost + newCost
            return bounded
        } else if cap > 0 && previousCost == 0 {
            // Keep a short bounded prefix when content already saturated the budget so finishReason/responseID survive.
            let emergencyCap = min(cap, 128)
            let trimmed = incoming.utf8.count > emergencyCap
                ? CaptureText.decodePrefix(incoming.utf8.prefix(emergencyCap))
                : bounded
            if trimmed.utf8.count < incoming.utf8.count { wasTruncated = true }
            scalarBytesUsed += trimmed.utf8.count
            return trimmed
        } else if newCost < previousCost {
            scalarBytesUsed = scalarBytesUsed - previousCost + newCost
            return bounded
        } else {
            wasTruncated = true
            return current
        }
    }

    private mutating func setPromptFeedback(_ incoming: GeminiPromptFeedback) {
        guard let maxBytes else {
            feedback = incoming
            return
        }
        let previousCost = feedback.map { $0.blockReason.utf8.count + $0.blockReasonMessage.utf8.count } ?? 0
        let reasonCap = min(128, max(0, maxBytes))
        let messageCap = min(1_024, max(0, maxBytes))
        var reason = incoming.blockReason
        var message = incoming.blockReasonMessage
        if reason.utf8.count > reasonCap {
            reason = CaptureText.decodePrefix(reason.utf8.prefix(reasonCap))
            wasTruncated = true
        }
        if message.utf8.count > messageCap {
            message = CaptureText.decodePrefix(message.utf8.prefix(messageCap))
            wasTruncated = true
        }
        let remaining = max(0, maxBytes - (bytesUsed - previousCost))
        if reason.utf8.count + message.utf8.count > remaining {
            let allowedMessage = max(0, remaining - reason.utf8.count)
            if message.utf8.count > allowedMessage {
                message = CaptureText.decodePrefix(message.utf8.prefix(allowedMessage))
                wasTruncated = true
            }
        }
        let newCost = reason.utf8.count + message.utf8.count
        scalarBytesUsed = scalarBytesUsed - previousCost + newCost
        feedback = GeminiPromptFeedback(blockReason: reason, blockReasonMessage: message)
    }

    func buildJSONValue() -> JSONValue {
        GeminiDecodedChunk(
            parts: parts,
            finishReason: finishReason,
            finishMessage: finishMessage,
            promptFeedback: feedback,
            usageMetadata: hasUsage ? usage : nil,
            responseID: responseID,
            hasCandidate: true
        ).toGeminiJSONValue(grounding: grounding.toJSONValue())
    }

    private mutating func appendParts(_ incoming: [GeminiPartDecoded]) {
        for part in incoming {
            if MakerSuiteWireDecoder.canCoalesce(part, onto: parts.last, coalesceSignedTail: coalesceSignedTail),
               let text = part.text {
                let deltaCost = text.utf8.count + (part.thoughtSignature?.utf8.count ?? 0)
                if let maxBytes, bytesUsed + deltaCost > maxBytes {
                    wasTruncated = true
                    return
                }
                let index = parts.count - 1
                parts[index].text?.append(contentsOf: text)
                if let signature = part.thoughtSignature, !signature.isEmpty {
                    parts[index].thoughtSignature = signature
                }
                contentBytesUsed += deltaCost
            } else {
                let partCost = Self.estimatedByteCost(of: part)
                if (maxParts != nil && parts.count >= maxParts!) || (maxBytes != nil && bytesUsed + partCost > maxBytes!) {
                    wasTruncated = true
                    return
                }
                parts.append(part)
                contentBytesUsed += partCost
            }
        }
    }

    private static func estimatedByteCost(of part: GeminiPartDecoded) -> Int {
        var cost = 32
        if let text = part.text { cost += text.utf8.count }
        if let sig = part.thoughtSignature { cost += sig.utf8.count }
        if let inline = part.inlineData { cost += inline.mimeType.utf8.count + inline.data.utf8.count }
        if let file = part.fileData { cost += file.mimeType.utf8.count + file.fileUri.utf8.count }
        if let fc = part.functionCall {
            cost += (fc.id?.utf8.count ?? 0) + fc.name.utf8.count + estimatedJSONBytes(fc.args, limit: 1_048_576)
        }
        if let fr = part.functionResponse {
            cost += (fr.id?.utf8.count ?? 0) + fr.name.utf8.count + estimatedJSONBytes(fr.response, limit: 1_048_576)
        }
        if let code = part.executableCode { cost += code.language.utf8.count + code.code.utf8.count }
        if let res = part.codeExecutionResult { cost += res.outcome.utf8.count + res.output.utf8.count }
        return cost
    }

    static func estimatedJSONBytes(_ value: JSONValue, limit: Int, depth: Int = 0) -> Int {
        guard depth < 64 else { return limit }
        switch value {
        case .null: return 4
        case .bool: return 5
        case .int: return 12
        case .double: return 16
        case .string(let s): return s.utf8.count + 2
        case .array(let items):
            var total = 2
            for item in items {
                total += estimatedJSONBytes(item, limit: limit, depth: depth + 1) + 1
                if total >= limit { return limit }
            }
            return total
        case .object(let dict):
            var total = 2
            for (k, v) in dict {
                total += k.utf8.count + 4 + estimatedJSONBytes(v, limit: limit, depth: depth + 1)
                if total >= limit { return limit }
            }
            return total
        }
    }
}
