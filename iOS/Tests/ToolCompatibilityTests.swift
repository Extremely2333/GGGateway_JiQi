import Foundation
import XCTest
@testable import GGGateway

final class ToolCompatibilityTests: XCTestCase {
    private let model = "pg-gemini-3.8-flash"

    func testGeminiNeonEncodesXHigh() throws {
        let messages: JSONValue = .array([.object(["role": .string("user"), "content": .string("Think")])])
        let requests: [(String, JSONValue)] = [
            ("pg-gemini-4-neon-xhigh", .object(["messages": messages])),
            ("gemini-4-neon", .object(["messages": messages, "reasoning_effort": .string("xhigh")]))
        ]

        for (name, request) in requests {
            let spec = try XCTUnwrap(PlaygroundModelCatalog.resolve(name))
            let gemini = try APIConverters.openAIToGeminiRequest(request, spec: spec)
            XCTAssertEqual(gemini["generationConfig"]?["thinkingConfig"]?["thinkingLevel"], .string("XHIGH"))
            let wire = try MakerSuiteWireEncoder.encodeRequest(gemini, upstreamModel: spec.upstreamModel)
            XCTAssertEqual(wire[MakerSuiteWireEncoder.RequestSlot.model], .string("models/gemini-4-neon"))
            XCTAssertEqual(wire[MakerSuiteWireEncoder.RequestSlot.config][MakerSuiteWireEncoder.ConfigSlot.thinking]?[3], .int(6))
        }
    }

    func testOpenAIStreamRemembersToolCallUntilSeparateStopFrame() throws {
        let converter = APIConverters.OpenAIStreamConverter(requestedModel: model, upstreamModel: "gemini-3.8-flash")
        let call = GeminiPartDecoded(functionCall: (id: "call_1", name: "lookup", args: .object([:])))
        let first = converter.convert(GeminiDecodedChunk(parts: [call], hasCandidate: true))
        let last = converter.convert(GeminiDecodedChunk(finishReason: "STOP", hasCandidate: true))

        XCTAssertEqual(first?["choices"]?[0]?["delta"]?["tool_calls"]?[0]?["id"], .string("call_1"))
        XCTAssertNil(last)
        XCTAssertEqual(converter.finish()?["choices"]?[0]?["finish_reason"], .string("tool_calls"))
    }

    func testOpenAIExplicitlyEnablesSearchAndKeepsLegacyTool() throws {
        let spec = try XCTUnwrap(PlaygroundModelCatalog.resolve(model))
        let messages: JSONValue = .array([.object(["role": .string("user"), "content": .string("Search")])])
        let plain = try APIConverters.openAIToGeminiRequest(.object(["messages": messages]), spec: spec)
        XCTAssertNil(plain["tools"])

        let search = try APIConverters.openAIToGeminiRequest(.object([
            "messages": messages,
            "web_search_options": .object([:])
        ]), spec: spec)
        let searchTool: JSONValue = .object(["googleSearch": .object([:])])
        XCTAssertEqual(search["tools"], .array([searchTool]))

        let both = try APIConverters.openAIToGeminiRequest(.object([
            "messages": messages,
            "web_search_options": .object([:]),
            "tools": .array([.object(["type": .string("google_search")])])
        ]), spec: spec)
        XCTAssertEqual(both["tools"], .array([searchTool]))
    }

    func testURLContextUsesTheEighthToolField() throws {
        let wire = try MakerSuiteWireEncoder.encodeRequest(.object([
            "contents": .array([.object([
                "role": .string("user"),
                "parts": .array([.object(["text": .string("Read this page")])])
            ])]),
            "tools": .array([.object(["urlContext": .object([:])])])
        ]), upstreamModel: "gemini-3.8-flash")
        let tool = JSONValue.array(wire)[MakerSuiteWireEncoder.RequestSlot.tools]?[0]

        XCTAssertEqual(tool?.arrayValue?.count, 8)
        XCTAssertEqual(tool?[7], .array([]))
    }

