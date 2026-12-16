import XCTest
@testable import GGGateway

final class RequestReplayStoreTests: XCTestCase {
    private func makeEntry(
        id: String = "cap-1",
        category: RawCaptureCategory = .chat,
        method: String = "POST",
        protocolKind: APIProtocolKind = .openAI,
        stream: Bool = false,
        httpStatus: Int = 200,
        clientRawResponse: String,
        errorMessage: String? = nil
    ) -> RawCaptureEntry {
        RawCaptureEntry(
            id: id,
            invocationID: "inv-1",
            createdAt: Date(),
            category: category,
            method: method,
            clientPath: "/v1/chat/completions",
            protocolKind: protocolKind.rawValue,
            model: "pg-gemini-3-flash-preview",
            accountLabel: "账号 1",
            stream: stream,
            httpStatus: httpStatus,
            durationMs: 250,
            clientRequestHeaders: "",
            clientRequestBody: "{}",
            upstreamWireBody: "",
            upstreamRawResponse: "",
            upstreamRounds: nil,
            upstreamChunks: [],
            upstreamMergedResponse: "",
            clientRawResponse: clientRawResponse,
            clientChunks: [],
            clientMergedResponse: clientRawResponse,
            errorMessage: errorMessage,
            byteSize: clientRawResponse.utf8.count
        )
    }

    func testArmAndConsumeOpenAISyncReplay() {
        let store = RequestReplayStore()
        let entry = makeEntry(clientRawResponse: "{\"id\":\"chatcmpl-1\",\"choices\":[]}")
        XCTAssertNil(store.arm(entry: entry))

        // Protocol/delivery mismatch should not consume.
        XCTAssertNil(store.consume(protocolKind: .gemini, delivery: .sync))
        XCTAssertNil(store.consume(protocolKind: .openAI, delivery: .sse))

        // Exact match consumes once and clears.
        let consumed = store.consume(protocolKind: .openAI, delivery: .sync)
        XCTAssertEqual(consumed, "{\"id\":\"chatcmpl-1\",\"choices\":[]}")
        XCTAssertNil(store.consume(protocolKind: .openAI, delivery: .sync))
    }

    func testArmRejectsIncompleteOrTruncatedResponses() {
        let store = RequestReplayStore()

        let non200 = makeEntry(httpStatus: 500, clientRawResponse: "{\"error\":{}}")
        XCTAssertNotNil(store.arm(entry: non200))

        let truncated = makeEntry(clientRawResponse: "{\"id\":\"1\"}" + CaptureText.truncationNotice)
        XCTAssertNotNil(store.arm(entry: truncated))

        let incompleteSSE = makeEntry(stream: true, clientRawResponse: "data: {\"id\":\"1\"}\n\n")
        XCTAssertNotNil(store.arm(entry: incompleteSSE))

        let validSSE = makeEntry(stream: true, clientRawResponse: "data: {\"id\":\"1\"}\n\ndata: [DONE]\n\n")
        XCTAssertNil(store.arm(entry: validSSE))
        XCTAssertEqual(store.consume(protocolKind: .openAI, delivery: .sse), validSSE.clientRawResponse)
    }
}
