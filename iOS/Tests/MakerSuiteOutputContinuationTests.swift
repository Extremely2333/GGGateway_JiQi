import Foundation
import XCTest
@testable import GGGateway

final class MakerSuiteOutputContinuationTests: XCTestCase {
    func testEncodesCumulativeLimitsAndCopiesTheCheckpointIntoTheNextRequest() throws {
        var base = try request(maxOutputTokens: 70_000)
        base[4] = .string("original-proof")
        var plan = try XCTUnwrap(MakerSuiteOutputContinuation(totalLimit: 1_048_576, defaultLimit: 32_768, wire: base))
        let first = plan.encodeRound(in: base)
        XCTAssertEqual(first[3][3], .int(32_768))
        XCTAssertEqual(first[3][45], .int(1))
        XCTAssertEqual(first[10], .null)
        XCTAssertNil(JSONValue.array(first)[16])

        try plan.advance(with: "YWJj", usage: nil)
        let second = plan.encodeRound(in: base)
        XCTAssertEqual(second[3][3], .int(65_536))
        XCTAssertEqual(second[4], .string("original-proof"))
        XCTAssertEqual(second[16], .string("YWJj"))

        try plan.advance(with: "ZGVm", usage: nil)
        XCTAssertEqual(plan.encodeRound(in: base)[3][3], .int(70_000))
        XCTAssertThrowsError(try plan.advance(with: "ZGVm", usage: nil))
    }

    func testContinuesFromTheWireAndPublishesOneCompletionWithCumulativeUsage() throws {
        let base = try request(maxOutputTokens: 65_536)
        var plan = try XCTUnwrap(MakerSuiteOutputContinuation(totalLimit: 1_048_576, defaultLimit: 32_768, wire: base))
        var first = MakerSuiteOutputContinuation.Round(plan)
        let firstFrames = try decode([
            frame(text: "第一段", token: "YWJj", responseID: "r1"),
            frame(finish: 22, usage: .array([.int(100), .int(32), .int(139), .int(4), .null, .null, .null, .int(2), .null, .int(5)]))
        ])
        var outgoing = try firstFrames.compactMap { try first.process($0) }
        XCTAssertTrue(outgoing.compactMap(\.finishReason).isEmpty)
        XCTAssertFalse(outgoing.contains { $0.toGeminiJSONValue().encodedString().contains("YWJj") })
        try plan.advance(with: XCTUnwrap(first.nextToken()), usage: first.usage)

        var second = MakerSuiteOutputContinuation.Round(plan, responseID: first.clientResponseID)
        let secondFrames = try decode([
            frame(text: "第二段", responseID: "r2"),
            frame(finish: 1, usage: .array([.int(133), .int(9), .int(152), .int(33), .null, .null, .null, .int(3), .null, .int(7)]))
        ])
        outgoing += try secondFrames.compactMap { try second.process($0) }
        XCTAssertNil(try second.nextToken())
        XCTAssertEqual(outgoing.compactMap(\.finishReason), ["STOP"])
        XCTAssertEqual(outgoing.flatMap(\.parts).compactMap(\.text), ["第一段", "第二段"])
        XCTAssertEqual(Set(outgoing.compactMap(\.responseID)), ["r1"])

        let merged = MakerSuiteWireDecoder.mergeChunks(outgoing)
        XCTAssertEqual(merged["usageMetadata"]?["promptTokenCount"], .int(100))
        XCTAssertEqual(merged["usageMetadata"]?["cachedContentTokenCount"], .int(4))
        XCTAssertEqual(merged["usageMetadata"]?["candidatesTokenCount"], .int(41))
        XCTAssertEqual(merged["usageMetadata"]?["thoughtsTokenCount"], .int(12))
        XCTAssertEqual(merged["usageMetadata"]?["toolUsePromptTokenCount"], .int(5))
        XCTAssertEqual(merged["usageMetadata"]?["totalTokenCount"], .int(158))
    }

    func testMaxTokensCanUseItsOwnOrALaterCheckpointBelowTheLimit() throws {
        let base = try request(maxOutputTokens: 40_000)
        var plan = try XCTUnwrap(MakerSuiteOutputContinuation(totalLimit: 1_048_576, defaultLimit: 32_768, wire: base))
        var earlierToken = MakerSuiteOutputContinuation.Round(plan)
        _ = try earlierToken.process(GeminiDecodedChunk(continuationToken: "YWJj"))
        XCTAssertNil(try earlierToken.process(GeminiDecodedChunk(finishReason: "MAX_TOKENS", hasCandidate: true)))
        XCTAssertNil(try earlierToken.nextToken())
        XCTAssertEqual(earlierToken.finalChunk()?.finishReason, "MAX_TOKENS")

        var lateToken = MakerSuiteOutputContinuation.Round(plan)
        for chunk in try decode([frame(finish: 2), frame(token: "YWJj")]) {
            XCTAssertNil(try lateToken.process(chunk))
        }
        XCTAssertEqual(try lateToken.nextToken(), "YWJj")
        XCTAssertNil(lateToken.finalChunk())

        var first = MakerSuiteOutputContinuation.Round(plan)
        let capped = GeminiDecodedChunk(finishReason: "MAX_TOKENS", hasCandidate: true, continuationToken: "YWJj")
        XCTAssertNil(try first.process(capped))
        try plan.advance(with: XCTUnwrap(first.nextToken()), usage: nil)
        var last = MakerSuiteOutputContinuation.Round(plan)
        XCTAssertEqual(try last.process(capped)?.finishReason, "MAX_TOKENS")
        XCTAssertNil(try last.nextToken())
    }

