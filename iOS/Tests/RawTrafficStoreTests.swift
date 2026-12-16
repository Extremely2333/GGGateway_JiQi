import Foundation
import XCTest
@testable import GGGateway

final class RawTrafficStoreTests: XCTestCase {
    func testResponseModesSkipADuplicateMergeAndSingleFragment() {
        let body = #"{"status":200}"#
        let response = CapturedResponse(merged: body, chunks: [body, CaptureText.truncationNotice], raw: body)
        XCTAssertEqual(response.modes, [.raw])
        XCTAssertEqual(response.mode(preferred: .merged), .raw)
        XCTAssertEqual(response.text(for: .raw, round: 1), body)

        let noBody = CapturedResponse(merged: "", chunks: [body], raw: "")
        XCTAssertEqual(noBody.modes, [.fragments])
        XCTAssertEqual(noBody.fragments, [body])
    }

    func testResponseModesPreserveDistinctFragmentsAndRawRounds() {
        let response = CapturedResponse(
            merged: #"{"text":"AB"}"#, chunks: [#"{"text":"A"}"#, #"{"text":"B"}"#, CaptureText.truncationNotice], raw: "",
            rounds: [
                RawCaptureUpstreamRound(number: 1, wireBody: "first request", rawResponse: "first response"),
                RawCaptureUpstreamRound(number: 2, wireBody: "second request", rawResponse: "second response")
            ]
        )
        XCTAssertEqual(response.modes, [.merged, .fragments, .raw])
        XCTAssertEqual(response.fragments.count, 2)
        XCTAssertTrue(response.hasTruncatedFragments)
        XCTAssertEqual(response.text(for: .raw, round: 2), "second response")
        XCTAssertTrue(response.text(for: .fragments, round: 1).contains("# 分片 2"))

        let interrupted = CapturedResponse(merged: "", chunks: response.fragments, raw: "data: error")
        XCTAssertEqual(interrupted.modes, [.fragments, .raw])
        XCTAssertEqual(interrupted.mode(preferred: .merged), .raw)
    }

    func testCaptureSyntaxHighlightsSSEAndJSONWithoutChangingText() {
        let source = "event: response\n" + #"data: {"text":"你好🌿 \"true\"","value":-1.25e+3,"ok":false,"items":[null,100]}"#
        let runs = CaptureSyntax.runs(in: source)
        XCTAssertEqual(runs.map(\.text).joined(), source)
        let colored = runs.filter { $0.kind != nil }
        XCTAssertEqual(colored.map(\.text), [
            "event:", "data:", #""text""#, #""你好🌿 \"true\"""#, #""value""#, "-1.25e+3", #""ok""#, "false", #""items""#, "null", "100"
        ])
        XCTAssertEqual(colored.compactMap(\.kind), [.marker, .marker, .key, .string, .key, .scalar, .key, .scalar, .key, .scalar, .scalar])
    }

