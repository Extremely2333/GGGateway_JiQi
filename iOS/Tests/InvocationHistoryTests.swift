import Foundation
import XCTest
@testable import GGGateway

final class InvocationHistoryTests: XCTestCase {
    func testLegacyArchiveKeepsRecordsWithMissingFieldsAndUnknownEnums() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let date = Date()
        let day = InvocationDay.key(at: date)
        let data = try JSONSerialization.data(withJSONObject: [
            "id": "legacy", "startedAt": date.timeIntervalSinceReferenceDate,
            "protocolKind": "FutureProtocol", "model": "legacy-model", "accountTier": "future-tier",
            "status": "future-status", "httpStatus": 499,
            "events": [["kind": "future-event", "offsetMs": 42, "detail": "retained"]]
        ])
        let legacyRemovedProtocol = try JSONSerialization.data(withJSONObject: [
            "id": "legacy-removed", "startedAt": date.timeIntervalSinceReferenceDate,
            "protocolKind": "Anthropic", "path": "/v1/messages", "model": "pg-gemini-4-neon",
            "status": "success", "httpStatus": 200
        ])
        var archive = data
        archive.append(0x0A)
        archive.append(legacyRemovedProtocol)
        try archive.write(to: directory.appendingPathComponent("\(day)-001.jsonl"))

        let store = InvocationStore(directory: directory, retain: true, retentionDays: 30)
        let result = await store.detail(id: "legacy")
        let record = try XCTUnwrap(result)
        XCTAssertEqual(record.quotaDay, day)
        XCTAssertEqual(record.filterModel, "legacy-model")
        XCTAssertEqual(record.protocolKind, .debug)
        XCTAssertEqual(record.delivery, .sync)
        XCTAssertEqual(record.accountTier, .unknown)
        XCTAssertEqual(record.status, .cancelled)
        XCTAssertEqual(record.continuationRounds, 1)
        XCTAssertEqual(record.continuationCount, 0)
        XCTAssertEqual(record.events, [InvocationEvent(kind: .other, offsetMs: 42, detail: "retained")])