    func testMissingCheckpointIsAnErrorAndDoesNotSendAFalseFinish() throws {
        let plan = MakerSuiteOutputContinuation(totalLimit: 1_048_576, defaultLimit: 32_768, wire: try request(maxOutputTokens: nil))
        var round = MakerSuiteOutputContinuation.Round(plan)
        let chunk = GeminiDecodedChunk(finishReason: "CONTINUATION", hasCandidate: true)
        XCTAssertNil(try round.process(chunk))
        XCTAssertThrowsError(try round.nextToken())
        var unsupported = MakerSuiteOutputContinuation.Round(nil)
        XCTAssertThrowsError(try unsupported.process(chunk))
    }

    func testLateContinuationCheckpointAndFinalUsageStayInOneOpenAIStream() throws {
        var plan = try XCTUnwrap(MakerSuiteOutputContinuation(totalLimit: 65_536, defaultLimit: 65_536, wire: []))
        let converter = APIConverters.OpenAIStreamConverter(
            requestedModel: "neon", upstreamModel: "gemini-4-neon", includeGrounding: true
        )
        var first = MakerSuiteOutputContinuation.Round(plan)
        let firstFrames = try decode([
            frame(text: "first"),
            frame(finish: 22, usage: .array([.int(10), .int(2), .int(12), .int(3)])),
            frame(token: "YWJj")
        ])
        let deltas = try firstFrames.compactMap { try first.process($0).flatMap(converter.convert) }
        XCTAssertEqual(deltas.count, 1)
        XCTAssertEqual(deltas.first?["usage"], .null)
        XCTAssertNil(converter.trailingUsageChunkIfNeeded())
        try plan.advance(with: XCTUnwrap(first.nextToken()), usage: first.usage)

        var second = MakerSuiteOutputContinuation.Round(plan)
        let secondFrames = try decode([
            frame(text: "second"), frame(finish: 1),
            frame(usage: .array([.int(99), .int(4), .int(103)]))
        ])
        let continued = try secondFrames.compactMap { try second.process($0).flatMap(converter.convert) }
        XCTAssertEqual(continued.count, 1)
        XCTAssertEqual(continued.first?["choices"]?[0]?["delta"]?["content"], .string("second"))
        XCTAssertEqual(converter.finish()?["choices"]?[0]?["finish_reason"], .string("stop"))
        let usage = converter.trailingUsageChunkIfNeeded()
        XCTAssertEqual(usage?["choices"], .array([]))
        XCTAssertEqual(usage?["usage"]?["prompt_tokens"], .int(10))
        XCTAssertEqual(usage?["usage"]?["completion_tokens"], .int(6))
        XCTAssertNil(converter.trailingUsageChunkIfNeeded())
    }

    func testShortWireAndExcessiveContinuationRounds() throws {
        var plan = try XCTUnwrap(MakerSuiteOutputContinuation(totalLimit: 1_048_576, defaultLimit: 90_000, wire: []))
        let coded = JSONValue.array(plan.encodeRound(in: []))
        XCTAssertEqual(coded[3]?[3], .int(32_768))
        XCTAssertEqual(coded[10], .null)
        for round in 1..<64 {
            try plan.advance(with: "token-\(round)", usage: nil)
        }
        XCTAssertThrowsError(try plan.advance(with: "last", usage: nil)) { error in
            guard case MakerSuiteOutputContinuation.ContinuationError.roundLimit = error else {
                return XCTFail("Expected the round limit, received \(error)")
            }
        }
    }

    private func request(maxOutputTokens: Int64?) throws -> [JSONValue] {
        var body: [String: JSONValue] = [
            "contents": .array([.object(["role": .string("user"), "parts": .array([.object(["text": .string("Hello")])])])])
        ]
        if let maxOutputTokens { body["generationConfig"] = .object(["maxOutputTokens": .int(maxOutputTokens)]) }
        return try MakerSuiteWireEncoder.encodeRequest(.object(body), upstreamModel: "gemini-4-carbon")
    }

    private func frame(text: String? = nil, finish: Int64? = nil, token: String? = nil, usage: JSONValue = .null, responseID: String? = nil) -> JSONValue {
        var candidate = Array(repeating: JSONValue.null, count: 9)
        if let text { candidate[0] = .array([.array([.array([.null, .string(text)])]), .string("model")]) }
        candidate[1] = finish.map(JSONValue.int) ?? .null
        candidate[8] = token.map(JSONValue.string) ?? .null
        return .array([.array([.array(candidate)]), .null, usage, .null, .null, .null, .null, responseID.map(JSONValue.string) ?? .null])
    }

    private func decode(_ frames: [JSONValue]) throws -> [GeminiDecodedChunk] {
        let decoder = WireStreamDecoder()
        let data = try JSONValue.array([.array(frames)]).encodedData()
        let chunks = try stride(from: 0, to: data.count, by: 7).flatMap { offset in
            try decoder.feed(data.subdata(in: offset..<min(offset + 7, data.count)))
        }
        try decoder.finish()
        return chunks
    }
}