    func testSelectedGroundingSurvivesLateFramesAndUsesVisibleTextOffsets() throws {
        let decoder = WireStreamDecoder()
        var signedTail = Array(repeating: JSONValue.null, count: MakerSuiteWireEncoder.PartSlot.thoughtSignature + 1)
        signedTail[1] = .string("🙂发布")
        signedTail[MakerSuiteWireEncoder.PartSlot.thoughtSignature] = .string("tail-signature")
        let frames: [JSONValue] = [
            frame(parts: [.array([.bool(true), .string("思考中")]), .array([.null, .string("你")])]),
            frame(parts: [.array([.null, .string("好")]), .array(signedTail)]),
            frame(finish: 1),
            frame(generation: 2, grounding: grounding(path: "other", text: "🙂", start: 6, end: 10)),
            frame(grounding: grounding(path: "emoji", text: "🙂", start: 6, end: 10)),
            frame(grounding: grounding(path: "release", text: "发布", start: 10, end: 16))
        ]
        let data = try JSONValue.array([.array(frames)]).encodedData()
        let chunks = try decoder.feed(data)
        try decoder.finish()

        let metadataOnly = chunks.compactMap(\.groundingMetadata)
        XCTAssertEqual(metadataOnly.count, 2)
        XCTAssertNotNil(chunks.last?.toGeminiJSONValue()["candidates"]?[0]?["groundingMetadata"])
        let native = MakerSuiteWireDecoder.mergeChunks(chunks)
        XCTAssertEqual(native["candidates"]?[0]?["content"]?["parts"]?[1]?["text"], .string("你好"))
        XCTAssertEqual(native["candidates"]?[0]?["content"]?["parts"]?[2]?["thoughtSignature"], .string("tail-signature"))
        let merged = MakerSuiteWireDecoder.mergeChunks(chunks, coalesceSignedTail: true)
        let gemini = merged["candidates"]?[0]
        XCTAssertEqual(gemini?["content"]?["parts"]?[1]?["text"], .string("你好🙂发布"))
        let metadata = gemini?["groundingMetadata"]
        XCTAssertEqual(metadata?["webSearchQueries"], .array([.string("example query")]))
        XCTAssertEqual(metadata?["groundingChunks"]?.arrayValue?.count, 2)
        XCTAssertEqual(metadata?["groundingSupports"]?[1]?["groundingChunkIndices"], .array([.int(1)]))

        let expected: JSONValue = .array([
            annotation(path: "emoji", start: 2, end: 3),
            annotation(path: "release", start: 3, end: 5)
        ])
        let chat = APIConverters.openAINonStreamResponse(
            from: merged, requestedModel: model, upstreamModel: "gemini-3.8-flash"
        )
        XCTAssertEqual(chat["choices"]?[0]?["message"]?["annotations"], expected)

        let converter = APIConverters.OpenAIStreamConverter(
            requestedModel: model, upstreamModel: "gemini-3.8-flash", includeGrounding: true
        )
        let deltas = chunks.compactMap { converter.convert($0) }
        XCTAssertTrue(deltas.allSatisfy { $0["choices"]?[0]?["finish_reason"]?.isNull == true })
        let tail = converter.finish()
        XCTAssertEqual(tail?["choices"]?[0]?["delta"]?["annotations"], expected)
        XCTAssertEqual(tail?["choices"]?[0]?["finish_reason"], .string("stop"))
    }

    func testGroundingSupportsCanReferToAnEarlierFrameSourceSlot() throws {
        let source: JSONValue = .array([.array([.string("https://example.com/older"), .string("older")])])
        let sourceOnly: JSONValue = .array([.null, .array([.null, source])])
        let segment: JSONValue = .array([.int(0), .int(0), .int(5), .string("Hello")])
        let support: JSONValue = .array([segment, .array([.int(1)]), .array([.double(0.75)])])
        let supportOnly: JSONValue = .array([.null, .null, .array([support])])
        let frames = [
            frame(parts: [.array([.null, .string("Hello")])]),
            frame(grounding: sourceOnly),
            frame(grounding: supportOnly),
            frame(finish: 1)
        ]
        let decoder = WireStreamDecoder()
        let chunks = try decoder.feed(JSONValue.array([.array(frames)]).encodedData())
        try decoder.finish()
        XCTAssertEqual(chunks.compactMap(\.groundingMetadata).count, 2)

        let merged = MakerSuiteWireDecoder.mergeChunks(chunks, coalesceSignedTail: true)
        let ground = merged["candidates"]?[0]?["groundingMetadata"]
        XCTAssertEqual(ground?["groundingSupports"]?[0]?["groundingChunkIndices"], .array([.int(0)]))
        XCTAssertEqual(ground?["groundingSupports"]?[0]?["confidenceScores"], .array([.double(0.75)]))

        let converter = APIConverters.OpenAIStreamConverter(
            requestedModel: model, upstreamModel: "gemini-3.8-flash", includeGrounding: true
        )
        for chunk in chunks { _ = converter.convert(chunk) }
        XCTAssertEqual(converter.finish()?["choices"]?[0]?["delta"]?["annotations"], .array([annotation(path: "older", start: 0, end: 5)]))

        var streamGrounding = GeminiGroundingMetadata()
        let updates = chunks.compactMap(\.groundingMetadata).compactMap { streamGrounding.streamDelta(merging: $0) }
        XCTAssertEqual(updates.count, 2)
        XCTAssertEqual(updates.first?["groundingChunks"]?.arrayValue?.count, 1)
        XCTAssertEqual(updates.last?["groundingSupports"]?[0]?["groundingChunkIndices"], .array([.int(0)]))
    }