        let removedResult = await store.detail(id: "legacy-removed")
        let removed = try XCTUnwrap(removedResult)
        XCTAssertEqual(removed.protocolKind, .debug)
        XCTAssertEqual(removed.status, .success)
        XCTAssertEqual(removed.filterModel, "pg-gemini-4-neon")
    }

    func testArchiveReloadsFullDetailsAndRecoversAfterPartialLastLine() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let account = UUID()
        let first = completed(account: account, id: "first")
        let store = InvocationStore(directory: directory, retain: true, retentionDays: 30)
        store.append(first)
        store.refresh()
        let indexed = await store.query(InvocationHistoryFilter(range: .currentCycle, accountID: account))
        XCTAssertEqual(indexed.records.map(\.id), ["first"])
        XCTAssertEqual(indexed.records.first?.events, [])

        let files = try FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)
        let handle = try FileHandle(forWritingTo: XCTUnwrap(files.first))
        try handle.seekToEnd()
        try handle.write(contentsOf: Data(#"{"partial":"#.utf8))
        try handle.close()

        let reopened = InvocationStore(directory: directory, retain: true, retentionDays: 30)
        let detail = await reopened.detail(id: "first")
        XCTAssertEqual(detail, first)
        var second = completed(account: account, id: "second")
        second.status = .cancelled
        second.httpStatus = 499
        reopened.append(second)
        reopened.refresh()
        let failures = await reopened.query(InvocationHistoryFilter(range: .currentCycle, accountID: account, status: .error))
        XCTAssertEqual(failures.counts.total, 2)
        XCTAssertEqual(failures.records.map(\.id), ["second"])
        XCTAssertNil(failures.statistics.successRate)

        let reloaded = InvocationStore(directory: directory, retain: true, retentionDays: 30)
        let secondDetail = await reloaded.detail(id: "second")
        XCTAssertEqual(secondDetail, second)
        let today = await reloaded.query(InvocationHistoryFilter(range: .currentCycle, accountID: account))
        XCTAssertEqual(today.counts.total, 2)
        XCTAssertEqual(today.statistics.successRate, 1)
    }

    func testArchiveKeepsNewestContiguousSegmentsAndRemovesEmptyAndCorruptFiles() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let date = Date()
        let day = InvocationDay.key(at: date)
        let account = UUID()
        let newestName = "\(day)_5.jsonl"
        let newest = try JSONEncoder().encode(completed(account: account, id: "newest", date: date))
        try newest.write(to: directory.appendingPathComponent(newestName))
        try Data().write(to: directory.appendingPathComponent("\(day)_4.jsonl"))
        try Data("{\"broken\":".utf8).write(to: directory.appendingPathComponent("\(day)_3.jsonl"))
        let overflow = directory.appendingPathComponent("\(day)_2.jsonl")
        try Data().write(to: overflow)
        let file = try FileHandle(forWritingTo: overflow)
        try file.truncate(atOffset: UInt64(InvocationStore.maxArchiveBytes - newest.count + 1))
        try file.close()
        let oldest = try JSONEncoder().encode(completed(account: account, id: "oldest", date: date))
        try oldest.write(to: directory.appendingPathComponent("\(day)_1.jsonl"))

        let store = InvocationStore(directory: directory, retain: true, retentionDays: 30)
        let result = await store.query(InvocationHistoryFilter())
        XCTAssertEqual(result.records.map(\.id), ["newest"])
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: directory.path), [newestName])
    }

    func testAppendUsesActualEOFAndPreservesAnExistingTail() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let store = InvocationStore(directory: directory, retain: true, retentionDays: 30)
        let date = Date()
        let account = UUID()
        store.append(completed(account: account, id: "first", date: date))
        _ = await store.detail(id: "first")

        let urls = try FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)
        let file = try FileHandle(forWritingTo: XCTUnwrap(urls.first))
        try file.seekToEnd()
        try file.write(contentsOf: JSONEncoder().encode(completed(account: account, id: "tail", date: date)))
        try file.close()

        let appended = completed(account: account, id: "appended", date: date)
        store.append(appended)
        store.refresh()
        let indexed = await store.detail(id: appended.id)
        XCTAssertEqual(indexed, appended)
        let reloaded = InvocationStore(directory: directory, retain: true, retentionDays: 30)
        let result = await reloaded.query(InvocationHistoryFilter())
        XCTAssertEqual(Set(result.records.map(\.id)), ["first", "tail", "appended"])
    }

    func testDisablingRetentionKeepsNewRecordsOnlyInMemoryAndPrunesExpiredDays() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let store = InvocationStore(directory: directory, retain: true, retentionDays: 30)
        let account = UUID()
        let date = try XCTUnwrap(InvocationDay.calendar.date(byAdding: .day, value: -3, to: Date()))
        store.append(completed(account: account, id: "old", date: date))
        store.append(completed(account: account, id: "stored"))
        store.updatePolicy(retain: false, retentionDays: 1)
        store.append(completed(account: account, id: "memory"))
        store.refresh()
        let live = await store.query(InvocationHistoryFilter())
        XCTAssertEqual(Set(live.records.map(\.id)), ["stored", "memory"])
        let readAgain = InvocationStore(directory: directory, retain: true, retentionDays: 1)
        let preserved = await readAgain.query(InvocationHistoryFilter())
        XCTAssertEqual(preserved.records.map(\.id), ["stored"])
        store.clear()
        let cleared = await store.query(InvocationHistoryFilter())
        XCTAssertTrue(cleared.records.isEmpty)
    }

    func testInMemoryRecordsExpireAndEvictByQuotaDayAcrossBatches() async throws {
        let store = InvocationStore(directory: nil, retain: false, retentionDays: 30)
        let account = UUID()
        let date = Date()
        let yesterday = try XCTUnwrap(InvocationDay.calendar.date(byAdding: .day, value: -1, to: date))
        var newest = completed(account: account, id: "newest", date: date)
        newest.errorMessage = String(repeating: "a", count: 4_500_000)
        store.append(newest)
        _ = await store.detail(id: newest.id)

        var older = completed(account: account, id: "older", date: yesterday)
        older.errorMessage = newest.errorMessage
        store.append(older)
        store.refresh()
        let limited = await store.query(InvocationHistoryFilter(range: .all))
        XCTAssertEqual(limited.records.map(\.id), ["newest"])

        older.errorMessage = nil
        store.append(older)
        store.refresh()
        let retained = await store.query(InvocationHistoryFilter(range: .all))
        XCTAssertEqual(retained.records.map(\.id), ["newest", "older"])
        store.updatePolicy(retain: false, retentionDays: 1)
        let pruned = await store.query(InvocationHistoryFilter(range: .all))
        XCTAssertEqual(pruned.records.map(\.id), ["newest"])
    }

    func testPacificQuotaDayFollowsDaylightSavingChanges() throws {
        let formatter = ISO8601DateFormatter()
        let spring = try XCTUnwrap(formatter.date(from: "2026-03-08T18:30:00Z"))
        let autumn = try XCTUnwrap(formatter.date(from: "2026-11-01T18:30:00Z"))
        XCTAssertEqual(InvocationDay.interval(at: spring).duration, 23 * 3_600)
        XCTAssertEqual(InvocationDay.interval(at: autumn).duration, 25 * 3_600)
        XCTAssertEqual(InvocationDay.key(at: InvocationDay.interval(at: spring).end), "2026-03-09")
    }

    func testBeijingResetAlwaysUses24HourTime() throws {
        let formatter = ISO8601DateFormatter()
        let summer = try XCTUnwrap(formatter.date(from: "2026-07-02T18:30:00Z"))
        let winter = try XCTUnwrap(formatter.date(from: "2026-01-02T18:30:00Z"))
        let summerReset = InvocationDay.interval(at: summer).end
        let winterReset = InvocationDay.interval(at: winter).end
        XCTAssertEqual(summerReset.formatted(InvocationDay.beijingTime), "15:00")
        XCTAssertEqual(winterReset.formatted(InvocationDay.beijingTime), "16:00")
        XCTAssertEqual(summerReset.addingTimeInterval(9 * 3_600).formatted(InvocationDay.beijingTime), "00:00")
    }

    func testRefreshTimeUsesTheLocalDayAnd24HourTime() throws {
        let formatter = ISO8601DateFormatter()
        let beijing = try XCTUnwrap(TimeZone(identifier: "Asia/Shanghai"))
        let beforeReset = try XCTUnwrap(formatter.date(from: "2026-01-02T05:00:00Z"))
        let afterReset = try XCTUnwrap(formatter.date(from: "2026-01-02T09:00:00Z"))
        let summer = try XCTUnwrap(formatter.date(from: "2026-07-02T09:00:00Z"))
        XCTAssertEqual(InvocationDay.localRefreshTime(at: beforeReset, timeZone: beijing), "今日 16:00")
        XCTAssertEqual(InvocationDay.localRefreshTime(at: afterReset, timeZone: beijing), "明日 16:00")
        XCTAssertEqual(InvocationDay.localRefreshTime(at: summer, timeZone: beijing), "明日 15:00")
    }

    @MainActor
    func testLeadingPublicationHandsOffFinishedRequestsWithoutDroppingTheCount() async {
        let store = InvocationStore(directory: nil, retain: false, retentionDays: 30)
        let date = Date()
        let account = UUID()
        let first = completed(account: account, id: "first", date: date)
        let second = completed(account: account, id: "second", date: date)
        let publishedFirst = expectation(description: "Leading record is published immediately")
        let publishedSecond = expectation(description: "The rest of the burst is published")

        store.append(first) {
            XCTAssertEqual(store.history.latest.map(\.id), ["first"])
            XCTAssertEqual(store.history.todayCounts(accountID: account, live: [second], at: date).succeeded, 2)
            publishedFirst.fulfill()
        }
        store.append(second) {
            XCTAssertEqual(Set(store.history.latest.map(\.id)), ["first", "second"])
            XCTAssertEqual(store.history.todayCounts(accountID: account, live: [], at: date).succeeded, 2)
            publishedSecond.fulfill()
        }
        await fulfillment(of: [publishedFirst, publishedSecond], timeout: 3, enforceOrder: true)
    }

    func testRollingFilterGroupsVariantsAndReturnsTheNextExpiry() async {
        let now = Date()
        let active = record(id: "new", date: now.addingTimeInterval(-30), model: "pg-gemini-4-neon-xhigh")
        let earlier = record(id: "old", date: now.addingTimeInterval(-25 * 3_600))
        let store = InvocationStore(directory: nil, retain: false, retentionDays: 30)
        let dayWindow = await store.query(InvocationHistoryFilter(range: .last24Hours, model: "pg-gemini-4-neon"), live: [active, earlier])
        XCTAssertEqual(dayWindow.records.map(\.id), ["new"])
        XCTAssertEqual(dayWindow.nextExpiration, active.startedAt.addingTimeInterval(24 * 3_600))

        // Attempt-based 24h expiry uses the future attempt expiry rather than the already-expired initial start
        let accA = UUID()
        let accB = UUID()
        var crossAttempt = record(id: "cross24", date: now.addingTimeInterval(-25 * 3_600), model: "pg-gemini-4-neon")
        crossAttempt.accountID = accB
        let bAttemptTime = now.addingTimeInterval(-22 * 3_600)
        crossAttempt.quotaAttempts = [
            QuotaAttemptRecord(accountID: accA, upstreamModel: "gemini-4-neon", startedAt: now.addingTimeInterval(-25 * 3_600), quotaDay: "2026-11-30", countedCall: false, hitRequestLimit: true),
            QuotaAttemptRecord(accountID: accB, upstreamModel: "gemini-4-neon", startedAt: bAttemptTime, quotaDay: "2026-12-01", countedCall: true, tokens: 550)
        ]
        let rollingWithCross = await store.query(InvocationHistoryFilter(range: .last24Hours, model: "pg-gemini-4-neon"), live: [crossAttempt])
        XCTAssertEqual(rollingWithCross.records.map(\.id), ["cross24"])
        XCTAssertEqual(rollingWithCross.nextExpiration, bAttemptTime.addingTimeInterval(24 * 3_600))

        // Previous cycle + B does NOT match a record where B only attempted in current cycle
        XCTAssertTrue(InvocationHistoryFilter(range: .previousCycle, accountID: accA).matches(crossAttempt, now: now, day: "2026-12-01", previousDay: "2026-11-30"))
        XCTAssertFalse(InvocationHistoryFilter(range: .previousCycle, accountID: accB).matches(crossAttempt, now: now, day: "2026-12-01", previousDay: "2026-11-30"))
        XCTAssertTrue(InvocationHistoryFilter(range: .currentCycle, accountID: accB).matches(crossAttempt, now: now, day: "2026-12-01", previousDay: "2026-11-30"))
        let custom = await store.query(
            InvocationHistoryFilter(range: .custom, customStart: now.addingTimeInterval(-26 * 3_600), customEnd: now, model: "gemini-4-neon"),
            live: [active, earlier]
        )
        XCTAssertEqual(custom.records.map(\.id), ["new", "old"])
    }

    func testTraceCollectsTheFinalAccountRetryAndTokenBreakdown() {
        let first = AccountProfile(id: UUID(), label: "一号")
        let second = AccountProfile(id: UUID(), label: "二号")
        final class ProgressCounter: @unchecked Sendable { var count = 0 }
        let progress = ProgressCounter()
        let trace = InvocationTrace(record(id: "trace"), onProgress: { _ in progress.count += 1 })
        XCTAssertEqual(progress.count, 0)
        trace.inspectInput(.object(["generationConfig": .object(["thinkingConfig": .object(["thinkingLevel": .string("XHIGH")])])]))
        trace.select(first, strategy: .fillFirst)
        trace.add(.failed, "HTTP 429")
        trace.retry("临时限流")
        trace.select(second, strategy: .fillFirst)
        let beforeSign = progress.count
        trace.signed(in: 20)
        XCTAssertEqual(progress.count, beforeSign + 1)
        trace.continued(round: 2, limit: 65_536)
        XCTAssertEqual(progress.count, beforeSign + 2)
        trace.continued(round: 2, limit: 65_536)
        XCTAssertEqual(progress.count, beforeSign + 2)
        trace.observe(GeminiDecodedChunk(parts: [GeminiPartDecoded(text: "第一段")]))
        let tool = GeminiPartDecoded(functionCall: (id: "one", name: "查资料", args: .object([:])))
        let nextTool = GeminiPartDecoded(functionCall: (id: "two", name: "查资料", args: .object([:])))
        trace.observe(GeminiDecodedChunk(parts: [tool, nextTool]))
        trace.observe(GeminiDecodedChunk(parts: [tool]))
        trace.observe(GeminiDecodedChunk(
            finishReason: "STOP",
            usageMetadata: GeminiUsageMetadata(promptTokenCount: 100, candidatesTokenCount: 8, thoughtsTokenCount: 2, cachedContentTokenCount: 60)
        ))
        trace.setClientFinishReason("stop")
        let result = trace.complete(status: .success, code: 200, errorStatus: nil, error: nil)
        XCTAssertEqual(result.accountID, second.id)
        XCTAssertEqual(result.switchCount, 1)
        XCTAssertEqual(result.retryCount, 1)
        XCTAssertEqual(result.signingMs, 20)
        XCTAssertEqual(result.continuationRounds, 2)
        XCTAssertEqual(result.continuationCount, 1)
        XCTAssertEqual(result.events.filter { $0.kind == .continued }.count, 1)
        XCTAssertNotNil(result.ttftMs)
        XCTAssertEqual(result.generatedTokens, 10)
        XCTAssertEqual(result.cachedTokens, 60)
        XCTAssertEqual(result.cacheHitRate, 0.6)
        XCTAssertEqual(result.toolCallCount, 2)
        XCTAssertEqual(result.toolNames, ["查资料"])
        XCTAssertEqual(result.appliedThinkingLevel, "XHIGH")
        XCTAssertEqual(result.clientFinishReason, "stop")
    }

    func testStreamSpeedWeightsGenerationTimeAndSkipsSub100msSamples() {
        let account = UUID()
        var burst = completed(account: account, id: "burst")
        burst.outputTokens = 100
        burst.ttftMs = 200
        burst.durationMs = 201
        var fast = burst
        fast.durationMs = 400
        var slow = burst
        slow.durationMs = 1_200
        slow.outputTokens = 200

        XCTAssertNil(burst.tokensPerSecond)
        XCTAssertEqual(fast.tokensPerSecond, 500)
        XCTAssertEqual(slow.tokensPerSecond, 200)
        var statistics = InvocationStatistics()
        for sample in [burst, fast, slow] { statistics.add(sample) }
        XCTAssertEqual(statistics.averageSpeed, 250)
    }

    func testDecodeSpeedExcludesFirstChunkTokensAndSupportsNonStreaming() {
        final class TestClock: @unchecked Sendable { var now = 0 }
        let testClock = TestClock()
        let clock: @Sendable () -> Int = { testClock.now }

        let streamTrace = InvocationTrace(record(id: "stream-think", delivery: .sse), elapsedMs: clock)
        testClock.now = 2_000
        streamTrace.observe(GeminiDecodedChunk(
            parts: [GeminiPartDecoded(text: "thought summary", thought: true)],
            usageMetadata: GeminiUsageMetadata(promptTokenCount: 39, candidatesTokenCount: 0, thoughtsTokenCount: 127, totalTokenCount: 166)
        ))
        testClock.now = 3_000
        streamTrace.observe(GeminiDecodedChunk(
            parts: [GeminiPartDecoded(text: "answer")],
            usageMetadata: GeminiUsageMetadata(promptTokenCount: 39, candidatesTokenCount: 123, thoughtsTokenCount: 127, totalTokenCount: 289)
        ))
        testClock.now = 3_200
        streamTrace.observe(GeminiDecodedChunk(
            finishReason: "STOP",
            usageMetadata: GeminiUsageMetadata(promptTokenCount: 39, candidatesTokenCount: 123, thoughtsTokenCount: 127, totalTokenCount: 289)
        ))
        let streamed = streamTrace.complete(status: .success, code: 200, errorStatus: nil, error: nil)
        XCTAssertEqual(streamed.generationStartMs, 2_000)
        XCTAssertEqual(streamed.generationStartTokens, 127)
        XCTAssertEqual(streamed.generationEndMs, 3_000)
        XCTAssertEqual(streamed.tokensPerSecond, 123)

        let syncTrace = InvocationTrace(record(id: "sync-think", delivery: .sync), elapsedMs: clock)
        testClock.now = 1_000
        syncTrace.observe(GeminiDecodedChunk(
            parts: [GeminiPartDecoded(text: "thought", thought: true)],
            usageMetadata: GeminiUsageMetadata(promptTokenCount: 20, candidatesTokenCount: 0, thoughtsTokenCount: 80, totalTokenCount: 100)
        ))
        testClock.now = 1_500
        syncTrace.observe(GeminiDecodedChunk(
            parts: [GeminiPartDecoded(text: "reply")],
            usageMetadata: GeminiUsageMetadata(promptTokenCount: 20, candidatesTokenCount: 100, thoughtsTokenCount: 80, totalTokenCount: 200)
        ))
        testClock.now = 1_600
        let synced = syncTrace.complete(status: .success, code: 200, errorStatus: nil, error: nil)
        XCTAssertEqual(synced.tokensPerSecond, 200)

        let singleTrace = InvocationTrace(record(id: "single-chunk", delivery: .sse), elapsedMs: clock)
        testClock.now = 1_000
        singleTrace.observe(GeminiDecodedChunk(
            parts: [GeminiPartDecoded(text: "only chunk")],
            usageMetadata: GeminiUsageMetadata(promptTokenCount: 10, candidatesTokenCount: 50, thoughtsTokenCount: 0, totalTokenCount: 60)
        ))
        testClock.now = 1_300
        let single = singleTrace.complete(status: .success, code: 200, errorStatus: nil, error: nil)
        XCTAssertNil(single.tokensPerSecond)

        var stats = InvocationStatistics()
        for sample in [streamed, synced, single] { stats.add(sample) }
        XCTAssertEqual(stats.averageSpeed ?? 0, (123.0 + 100.0) * 1_000 / (1_000.0 + 500.0), accuracy: 0.001)
    }

    func testFirstResponseFollowsDecodedChunksAndStreamsRecognizeCodeAndFiles() {
        let sync = InvocationTrace(record(id: "sync", delivery: .sync))
        sync.add(.failed, "截断的上游回复")
        sync.retry("重试")
        XCTAssertNil(sync.snapshot.ttftMs)
        sync.observe(GeminiDecodedChunk(usageMetadata: GeminiUsageMetadata(promptTokenCount: 10)))
        XCTAssertNotNil(sync.snapshot.ttftMs)
        XCTAssertEqual(sync.snapshot.events.map(\.kind), [.received, .resolved, .failed, .retry, .firstContent])

        let parts = [
            GeminiPartDecoded(fileData: ("text/plain", "https://example.invalid/file")),
            GeminiPartDecoded(executableCode: ("PYTHON", "print(1)")),
            GeminiPartDecoded(codeExecutionResult: ("OUTCOME_OK", "1"))
        ]
        for part in parts {
            let stream = InvocationTrace(record(id: "stream"))
            stream.observe(GeminiDecodedChunk(usageMetadata: GeminiUsageMetadata(promptTokenCount: 10)))
            XCTAssertNil(stream.snapshot.ttftMs)
            stream.observe(GeminiDecodedChunk(parts: [part]))
            XCTAssertNotNil(stream.snapshot.ttftMs)
        }
    }

    func testTraceCapsTrackedToolsAndCountsNewSourcesFromCumulativeFrames() throws {
        let trace = InvocationTrace(record(id: "trace"))
        let empty = GeminiPartDecoded(functionCall: (id: nil, name: " \n", args: .object([:])))
        trace.observe(GeminiDecodedChunk(parts: [empty]))
        XCTAssertNil(trace.snapshot.ttftMs)
        let tools = (0..<256).map { GeminiPartDecoded(functionCall: ("call-\($0)", "tool", .object([:]))) }
        trace.observe(GeminiDecodedChunk(parts: tools))
        trace.observe(GeminiDecodedChunk(parts: tools + [empty]))
        XCTAssertEqual(trace.snapshot.toolCallCount, 256)
        XCTAssertEqual(trace.snapshot.toolNames, ["tool"])

        let sources = (0..<256).map { JSONValue.array([.array([.string("https://example.invalid/\($0)")])]) }
        let first = try XCTUnwrap(GeminiGroundingMetadata(wire: .array([.null, .array(Array(sources.dropLast()))])))
        let cumulative = try XCTUnwrap(GeminiGroundingMetadata(wire: .array([.null, .array(sources)])))
        trace.observe(GeminiDecodedChunk(groundingMetadata: first))
        trace.observe(GeminiDecodedChunk(groundingMetadata: cumulative))
        XCTAssertEqual(trace.snapshot.groundingSources, 256)
    }

    func testNativeFinishReasonsMarkSafetyBlocks() {
        var record = record(id: "blocked", protocolKind: .gemini)
        for reason in ["RECITATION", "LANGUAGE", "IMAGE_PROHIBITED_CONTENT", "IMAGE_RECITATION", "ESCALATION", "MODEL_ARMOR"] {
            record.finishReason = reason
            XCTAssertTrue(record.matchesSafetyBlock, reason)
        }
        record.finishReason = "STOP"
        XCTAssertFalse(record.matchesSafetyBlock)
    }

    func testToolUsePromptTokensCountAsInputAndPreserveSyncDecodeCompatibility() throws {
        let trace = InvocationTrace(record(id: "tool-input", delivery: .sync))
        trace.observe(GeminiDecodedChunk(
            finishReason: "STOP",
            usageMetadata: GeminiUsageMetadata(
                promptTokenCount: 100, candidatesTokenCount: 20, thoughtsTokenCount: 5,
                toolUsePromptTokenCount: 40, cachedContentTokenCount: 70
            )
        ))
        let result = trace.complete(status: .success, code: 200, errorStatus: nil, error: nil)
        XCTAssertEqual(result.delivery.displayName, "非流式")
        XCTAssertEqual(result.inputTokens, 100)
        XCTAssertEqual(result.toolInputTokens, 40)
        XCTAssertEqual(result.totalInputTokens, 140)
        XCTAssertEqual(result.generatedTokens, 25)
        XCTAssertEqual(result.cacheHitRate ?? 0, 0.5, accuracy: 0.0001)

        var stats = InvocationStatistics()
        stats.add(result)
        XCTAssertEqual(stats.inputTokens, 140)
        XCTAssertEqual(stats.cachedTokens, 70)
        XCTAssertEqual(stats.cacheHitRate ?? 0, 0.5, accuracy: 0.0001)

        let encoded = try JSONEncoder().encode(result)
        let decoded = try JSONDecoder().decode(RequestRecord.self, from: encoded)
        XCTAssertEqual(decoded.toolInputTokens, 40)
        XCTAssertEqual(decoded.totalInputTokens, 140)
        XCTAssertEqual(decoded.delivery, .sync)
    }

    func testSortingUsesDropPositionAndPersistsQueueOrder() throws {
        let pool = AccountPoolState(accounts: (1...4).map { AccountProfile(id: UUID(), label: "\($0)") })
        var updated = pool
        XCTAssertTrue(updated.moveAccounts(from: IndexSet(integer: 0), to: 3))
        XCTAssertEqual(updated.accounts.map(\.label), ["2", "3", "1", "4"])
        XCTAssertTrue(updated.moveAccounts(from: IndexSet([1, 2]), to: 0))
        XCTAssertEqual(updated.accounts.map(\.label), ["3", "1", "2", "4"])
        XCTAssertFalse(updated.moveAccounts(from: IndexSet(integer: 0), to: 1))
        let saved = try JSONEncoder().encode(updated)
        let restored = try JSONDecoder().decode(AccountPoolState.self, from: saved)
        XCTAssertEqual(restored.accounts.map(\.id), updated.accounts.map(\.id))
    }

    func testClientConnectionPreservesLiteralPortAndMasksTheKey() {
        let connection = ClientConnection(port: 18080, key: "gemini-example'with$characters")
        XCTAssertEqual(connection.baseURL, "http://127.0.0.1:18080")
        XCTAssertEqual(connection.maskedKey, "gemini-••••••ters")
        XCTAssertEqual(connection.key, "gemini-example'with$characters")
    }

    func testAPIKeyValidationAndShortSecretMasking() {
        XCTAssertTrue(LocalAPIKey.isValid(""))
        XCTAssertTrue(LocalAPIKey.isValid("gemini-Ab0_~"))
        for invalid in ["你好", "with space", "with\tTab", "with\nLine", "with\u{0000}NUL"] {
            XCTAssertFalse(LocalAPIKey.isValid(invalid))
        }
        let connection = ClientConnection(port: 18080, key: " gemini-abc\u{0000}\r\n123 ")
        XCTAssertEqual(connection.key, "gemini-abc123")
        XCTAssertEqual(connection.maskedKey, "gemini-••••••••")
    }

    func testBridgedRecordsFillGapBetweenHistoryPublishAndAsyncDiskQuery() async throws {
        let store = InvocationStore(directory: nil, retain: false, retentionDays: 30)
        let account = UUID()
        let now = Date()
        let first = completed(account: account, id: "r1", date: now)
        store.append(first)
        _ = await store.detail(id: "r1")

        let filter = InvocationHistoryFilter(range: .currentCycle)
        let staleDiskResult = await store.query(filter)
        XCTAssertEqual(staleDiskResult.counts.total, 1)

        let published = expectation(description: "published")
        let second = completed(account: account, id: "r2", date: now.addingTimeInterval(1))
        store.append(second) {
            published.fulfill()
        }
        await fulfillment(of: [published], timeout: 2.0)

        let bridged = await MainActor.run {
            store.history.bridgedRecords(after: staleDiskResult.revision)
        }
        XCTAssertEqual(bridged.map(\.id), ["r2"])

        let mergedBeforeReload = staleDiskResult.merging(live: bridged, filter: filter, now: now.addingTimeInterval(2))
        XCTAssertEqual(mergedBeforeReload.counts.total, 2)
        XCTAssertEqual(mergedBeforeReload.dayCounts[Calendar.current.startOfDay(for: now)], 2)

        let freshDiskResult = await store.query(filter)
        let bridgedAfterReload = await MainActor.run {
            store.history.bridgedRecords(after: freshDiskResult.revision)
        }
        XCTAssertTrue(bridgedAfterReload.isEmpty)
        XCTAssertEqual(freshDiskResult.counts.total, 2)

        // Overflowing the 8 MiB in-memory cap prunes older records and must also prune them from recentFlushed.
        let prunedPublished = expectation(description: "prunedPublished")
        var huge1 = completed(account: account, id: "huge1", date: now.addingTimeInterval(3))
        huge1.errorMessage = String(repeating: "x", count: 4_500_000)
        store.append(huge1)
        var huge2 = completed(account: account, id: "huge2", date: now.addingTimeInterval(4))
        huge2.errorMessage = huge1.errorMessage
        store.append(huge2) {
            prunedPublished.fulfill()
        }
        await fulfillment(of: [prunedPublished], timeout: 2.0)

        let bridgedAfterPrune = await MainActor.run {
            store.history.bridgedRecords(after: staleDiskResult.revision)
        }
        XCTAssertEqual(bridgedAfterPrune.map(\.id), ["huge2"])
    }

    func testUpdatingMaxStorageMBPrunesOlderSegmentsImmediately() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }

        let store = InvocationStore(directory: directory, retain: true, maxStorageMB: 10, retentionDays: 30)
        let account = UUID()
        let now = Date()

        var older = completed(account: account, id: "older", date: now)
        older.errorMessage = String(repeating: "a", count: 700_000)
        store.append(older)
        _ = await store.detail(id: "older")

        var newer = completed(account: account, id: "newer", date: now.addingTimeInterval(1))
        newer.errorMessage = String(repeating: "b", count: 700_000)
        store.append(newer)
        _ = await store.detail(id: "newer")

        let before = await store.query(InvocationHistoryFilter())
        XCTAssertEqual(Set(before.records.map(\.id)), ["older", "newer"])

        store.updatePolicy(retain: true, maxStorageMB: 1, retentionDays: 30)
        let after = await store.query(InvocationHistoryFilter())
        XCTAssertEqual(after.records.map(\.id), ["newer"])
    }

    private func record(
        id: String, date: Date = .now, model: String = "pg-gemini-4-neon",
        delivery: RequestRecord.Delivery = .sse, protocolKind: APIProtocolKind = .openAI
    ) -> RequestRecord {
        RequestRecord(
            id: id, startedAt: date, quotaDay: InvocationDay.key(at: date), protocolKind: protocolKind,
            path: "/v1/chat/completions", model: model, upstreamModel: "gemini-4-neon",
            thinkingLevel: nil, disableThinking: false, delivery: delivery, clientUserAgent: nil
        )
    }

    private func completed(account: UUID, id: String, date: Date = .now) -> RequestRecord {
        var value = record(id: id, date: date)
        value.accountID = account
        value.accountLabel = "测试号"
        value.status = .success
        value.httpStatus = 200
        value.events = [InvocationEvent(kind: .finished, offsetMs: 300, detail: "HTTP 200")]
        return value
    }
}
