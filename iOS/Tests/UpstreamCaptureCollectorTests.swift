import Foundation
import XCTest
@testable import GGGateway

final class UpstreamCaptureCollectorTests: XCTestCase {
    func testContinuationKeepsEarlierRequestsAndOriginalResponsesInOrder() {
        let capture = UpstreamCaptureCollector()
        capture.setWireBody("[\"first request\"]")
        capture.appendUpstreamData(Data("first original ".utf8))
        capture.appendUpstreamData(Data("response".utf8))
        capture.finishRound()

        capture.beginAttempt()
        capture.setWireBody("[\"second request\"]")
        capture.appendUpstreamData(Data("second original response".utf8))
        capture.finishRound()

        capture.beginAttempt()
        capture.setWireBody("[\"third request\"]")
        capture.appendUpstreamData(Data("third failure".utf8))

        let snapshot = capture.snapshot()
        XCTAssertEqual(snapshot.upstreamRounds?.map(\.number), [1, 2, 3])
        XCTAssertEqual(snapshot.upstreamRounds?.map(\.wireBody), [
            "[\"first request\"]", "[\"second request\"]", "[\"third request\"]"
        ])
        XCTAssertEqual(snapshot.upstreamRounds?.map(\.rawResponse), [
            "first original response", "second original response", "third failure"
        ])
    }

    func testRetryResetsOnlyTheCurrentRound() {
        let capture = UpstreamCaptureCollector()
        capture.setWireBody("round one")
        capture.appendUpstreamData(Data("first reply".utf8))
        capture.finishRound()

        capture.beginAttempt()
        capture.setWireBody("discarded retry")
        capture.appendUpstreamData(Data("temporary failure".utf8))
        capture.beginAttempt()
        XCTAssertEqual(capture.snapshot().upstreamRounds?.count, 1)
        capture.setWireBody("round two")
        capture.appendUpstreamData(Data("second reply".utf8))

        let snapshot = capture.snapshot()
        XCTAssertEqual(snapshot.upstreamRounds?.map(\.rawResponse), ["first reply", "second reply"])
        XCTAssertEqual(snapshot.wireBody, "round two")
    }

    func testTruncationAppliesSeparatelyToEachRoundAndKeepsTheUTF8Prefix() {
        let capture = UpstreamCaptureCollector(maxRawBytes: 6)
        capture.appendUpstreamData(Data("abc文字".utf8))
        capture.finishRound()
        capture.appendUpstreamData(Data("next".utf8))

        let snapshots = capture.snapshot().upstreamRounds
        XCTAssertTrue(snapshots?.first?.rawResponse.hasPrefix("abc文") == true)
        XCTAssertTrue(snapshots?.first?.rawResponse.contains("已截断") == true)
        XCTAssertEqual(snapshots?.last?.rawResponse, "next")
    }

    func testResponseTruncationRemovesPartialScalarsAndKeepsTheRequestWhole() {
        let capture = UpstreamCaptureCollector(maxRawBytes: 8)
        let sample = "A中文🙂尾"
        capture.setWireBody(sample)
        let data = Data(sample.utf8)
        capture.appendUpstreamData(Data(data.prefix(5)))
        capture.appendUpstreamData(Data(data.dropFirst(5)))

        let snapshot = capture.snapshot()
        XCTAssertEqual(snapshot.wireBody, sample)
        XCTAssertEqual(snapshot.upstreamRawResponse, "A中文\n\n[内容过长，已截断]")
        XCTAssertFalse(snapshot.upstreamRawResponse.contains("\u{FFFD}"))
    }

    func testCaptureLimitPreservesFirstRoundsAndLatestRoundNumber() {
        let capture = UpstreamCaptureCollector(maxStoredRounds: 3)
        for round in 1...5 {
            capture.setWireBody("Round \(round)")
            capture.appendUpstreamData(Data("Response \(round)".utf8))
            capture.finishRound()
        }
        XCTAssertEqual(capture.snapshot().upstreamRounds?.map(\.number), [1, 2, 5])
        capture.setWireBody("Round 6")
        capture.appendUpstreamData(Data("Response 6".utf8))
        let snapshot = capture.snapshot()
        XCTAssertEqual(snapshot.upstreamRounds?.map(\.number), [1, 2, 6])
        XCTAssertEqual(snapshot.upstreamRawResponse, "Response 6")
    }

    func testAggregateByteBudgetKeepsEarlierAndLatestContinuationData() {
        let totalLimit = 600
        let capture = UpstreamCaptureCollector(maxRawBytes: 1_024, maxTotalResponseBytes: totalLimit)
        let fill = String(repeating: "中🙂", count: 100)
        for number in 1...20 {
            capture.setWireBody("request \(number) \(fill)")
            capture.appendUpstreamData(Data("response \(number) \(fill)".utf8))
            if number < 20 { capture.finishRound() }
        }
        let active = capture.snapshot().upstreamRounds ?? []
        XCTAssertEqual(active.map(\.number), [1, 20])
        XCTAssertLessThanOrEqual(active.reduce(0) { $0 + $1.rawResponse.utf8.count }, totalLimit)
        XCTAssertTrue(active.last?.rawResponse.hasPrefix("response 20") == true)
        XCTAssertTrue(active.last?.rawResponse.contains("已截断") == true)

        capture.beginAttempt()
        let completed = capture.snapshot().upstreamRounds ?? []
        XCTAssertEqual(completed.map(\.number), [1, 19])
        XCTAssertLessThanOrEqual(completed.reduce(0) { $0 + $1.rawResponse.utf8.count }, totalLimit)
    }

    func testLargeContinuationRequestsKeepTheFirstAndLatestBodyAndEachResponse() {
        let capture = UpstreamCaptureCollector()
        let image = String(repeating: "/9j/", count: 1_000_000)
        let requests = (1...3).map { "[\($0),\"\(image)\"]" }
        for (index, request) in requests.enumerated() {
            capture.setWireBody(request)
            capture.appendUpstreamData(Data("Response \(index + 1)".utf8))
            if index < requests.count - 1 { capture.finishRound() }
        }

        let snapshot = capture.snapshot()
        XCTAssertEqual(snapshot.wireBody, requests[2])
        XCTAssertEqual(snapshot.upstreamRounds?.map(\.wireBody), [requests[0], "", requests[2]])
        XCTAssertEqual(snapshot.upstreamRounds?.map(\.rawResponse), ["Response 1", "Response 2", "Response 3"])
    }

    func testSingleRoundKeepsTheOriginalCaptureFormat() {
        let capture = UpstreamCaptureCollector()
        capture.setWireBody("request")
        capture.appendUpstreamData(Data("response".utf8))

        let snapshot = capture.snapshot()
        XCTAssertNil(snapshot.upstreamRounds)
        XCTAssertEqual(snapshot.wireBody, "request")
        XCTAssertEqual(snapshot.upstreamRawResponse, "response")
    }
}