    func testNativeGroundingEmitsDelayedAndLocalSupportsWithCumulativeIndices() throws {
        let first = try XCTUnwrap(GeminiGroundingMetadata(wire: grounding(path: "first", text: "A", start: 0, end: 1)))
        let local = try XCTUnwrap(GeminiGroundingMetadata(wire: grounding(path: "second", text: "B", start: 1, end: 2)))
        let futureSupport = try XCTUnwrap(GeminiGroundingMetadata(wire: .array([
            .null, .null, .array([.array([.array([.int(1), .int(1), .int(2), .string("B")]), .array([.int(1)])])])
        ])))
        var grounding = GeminiGroundingMetadata()
        let initial = grounding.streamDelta(merging: first)
        XCTAssertEqual(initial?["webSearchQueries"], .array([.string("example query")]))
        XCTAssertNil(grounding.streamDelta(merging: futureSupport))
        let combined = grounding.streamDelta(merging: local)
        XCTAssertEqual(combined?["groundingChunks"]?[0]?["web"]?["title"], .string("second"))
        XCTAssertEqual(combined?["groundingSupports"]?.arrayValue?.count, 1)
        XCTAssertEqual(combined?["groundingSupports"]?[0]?["groundingChunkIndices"], .array([.int(1)]))
        XCTAssertNil(combined?["webSearchQueries"])
        XCTAssertNil(grounding.streamDelta(merging: local))

        let queries = try XCTUnwrap(GeminiGroundingMetadata(wire: .array([
            .null, .null, .null, .null, .array([.string("example query"), .string("new query")])
        ])))
        XCTAssertEqual(grounding.streamDelta(merging: queries)?["webSearchQueries"], .array([.string("new query")]))
    }

    func testUnresolvedGroundingDoesNotCreateAnEmptyCandidate() throws {
        let metadata = try XCTUnwrap(GeminiGroundingMetadata(wire: .array([
            .null, .null, .array([.array([.null, .array([.int(9)])])])
        ])))
        XCTAssertNil(metadata.toJSONValue())
        XCTAssertNotNil(metadata.toJSONValue(keepingWireIndices: true))

        var chunk = GeminiDecodedChunk(groundingMetadata: metadata, hasCandidate: true)
        var grounding = GeminiGroundingMetadata()
        let unresolved = grounding.streamDelta(merging: metadata)
        XCTAssertNil(unresolved)
        XCTAssertEqual(chunk.toGeminiJSONValue(grounding: unresolved), .object([:]))
        XCTAssertEqual(MakerSuiteWireDecoder.mergeChunks([chunk]), .object([:]))

        chunk.usageMetadata = GeminiUsageMetadata(totalTokenCount: 12)
        chunk.responseID = "response"
        for response in [chunk.toGeminiJSONValue(grounding: unresolved), MakerSuiteWireDecoder.mergeChunks([chunk])] {
            XCTAssertNil(response["candidates"])
            XCTAssertEqual(response["usageMetadata"]?["totalTokenCount"], .int(12))
            XCTAssertEqual(response["responseId"], .string("response"))
        }
    }

    private func frame(
        generation: Int64 = 1,
        parts: [JSONValue] = [],
        finish: Int64? = nil,
        grounding: JSONValue = .null
    ) -> JSONValue {
        let content: JSONValue = parts.isEmpty ? .null : .array([.array(parts), .string("model")])
        let candidate: JSONValue = .array([
            content, finish.map(JSONValue.int) ?? .null, .null, .null, .null, .null, .null, grounding
        ])
        return .array([.array([candidate]), .null, .null, .null, .array([.string("label"), .int(generation)])])
    }

    private func grounding(path: String, text: String, start: Int64, end: Int64) -> JSONValue {
        let web: JSONValue = .array([.string("https://example.com/\(path)"), .string(path)])
        let segment: JSONValue = .array([.int(1), .int(start), .int(end), .string(text)])
        return .array([
            .null, .array([.array([web])]), .array([.array([segment, .array([.int(0)])])]), .null,
            .array([.string("example query")])
        ])
    }

    private func annotation(path: String, start: Int64, end: Int64) -> JSONValue {
        .object([
            "type": .string("url_citation"),
            "url_citation": .object([
                "url": .string("https://example.com/\(path)"), "title": .string(path),
                "start_index": .int(start), "end_index": .int(end)
            ])
        ])
    }
}
