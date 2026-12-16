import Foundation

struct MakerSuiteOutputContinuation {
    private static let roundSize: Int64 = 32_768
    private static let maxRounds = 64

    let totalLimit: Int64
    private(set) var roundLimit: Int64
    private(set) var roundNumber = 1
    private(set) var token: String?
    private(set) var previousUsage: GeminiUsageMetadata?
    private var sentTokenLimits: [String: Int64] = [:]

    init?(totalLimit: Int64?, defaultLimit: Int64?, wire: [JSONValue]) {
        guard let totalLimit, totalLimit > 0 else { return nil }
        let outputLimit = JSONValue.array(wire)[MakerSuiteWireEncoder.RequestSlot.config]?[MakerSuiteWireEncoder.ConfigSlot.maxTokens]
        let requestedLimit: Int64
        if let outputLimit, !outputLimit.isNull {
            guard let number = outputLimit.int64Value, number > 0 else { return nil }
            requestedLimit = number
        } else {
            requestedLimit = defaultLimit.flatMap { $0 > 0 ? $0 : nil } ?? Self.roundSize
        }
        self.totalLimit = min(totalLimit, requestedLimit)
        self.roundLimit = min(self.totalLimit, Self.roundSize)
    }

    func encodeRound(in originalWire: [JSONValue]) -> [JSONValue] {
        var wire = originalWire
        let requiredCount = MakerSuiteWireEncoder.RequestSlot.requestFlag + 1
        if wire.count < requiredCount {
            wire += Array(repeating: .null, count: requiredCount - wire.count)
        }
        var config = wire[MakerSuiteWireEncoder.RequestSlot.config].arrayValue ?? []
        let enableIndex = MakerSuiteWireEncoder.ConfigSlot.continueOutput
        if config.count <= enableIndex {
            config += Array(repeating: .null, count: enableIndex + 1 - config.count)
        }
        config[enableIndex] = .int(1)
        config[MakerSuiteWireEncoder.ConfigSlot.maxTokens] = .int(roundLimit)
        wire[MakerSuiteWireEncoder.RequestSlot.config] = .array(config)
        wire[MakerSuiteWireEncoder.RequestSlot.requestFlag] = .null
        if let token {
            let tokenIndex = MakerSuiteWireEncoder.RequestSlot.checkpoint
            if wire.count <= tokenIndex {
                wire += Array(repeating: .null, count: tokenIndex + 1 - wire.count)
            }
            wire[tokenIndex] = .string(token)
        }
        return wire
    }

    mutating func advance(with token: String, usage: GeminiUsageMetadata?) throws {
        guard roundNumber < Self.maxRounds else { throw ContinuationError.roundLimit }
        let nextLimit = roundLimit + min(Self.roundSize, totalLimit - roundLimit)
        // A repeated checkpoint at the same ceiling would replay the same request.
        guard sentTokenLimits[token] != nextLimit else { throw ContinuationError.repeatedToken }
        sentTokenLimits[token] = nextLimit
        self.token = token
        roundNumber += 1
        roundLimit = nextLimit
        if let usage { previousUsage = usage }
    }

    struct Round {
        private let continuation: MakerSuiteOutputContinuation?
        private var latestToken: String?
        private var requestedContinuation = false
        private var pendingLengthFinish: GeminiDecodedChunk?
        private var lengthCheckpoint: String?
        private var roundUsage: GeminiUsageMetadata?
        private var responseID: String?

        init(_ continuation: MakerSuiteOutputContinuation?, responseID: String? = nil) {
            self.continuation = continuation
            self.responseID = responseID
        }

        var clientResponseID: String? { responseID }

        var usage: GeminiUsageMetadata? {
            guard let roundUsage else { return continuation?.previousUsage }
            guard var previous = continuation?.previousUsage else { return roundUsage }
            // The Playground keeps the first round's input and cached counts.
            previous.candidatesTokenCount += roundUsage.candidatesTokenCount
            previous.thoughtsTokenCount += roundUsage.thoughtsTokenCount
            previous.toolUsePromptTokenCount += roundUsage.toolUsePromptTokenCount
            previous.totalTokenCount += roundUsage.candidatesTokenCount + roundUsage.thoughtsTokenCount + roundUsage.toolUsePromptTokenCount
            return previous
        }

        mutating func process(_ chunk: GeminiDecodedChunk) throws -> GeminiDecodedChunk? {
            var outgoing = chunk
            guard let continuation else {
                guard chunk.finishReason != "CONTINUATION" else { throw ContinuationError.unsupported }
                return chunk
            }
            if let token = chunk.continuationToken {
                latestToken = token
                if pendingLengthFinish != nil { lengthCheckpoint = token }
            }
            switch chunk.finishReason {
            case "CONTINUATION":
                requestedContinuation = true
                pendingLengthFinish = nil
            case "MAX_TOKENS" where continuation.roundLimit < continuation.totalLimit:
                if pendingLengthFinish == nil {
                    pendingLengthFinish = GeminiDecodedChunk(
                        finishReason: chunk.finishReason, finishMessage: chunk.finishMessage, hasCandidate: true
                    )
                    lengthCheckpoint = chunk.continuationToken
                }
            case .some:
                pendingLengthFinish = nil
                lengthCheckpoint = nil
            case .none:
                break
            }
            if requestedContinuation || pendingLengthFinish != nil {
                outgoing.finishReason = nil
                outgoing.finishMessage = nil
            }
            outgoing.continuationToken = nil
            outgoing.hasCandidate = !outgoing.parts.isEmpty || outgoing.finishReason != nil || outgoing.groundingMetadata != nil

            if let id = chunk.responseID {
                if responseID == nil { responseID = id }
                outgoing.responseID = responseID
            }
            if let reported = chunk.usageMetadata {
                var current = roundUsage ?? GeminiUsageMetadata()
                current.promptTokenCount = max(current.promptTokenCount, reported.promptTokenCount)
                current.cachedContentTokenCount = max(current.cachedContentTokenCount, reported.cachedContentTokenCount)
                current.candidatesTokenCount = max(current.candidatesTokenCount, reported.candidatesTokenCount)
                current.thoughtsTokenCount = max(current.thoughtsTokenCount, reported.thoughtsTokenCount)
                current.toolUsePromptTokenCount = max(current.toolUsePromptTokenCount, reported.toolUsePromptTokenCount)
                current.totalTokenCount = max(current.totalTokenCount, reported.totalTokenCount)
                roundUsage = current
                outgoing.usageMetadata = usage
            }
            guard outgoing.hasCandidate || outgoing.promptFeedback != nil || outgoing.usageMetadata != nil
                    || outgoing.responseID != nil else { return nil }
            return outgoing
        }

        func nextToken() throws -> String? {
            if requestedContinuation {
                guard let latestToken else { throw ContinuationError.missingToken }
                return latestToken
            }
            return pendingLengthFinish == nil ? nil : lengthCheckpoint
        }

        func finalChunk() -> GeminiDecodedChunk? {
            guard !requestedContinuation, lengthCheckpoint == nil, var finish = pendingLengthFinish else { return nil }
            finish.responseID = responseID
            return finish
        }
    }

    enum ContinuationError: LocalizedError {
        case unsupported
        case missingToken
        case repeatedToken
        case roundLimit

        var errorDescription: String? {
            switch self {
            case .unsupported: return "上游要求续写，但模型目录中没有续写能力。"
            case .missingToken: return "上游要求续写，但响应缺少续写 token。"
            case .repeatedToken: return "上游重复返回同一续写 token，生成无法继续推进。"
            case .roundLimit: return "长输出已达到续写轮数上限。"
            }
        }
    }
}