    func testOversizedSavePreservesPriorCaptureAndItsIndex() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let store = RawTrafficStore(directory: directory, maxStorageMB: 1, retentionHours: 24)
        store.saveCapture(
            category: .chat, method: "POST", clientPath: "/v1/chat/completions", protocolKind: .openAI,
            model: "test", stream: false, httpStatus: 200, durationMs: 10,
            clientRequestBody: "", clientRawResponse: "first", errorMessage: nil
        )
        _ = await store.loadEntry(id: "flush")
        let files = try FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)
        let file = try XCTUnwrap(files.first { $0.pathExtension == "json" })
        let sidecar = file.deletingPathExtension().appendingPathExtension("summary")
        XCTAssertTrue(FileManager.default.fileExists(atPath: sidecar.path))
        #if os(iOS)
        XCTAssertEqual(try directory.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup, true)
        #if !targetEnvironment(simulator)
        for url in [file, sidecar] {
            let attributes = try FileManager.default.attributesOfItem(atPath: url.path)
            XCTAssertEqual(attributes[.protectionKey] as? String, FileProtectionType.completeUntilFirstUserAuthentication.rawValue)
        }
        #endif
        #endif

        let oversized = String(repeating: "日", count: 400_000)
        store.saveCapture(
            category: .chat, method: "POST", clientPath: "/v1/chat/completions", protocolKind: .openAI,
            model: "test", stream: true, httpStatus: 200, durationMs: 10,
            clientRequestBody: oversized, clientRawResponse: oversized, clientMergedResponse: oversized, errorMessage: nil
        )
        let id = file.deletingPathExtension().lastPathComponent
        let saved = await store.loadEntry(id: id)
        XCTAssertEqual(saved?.clientRawResponse, "first")
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: directory.path).count, 2)

        // A previous version wrote only the JSON file.
        try FileManager.default.removeItem(at: sidecar)
        let reopened = RawTrafficStore(directory: directory, maxStorageMB: 1, retentionHours: 24)
        let migrated = await reopened.loadEntry(id: id)
        XCTAssertEqual(migrated?.clientRawResponse, "first")
        XCTAssertTrue(FileManager.default.fileExists(atPath: sidecar.path))
        await reopened.clearAll()
        XCTAssertTrue(try FileManager.default.contentsOfDirectory(atPath: directory.path).isEmpty)
    }

    func testCorruptCapturesAndOrphanedSummariesAreCleanedUp() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let broken = directory.appendingPathComponent("broken.json")
        let sidecar = directory.appendingPathComponent("broken.summary")
        let orphan = directory.appendingPathComponent("orphan.summary")
        for url in [broken, sidecar, orphan] {
            try Data("{".utf8).write(to: url)
        }

        let store = RawTrafficStore(directory: directory, maxStorageMB: 1, retentionHours: 24)
        let missing = await store.loadEntry(id: "broken")
        XCTAssertNil(missing)
        XCTAssertTrue(try FileManager.default.contentsOfDirectory(atPath: directory.path).isEmpty)

        store.saveCapture(
            category: .chat, method: "POST", clientPath: "/v1/chat/completions", protocolKind: .openAI,
            model: "test", stream: false, httpStatus: 200, durationMs: 10,
            clientRequestBody: "", clientRawResponse: "body", errorMessage: nil
        )
        _ = await store.loadEntry(id: "flush")
        let file = try XCTUnwrap(FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil).first { $0.pathExtension == "json" })
        let id = file.deletingPathExtension().lastPathComponent
        let size = try Data(contentsOf: file).count
        try Data(repeating: 0x7B, count: size).write(to: file, options: .atomic)
        let corrupt = await store.loadEntryData(id: id)
        XCTAssertNil(corrupt)
        XCTAssertTrue(try FileManager.default.contentsOfDirectory(atPath: directory.path).isEmpty)

        try Data("{}".utf8).write(to: orphan)
        await store.clearAll()
        XCTAssertFalse(FileManager.default.fileExists(atPath: orphan.path))
    }

    func testLargeRequestBodiesStayCompleteWhenSaved() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let collector = UpstreamCaptureCollector()
        let image = String(repeating: "/9j/", count: 180_000)
        let clientBody = "{\"contents\":[{\"parts\":[{\"inlineData\":{\"mimeType\":\"image/jpeg\",\"data\":\"\(image)\"}},{\"text\":\"图里的文字\"}]}]}"
        let wire = "[[\"image/jpeg\",\"\(image)\"],\"图里的文字\"]"
        collector.setWireBody(wire)
        collector.appendUpstreamData(Data("first response".utf8))
        collector.finishRound()
        collector.setWireBody(wire)
        let response = String(repeating: "é", count: CaptureText.fieldByteLimit / 2) + "🙂"
        collector.appendUpstreamData(Data(response.utf8))
        let snapshot = collector.snapshot()
        let store = RawTrafficStore(directory: directory, maxStorageMB: 5, retentionHours: 24)
        store.saveCapture(
            invocationID: "sample-invocation",
            category: .chat, method: "POST", clientPath: "/v1/chat/completions", protocolKind: .openAI,
            model: "test", stream: true, httpStatus: 200, durationMs: 10,
            clientRequestBody: clientBody, upstreamWireBody: snapshot.wireBody, upstreamRawResponse: snapshot.upstreamRawResponse,
            upstreamRounds: snapshot.upstreamRounds,
            clientRawResponse: "", errorMessage: nil
        )
        _ = await store.loadEntry(id: "flush")
        let file = try XCTUnwrap(FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil).first { $0.pathExtension == "json" })
        let diskBytes = try Data(contentsOf: file).count
        let saved = await store.loadEntry(id: file.deletingPathExtension().lastPathComponent)
        XCTAssertEqual(saved?.invocationID, "sample-invocation")
        XCTAssertEqual(saved?.byteSize, diskBytes)
        XCTAssertEqual(store.summaries.first?.byteSize, diskBytes)
        XCTAssertEqual(saved?.clientRequestBody, clientBody)
        XCTAssertEqual(saved?.upstreamWireBody, wire)
        XCTAssertEqual(saved?.upstreamRounds?.map(\.wireBody), [wire, wire])
        XCTAssertEqual(saved?.upstreamRawResponse, snapshot.upstreamRawResponse)
        XCTAssertLessThanOrEqual(snapshot.upstreamRawResponse.utf8.count, CaptureText.fieldByteLimit)
        XCTAssertEqual(snapshot.upstreamRawResponse.components(separatedBy: CaptureText.truncationNotice).count, 2)
        XCTAssertFalse(snapshot.upstreamRawResponse.contains("\u{FFFD}"))
        let secondary = CaptureText.limited(snapshot.upstreamRawResponse, to: 1_024)
        XCTAssertEqual(secondary.components(separatedBy: CaptureText.truncationNotice).count, 2)
    }
}
