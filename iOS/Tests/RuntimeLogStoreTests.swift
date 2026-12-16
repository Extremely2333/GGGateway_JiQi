import Foundation
import XCTest
@testable import GGGateway

final class RuntimeLogStoreTests: XCTestCase {
    func testArchiveBridgesTheLiveWindowWithExclusiveBounds() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let store = RuntimeLogStore(directory: directory)
        store.updatePolicy(isEnabled: true, maxStorageMB: 10, retentionDays: 7)
        let now = Date()
        for id in 1...640 {
            store.append(LogEntry(id: Int64(id), timestamp: now, level: .info, category: "Test", message: "Entry \(id)"))
        }

        let filter = RuntimeLogFilter(levels: [.info], query: "")
        let first = await store.page(launchID: store.currentLaunch.id, beforeID: 41, afterID: 33, filter: filter, limit: 4)
        XCTAssertEqual(first.entries.map(\.id), [40, 39, 38, 37])
        XCTAssertTrue(first.hasMore)

        let next = await store.page(launchID: store.currentLaunch.id, beforeID: 37, afterID: 33, filter: filter, limit: 4)
        XCTAssertEqual(next.entries.map(\.id), [36, 35, 34])
        XCTAssertFalse(next.hasMore)

        let older = await store.page(launchID: store.currentLaunch.id, beforeID: 34, filter: filter, limit: 3)
        XCTAssertEqual(older.entries.map(\.id), [33, 32, 31])
        XCTAssertTrue(older.hasMore)
    }

    func testEarlyEntriesAreFlushedUnderTheFirstPolicy() async {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let store = RuntimeLogStore(directory: directory)
        let now = Date()
        store.append(LogEntry(id: 1, timestamp: now, level: .info, category: "Test", message: "Before configuration"))
        store.updatePolicy(isEnabled: true, maxStorageMB: 10, retentionDays: 7)
        store.append(LogEntry(id: 2, timestamp: now, level: .info, category: "Test", message: "After configuration"))

        let filter = RuntimeLogFilter(levels: [.info], query: "")
        let first = await store.page(launchID: store.currentLaunch.id, beforeID: nil, filter: filter, limit: 10)
        XCTAssertEqual(first.entries.map(\.id), [2, 1])

        store.append(LogEntry(id: 3, timestamp: now, level: .info, category: "Test", message: "Still queued"))
        store.clear(launchID: store.currentLaunch.id)
        store.append(LogEntry(id: 4, timestamp: now, level: .info, category: "Test", message: "After clearing"))
        let next = await store.page(launchID: store.currentLaunch.id, beforeID: nil, filter: filter, limit: 10)
        XCTAssertEqual(next.entries.map(\.id), [4])
    }

    func testClearAllRemovesOlderLaunchesAndQueuedEntries() async {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let filter = RuntimeLogFilter(levels: [.info], query: "")
        let previous = RuntimeLogStore(directory: directory)
        previous.updatePolicy(isEnabled: true, maxStorageMB: 10, retentionDays: 7)
        previous.append(LogEntry(id: 1, timestamp: .now, level: .info, category: "Test", message: "Previous launch"))
        _ = await previous.page(launchID: previous.currentLaunch.id, beforeID: nil, filter: filter, limit: 10)

        let current = RuntimeLogStore(directory: directory)
        current.updatePolicy(isEnabled: true, maxStorageMB: 10, retentionDays: 7)
        current.append(LogEntry(id: 1, timestamp: .now, level: .info, category: "Test", message: "Committed"))
        _ = await current.page(launchID: current.currentLaunch.id, beforeID: nil, filter: filter, limit: 10)
        current.append(LogEntry(id: 2, timestamp: .now, level: .info, category: "Test", message: "Queued"))

        let cleared = await withCheckedContinuation { continuation in
            current.clearAll { continuation.resume(returning: $0) }
            current.append(LogEntry(id: 3, timestamp: .now, level: .info, category: "Test", message: "After clear"))
        }
        XCTAssertTrue(cleared)
        let old = await current.page(launchID: previous.currentLaunch.id, beforeID: nil, filter: filter, limit: 10)
        let new = await current.page(launchID: current.currentLaunch.id, beforeID: nil, filter: filter, limit: 10)
        XCTAssertTrue(old.entries.isEmpty)
        XCTAssertEqual(new.entries.map(\.id), [3])
    }

    func testDisabledPolicyDoesNotPersistEarlyEntries() async {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let store = RuntimeLogStore(directory: directory)
        store.append(LogEntry(id: 1, timestamp: .now, level: .info, category: "Test", message: "Before configuration"))
        store.updatePolicy(isEnabled: false, maxStorageMB: 10, retentionDays: 7)

        let filter = RuntimeLogFilter(levels: [.info], query: "")
        let page = await store.page(launchID: store.currentLaunch.id, beforeID: nil, filter: filter, limit: 10)
        XCTAssertTrue(page.entries.isEmpty)
    }

    func testTrimmingRenamesTheSegmentAndKeepsLogsWrittenBeforeAClockRollback() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let cutoff = Date().addingTimeInterval(-7 * 86_400)
        let keptTime = cutoff.addingTimeInterval(3_600)
        let store = RuntimeLogStore(directory: directory)
        let filter = RuntimeLogFilter(levels: [.info], query: "")
        store.updatePolicy(isEnabled: true, maxStorageMB: 10, retentionDays: 14)
        store.append(LogEntry(id: 1, timestamp: cutoff.addingTimeInterval(-3_600), level: .info, category: "Test", message: "Expired"))
        store.append(LogEntry(id: 2, timestamp: keptTime, level: .info, category: "Test", message: "Keep this"))
        _ = await store.page(launchID: store.currentLaunch.id, beforeID: nil, filter: filter, limit: 10)

        store.append(LogEntry(id: 3, timestamp: cutoff.addingTimeInterval(-1_800), level: .info, category: "Test", message: "Clock moved back"))
        let initial = await store.page(launchID: store.currentLaunch.id, beforeID: nil, filter: filter, limit: 10)
        XCTAssertEqual(initial.entries.map(\.id), [3, 2, 1])
        let original = try XCTUnwrap(FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil).first)
        let modified = try XCTUnwrap(original.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate)
        XCTAssertEqual(modified.timeIntervalSince(keptTime), 0, accuracy: 0.01)

        store.updatePolicy(isEnabled: true, maxStorageMB: 10, retentionDays: 7)
        let trimmed = await store.page(launchID: store.currentLaunch.id, beforeID: nil, filter: filter, limit: 10)
        XCTAssertEqual(trimmed.entries.map(\.id), [2])
        XCTAssertFalse(FileManager.default.fileExists(atPath: original.path))
        let files = try FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)
        XCTAssertEqual(files.count, 1)
        XCTAssertTrue(files.first?.lastPathComponent.hasSuffix("_2_\(Int64(keptTime.timeIntervalSince1970 * 1_000)).jsonl") == true)

        let reopened = RuntimeLogStore(directory: directory)
        reopened.updatePolicy(isEnabled: true, maxStorageMB: 10, retentionDays: 7)
        let page = await reopened.page(launchID: store.currentLaunch.id, beforeID: 3, afterID: 1, filter: filter, limit: 10)
        XCTAssertEqual(page.entries.map(\.id), [2])
    }

    func testLegacySegmentWithStaleFirstEntryMetadataIsReindexed() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let id = UUID()
        let expired = Date().addingTimeInterval(-8 * 86_400)
        let expiredMS = Int64(expired.timeIntervalSince1970 * 1_000)
        let stale = directory.appendingPathComponent("\(id.uuidString)_\(expiredMS)_1_\(expiredMS).jsonl")
        let record = LogEntry(id: 2, timestamp: Date(), level: .info, category: "Test", message: "Retained data")
        var line = try JSONEncoder().encode(record)
        line.append(0x0A)
        try line.write(to: stale)
        try FileManager.default.setAttributes([.modificationDate: expired], ofItemAtPath: stale.path)

        let store = RuntimeLogStore(directory: directory)
        store.updatePolicy(isEnabled: true, maxStorageMB: 10, retentionDays: 7)
        let page = await store.page(launchID: id, beforeID: nil, filter: RuntimeLogFilter(levels: [.info], query: ""), limit: 10)
        XCTAssertEqual(page.entries.map(\.id), [2])
        XCTAssertFalse(FileManager.default.fileExists(atPath: stale.path))
        let repaired = try XCTUnwrap(FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil).first)
        XCTAssertTrue(repaired.lastPathComponent.hasSuffix("_2_\(Int64(record.timestamp.timeIntervalSince1970 * 1_000)).jsonl"))
        XCTAssertEqual(try Data(contentsOf: repaired), line)
    }

    func testLogEntryBoundsUTF8AndFormatsTimeAcrossConcurrentCalls() async {
        let entry = LogEntry(
            id: 1, timestamp: Date(timeIntervalSince1970: 1_700_000_000.25), level: .info, category: "Test",
            message: String(repeating: "年🙂", count: 2_000)
        )
        XCTAssertLessThanOrEqual(entry.message.utf8.count, LogEntry.messageByteLimit)
        XCTAssertTrue(entry.message.hasSuffix(CaptureText.truncationNotice))
        XCTAssertFalse(entry.message.contains("\u{FFFD}"))
        let expected = entry.formattedTime
        XCTAssertNotNil(expected.range(of: #"^[0-9]{2}:[0-9]{2}:[0-9]{2}\.250$"#, options: .regularExpression))
        await withTaskGroup(of: String.self) { group in
            for _ in 0..<32 { group.addTask { entry.formattedTime } }
            for await value in group { XCTAssertEqual(value, expected) }
        }
    }

    func testStoragePruningUsesFirstIDForSegmentsWithTheSameTimestamp() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let launch = UUID()
        let timestamp = Date()
        let milliseconds = Int64(timestamp.timeIntervalSince1970 * 1_000)
        let encoder = JSONEncoder()
        let message = String(repeating: "x", count: LogEntry.messageByteLimit)

        func writeSegment(firstID: Int64) throws -> URL {
            let file = directory.appendingPathComponent("\(launch.uuidString)_\(milliseconds)_\(firstID)_\(milliseconds).jsonl")
            var data = Data()
            for id in firstID..<(firstID + 68) {
                data.append(try encoder.encode(LogEntry(id: id, timestamp: timestamp, level: .info, category: "Test", message: message)))
                data.append(0x0A)
            }
            try data.write(to: file)
            return file
        }

        let newer = try writeSegment(firstID: 69)
        let older = try writeSegment(firstID: 1)
        let store = RuntimeLogStore(directory: directory)
        store.updatePolicy(isEnabled: true, maxStorageMB: 1, retentionDays: 7)
        let filter = RuntimeLogFilter(levels: [.info], query: "")
        let page = await store.page(launchID: launch, beforeID: nil, filter: filter, limit: 1)
        XCTAssertEqual(page.entries.first?.id, 136)
        XCTAssertTrue(FileManager.default.fileExists(atPath: newer.path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: older.path))
    }

    func testGeneratedLocalAPIKeyUsesTheRequestedFormat() {
        let keys = Set((0..<16).map { _ in LocalAPIKey.generate() })
        XCTAssertEqual(keys.count, 16)
        for key in keys {
            XCTAssertTrue(key.hasPrefix("gemini-"))
            let suffix = key.dropFirst("gemini-".count)
            XCTAssertEqual(suffix.utf8.count, 32)
            XCTAssertNotNil(suffix.range(of: #"^[A-Za-z0-9]+$"#, options: .regularExpression))
            XCTAssertNotNil(suffix.range(of: #"[A-Z]"#, options: .regularExpression))
            XCTAssertNotNil(suffix.range(of: #"[a-z]"#, options: .regularExpression))
            XCTAssertNotNil(suffix.range(of: #"[0-9]"#, options: .regularExpression))
        }
    }

    func testExportAllReturnsAllChronologicalEntries() async throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("ExportAllTest-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let store = RuntimeLogStore(directory: dir)
        store.updatePolicy(isEnabled: true, maxStorageMB: 8, retentionDays: 7)
        let total = 350
        let baseDate = Date().addingTimeInterval(-3_600)
        for i in 1...total {
            store.append(LogEntry(
                id: Int64(i),
                timestamp: baseDate.addingTimeInterval(Double(i)),
                level: i % 2 == 0 ? .info : .debug,
                category: "Test",
                message: "entry \(i)"
            ))
        }
        let all = await store.exportAll(
            launchID: store.currentLaunch.id,
            filter: RuntimeLogFilter(levels: Set(LogLevel.allCases), query: "")
        )
        XCTAssertEqual(all.count, total)
        XCTAssertEqual(all.first?.id, 1)
        XCTAssertEqual(all.last?.id, Int64(total))
    }

    func testHistoryPublishesAccurateTotalEntryCountAcrossReopenAndClear() async throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("LogCountTest-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let now = Date()
        let launch = UUID()
        let ms = Int64(now.timeIntervalSince1970 * 1_000)
        let seeded = dir.appendingPathComponent("\(launch.uuidString)_\(ms)_1_\(ms).jsonl")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        var seededData = try JSONEncoder().encode(LogEntry(id: 1, timestamp: now, level: .info, category: "Seed", message: "valid"))
        seededData.append(0x0A)
        seededData.append(Data("{\"id\":2,\"broken\":".utf8))
        seededData.append(0x0A)
        try seededData.write(to: seeded)

        let (initialStream, initialCont) = AsyncStream<RuntimeLogHistory>.makeStream()
        let reachedThirteen = expectation(description: "reached 13 valid entries")
        let initialWatcher = Task {
            for await history in initialStream where history.totalCount == 13 {
                reachedThirteen.fulfill()
                break
            }
        }
        defer { initialWatcher.cancel() }

        let store = RuntimeLogStore(directory: dir)
        store.observe { initialCont.yield($0) }
        store.updatePolicy(isEnabled: true, maxStorageMB: 8, retentionDays: 7)

        for i in 1...12 {
            store.append(LogEntry(id: Int64(i), timestamp: now, level: .info, category: "Test", message: "line \(i)"))
        }
        _ = await store.page(launchID: store.currentLaunch.id, beforeID: nil, filter: RuntimeLogFilter(levels: [.info], query: ""), limit: 5)
        await fulfillment(of: [reachedThirteen], timeout: 3.0)

        let (reopenedStream, reopenedCont) = AsyncStream<RuntimeLogHistory>.makeStream()
        let reachedReopened = expectation(description: "reopened 13 valid entries")
        let reachedCleared = expectation(description: "cleared to 0 entries")
        let reopenedWatcher = Task {
            var sawReopened = false
            for await history in reopenedStream {
                if !sawReopened && history.totalCount == 13 {
                    sawReopened = true
                    reachedReopened.fulfill()
                } else if sawReopened && history.totalCount == 0 && history.totalBytes == 0 {
                    reachedCleared.fulfill()
                    break
                }
            }
        }
        defer { reopenedWatcher.cancel() }

        let reopened = RuntimeLogStore(directory: dir)
        reopened.observe { reopenedCont.yield($0) }
        reopened.updatePolicy(isEnabled: true, maxStorageMB: 8, retentionDays: 7)
        await fulfillment(of: [reachedReopened], timeout: 3.0)

        let cleared = await withCheckedContinuation { continuation in
            reopened.clearAll { continuation.resume(returning: $0) }
        }
        XCTAssertTrue(cleared)
        await fulfillment(of: [reachedCleared], timeout: 3.0)
    }
}
