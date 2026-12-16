import Foundation

enum LogLevel: String, Codable, CaseIterable, Sendable {
    case debug = "DEBUG"
    case info = "INFO"
    case warn = "WARN"
    case error = "ERROR"
}

struct LogEntry: Identifiable, Codable, Sendable {
    static let messageByteLimit = 8 * 1024

    let id: Int64
    let timestamp: Date
    let level: LogLevel
    let category: String
    let message: String

    init(id: Int64, timestamp: Date, level: LogLevel, category: String, message: String) {
        self.id = id
        self.timestamp = timestamp
        self.level = level
        self.category = CaptureText.limited(category, to: 128)
        self.message = CaptureText.limited(message, to: Self.messageByteLimit)
    }

    var formattedTime: String {
        Self.timeStyle.format(timestamp)
    }

    var formattedDateTime: String {
        Self.dateTimeStyle.format(timestamp)
    }

    var exportLine: String {
        "[\(formattedDateTime)] [\(level.rawValue)] [\(category)] \(message)"
    }

    private static let timeStyle = Date.VerbatimFormatStyle(
        format: "\(hour: .twoDigits(clock: .twentyFourHour, hourCycle: .zeroBased)):\(minute: .twoDigits):\(second: .twoDigits).\(secondFraction: .fractional(3))",
        locale: Locale(identifier: "en_US_POSIX"), timeZone: .autoupdatingCurrent, calendar: Calendar(identifier: .gregorian)
    )

    private static let dateTimeStyle = Date.VerbatimFormatStyle(
        format: "\(year: .padded(4))-\(month: .twoDigits)-\(day: .twoDigits) \(hour: .twoDigits(clock: .twentyFourHour, hourCycle: .zeroBased)):\(minute: .twoDigits):\(second: .twoDigits).\(secondFraction: .fractional(3))",
        locale: Locale(identifier: "en_US_POSIX"), timeZone: .autoupdatingCurrent, calendar: Calendar(identifier: .gregorian)
    )
}

struct RuntimeLogLaunch: Identifiable, Equatable, Sendable {
    let id: UUID
    let startedAt: Date
}

struct RuntimeLogHistory: Equatable, Sendable {
    var launches: [RuntimeLogLaunch] = []
    var totalCount: Int = 0
    var totalBytes: Int64 = 0
    var revision: Int = 0
}

struct RuntimeLogFilter: Hashable, Sendable {
    let levels: Set<LogLevel>
    let query: String

    func matches(_ entry: LogEntry) -> Bool {
        guard levels.contains(entry.level) else { return false }
        return query.isEmpty || entry.category.localizedCaseInsensitiveContains(query)
            || entry.message.localizedCaseInsensitiveContains(query)
    }
}

struct RuntimeLogPage: Sendable {
    var entries: [LogEntry] = []
    var hasMore = false
}

final class RuntimeLogStore: @unchecked Sendable {
    let currentLaunch: RuntimeLogLaunch

    private struct Policy: Equatable {
        let isEnabled: Bool
        let maxBytes: Int64
        let retentionSeconds: TimeInterval
    }

    private struct Segment: Sendable {
        var url: URL
        let launch: RuntimeLogLaunch
        var firstID: Int64
        var lastID: Int64?
        var firstTimestamp: Date
        var lastTimestamp: Date
        var bytes: Int64
        var lineCount: Int
    }

    private struct WriteBatch {
        let first: LogEntry
        var lastID: Int64
        var lastTimestamp: Date
        var data: Data
        var lineCount: Int
        let appendTo: URL?
        let capacity: Int64
        let segmentStartedAt: Date
    }

    private struct ArchiveSnapshot: Sendable {
        let segments: [Segment]
        let cutoff: Date
        let revision: Int
    }

    private static let defaultDirectory: URL? = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)
        .first?.appendingPathComponent("GGGateway/RuntimeLogs", isDirectory: true)
    private static let defaultCountCacheURL: URL? = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)
        .first?.appendingPathComponent("GGGateway/runtime-log-counts.tsv")

    private let queue = DispatchQueue(label: "com.gggateway.app.runtime-log-store", qos: .utility)
    private let directory: URL?
    private let countCacheURL: URL?
    private let encoder = JSONEncoder()
    private let segmentSize: Int64 = 512 * 1024
    private var pending: [LogEntry] = []
    private var flushScheduled = false
    private var policy: Policy?
    private var segments: [Segment] = []
    private var observer: (@Sendable (RuntimeLogHistory) -> Void)?
    private var lastPublished = RuntimeLogHistory()
    private var revision = 0
    private var publishScheduled = false
    private var nextExpirationCheck = Date.distantPast

    init(directory: URL? = RuntimeLogStore.defaultDirectory) {
        self.directory = directory
        if let directory, let defaultDirectory = Self.defaultDirectory,
           directory.standardizedFileURL == defaultDirectory.standardizedFileURL {
            self.countCacheURL = Self.defaultCountCacheURL
        } else {
            self.countCacheURL = nil
        }
        currentLaunch = RuntimeLogLaunch(id: UUID(), startedAt: Date())
    }

    func observe(_ observer: @escaping @Sendable (RuntimeLogHistory) -> Void) {
        queue.async {
            self.observer = observer
            observer(self.lastPublished)
        }
    }

    func updatePolicy(isEnabled: Bool, maxStorageMB: Int, retentionDays: Int) {
        let megabyte: Int64 = 1_024 * 1_024
        let safeMB = min(Int64(max(1, maxStorageMB)), Int64.max / megabyte)
        let newPolicy = Policy(
            isEnabled: isEnabled,
            maxBytes: safeMB * megabyte,
            retentionSeconds: TimeInterval(max(1, retentionDays)) * 86_400
        )
        queue.async {
            guard self.policy != newPolicy else { return }
            if self.policy == nil {
                self.segments = self.readIndex()
                self.policy = newPolicy
                self.flushPending()
            } else {
                self.flushPending()
                self.policy = newPolicy
            }
            self.prune(now: Date(), checkExpiration: true)
            self.populateMissingLineCounts()
            self.schedulePublish()
        }
    }

    func append(_ entry: LogEntry) {
        queue.async { [self] in
            guard self.policy?.isEnabled != false else { return }
            self.pending.append(entry)
            if self.policy == nil {
                if self.pending.count > 600 { self.pending.removeFirst() }
                return
            }
            if self.pending.count >= 64 {
                self.flushPending()
            } else if !self.flushScheduled {
                self.flushScheduled = true
                self.queue.asyncAfter(deadline: .now() + .milliseconds(100)) { [weak self] in
                    guard let self else { return }
                    self.flushScheduled = false
                    self.flushPending()
                }
            }
        }
    }

    func flush() {
        queue.async {
            self.flushPending()
            self.saveCountCache()
        }
    }

    func clear(launchID: UUID) {
        queue.async {
            if launchID == self.currentLaunch.id { self.pending.removeAll() }
            self.segments.removeAll { segment in
                segment.launch.id == launchID && self.removeFile(segment.url)
            }
            self.saveCountCache()
            self.revision += 1
            self.schedulePublish()
        }
    }

    func clearAll(completion: @escaping @Sendable (Bool) -> Void) {
        queue.async { [self] in
            pending.removeAll(keepingCapacity: true)
            let removed = directory.map(removeFile) ?? true
            segments.removeAll { removed || !FileManager.default.fileExists(atPath: $0.url.path) }
            if let countCacheURL { _ = removeFile(countCacheURL) }
            revision += 1
            schedulePublish()
            completion(removed)
        }
    }

    func pruneExpired() {
        queue.async {
            self.flushPending()
            self.prune(now: Date(), checkExpiration: true)
            self.schedulePublish()
        }
    }

    func page(
        launchID: UUID, beforeID: Int64?, afterID: Int64? = nil, filter: RuntimeLogFilter, limit: Int
    ) async -> RuntimeLogPage {
        for _ in 0..<2 {
            if Task.isCancelled { break }
            let snapshot = await onQueue { store in
                store.flushPending()
                let now = Date()
                store.prune(now: now, checkExpiration: now >= store.nextExpirationCheck)
                store.schedulePublish()
                let segments = store.segments.filter { segment in
                    segment.launch.id == launchID
                        && (beforeID.map { segment.firstID < $0 } ?? true)
                        && (afterID.flatMap { bound in segment.lastID.map { $0 > bound } } ?? true)
                }.sorted { $0.firstID > $1.firstID }
                return ArchiveSnapshot(
                    segments: segments, cutoff: now.addingTimeInterval(-(store.policy?.retentionSeconds ?? 0)),
                    revision: store.revision
                )
            }
            let page = await readPage(snapshot, beforeID: beforeID, afterID: afterID, filter: filter, limit: limit)
            if !Task.isCancelled, await onQueue({ $0.revision == snapshot.revision }) { return page }
        }
        return RuntimeLogPage()
    }

    func exportAll(launchID: UUID, filter: RuntimeLogFilter) async -> [LogEntry] {
        for _ in 0..<2 {
            if Task.isCancelled { break }
            let snapshot = await onQueue { store in
                store.flushPending()
                let now = Date()
                store.prune(now: now, checkExpiration: now >= store.nextExpirationCheck)
                store.schedulePublish()
                let segments = store.segments
                    .filter { $0.launch.id == launchID }
                    .sorted { $0.firstID < $1.firstID }
                return ArchiveSnapshot(
                    segments: segments,
                    cutoff: now.addingTimeInterval(-(store.policy?.retentionSeconds ?? 0)),
                    revision: store.revision
                )
            }
            var entries: [LogEntry] = []
            let decoder = JSONDecoder()
            for segment in snapshot.segments {
                guard !Task.isCancelled else { return entries }
                let data = await onQueue { store -> Data? in
                    guard store.revision == snapshot.revision,
                          let handle = try? FileHandle(forReadingFrom: segment.url) else { return nil }
                    defer { try? handle.close() }
                    return try? handle.read(upToCount: Int(segment.bytes))
                }
                guard let data else { continue }
                for line in data.split(separator: 0x0A) {
                    guard !Task.isCancelled else { return entries }
                    guard let entry = try? decoder.decode(LogEntry.self, from: line),
                          entry.timestamp >= snapshot.cutoff,
                          filter.matches(entry) else { continue }
                    entries.append(entry)
                }
            }
            if !Task.isCancelled, await onQueue({ $0.revision == snapshot.revision }) {
                return entries
            }
        }
        return []
    }

    private func onQueue<Value: Sendable>(_ action: @escaping @Sendable (RuntimeLogStore) -> Value) async -> Value {
        await withCheckedContinuation { continuation in
            queue.async { continuation.resume(returning: action(self)) }
        }
    }

    private func flushPending() {
        guard let policy, !pending.isEmpty else { return }
        let entries = pending
        pending.removeAll(keepingCapacity: true)
        guard policy.isEnabled, let directory else { return }

        var batch: WriteBatch?
        for entry in entries {
            guard var line = try? encoder.encode(entry) else { continue }
            line.append(0x0A)
            let size = Int64(line.count)
            guard size <= policy.maxBytes else { continue }

            if let current = batch, Int64(current.data.count) + size <= current.capacity,
               (0..<86_400).contains(entry.timestamp.timeIntervalSince(current.segmentStartedAt)) {
                batch?.data.append(line)
                batch?.lineCount += 1
                batch?.lastID = entry.id
                batch?.lastTimestamp = max(current.lastTimestamp, entry.timestamp)
                continue
            }
            if let batch { write(batch, in: directory) }
            let existing = segments.last.flatMap { segment -> Segment? in
                guard segment.launch.id == currentLaunch.id, segment.bytes + size <= segmentSize,
                      (0..<86_400).contains(entry.timestamp.timeIntervalSince(segment.firstTimestamp)) else { return nil }
                return segment
            }
            batch = WriteBatch(
                first: entry, lastID: entry.id, lastTimestamp: entry.timestamp, data: line, lineCount: 1, appendTo: existing?.url,
                capacity: segmentSize - (existing?.bytes ?? 0), segmentStartedAt: existing?.firstTimestamp ?? entry.timestamp
            )
        }
        if let batch { write(batch, in: directory) }

        let now = Date()
        prune(now: now, checkExpiration: now >= nextExpirationCheck)
        schedulePublish()
    }

    private func write(_ batch: WriteBatch, in directory: URL) {
        do {
            if let url = batch.appendTo, let index = segments.indices.last, segments[index].url == url {
                if segments[index].lineCount < 0 {
                    segments[index].lineCount = Self.scanEntries(at: url).count
                }
                let handle = try FileHandle(forWritingTo: url)
                defer { try? handle.close() }
                let offset = try handle.seekToEnd()
                do {
                    try handle.write(contentsOf: batch.data)
                } catch {
                    try? handle.truncate(atOffset: offset)
                    throw error
                }
                segments[index].bytes += Int64(batch.data.count)
                segments[index].lineCount += batch.lineCount
                segments[index].lastID = batch.lastID
                let lastTimestamp = max(segments[index].lastTimestamp, batch.lastTimestamp)
                segments[index].lastTimestamp = lastTimestamp
                updateModificationDate(at: url, to: lastTimestamp)
            } else {
                try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
                let url = segmentURL(in: directory, launch: currentLaunch, first: batch.first)
                try batch.data.write(to: url, options: .atomic)
                updateModificationDate(at: url, to: batch.lastTimestamp)
                segments.append(Segment(
                    url: url, launch: currentLaunch, firstID: batch.first.id, lastID: batch.lastID,
                    firstTimestamp: batch.first.timestamp, lastTimestamp: batch.lastTimestamp,
                    bytes: Int64(batch.data.count), lineCount: batch.lineCount
                ))
                saveCountCache()
            }
        } catch {
            return
        }
    }

    private func segmentURL(in directory: URL, launch: RuntimeLogLaunch, first: LogEntry) -> URL {
        let name = [
            launch.id.uuidString, Self.milliseconds(launch.startedAt),
            String(first.id), Self.milliseconds(first.timestamp)
        ].joined(separator: "_") + ".jsonl"
        return directory.appendingPathComponent(name)
    }

    private func updateModificationDate(at url: URL, to timestamp: Date) {
        try? FileManager.default.setAttributes([.modificationDate: timestamp], ofItemAtPath: url.path)
    }

    private struct CachedSegmentStats {
        let bytes: Int64
        let count: Int
        let lastID: Int64?
        let lastTimestamp: Date?
    }

    private struct ScannedSegmentStats {
        let count: Int
        let lastID: Int64?
        let lastTimestamp: Date?
    }

    private func readIndex() -> [Segment] {
        guard let directory else { return [] }
        let cachedCounts = loadCountCache()
        let keys: Set<URLResourceKey> = [.fileSizeKey, .contentModificationDateKey]
        let files = (try? FileManager.default.contentsOfDirectory(
            at: directory, includingPropertiesForKeys: Array(keys), options: .skipsHiddenFiles
        )) ?? []
        return files.compactMap { file -> Segment? in
            guard file.pathExtension == "jsonl" else { return nil }
            let name = file.lastPathComponent
            let parts = file.deletingPathExtension().lastPathComponent.split(separator: "_")
            guard parts.count == 4, let id = UUID(uuidString: String(parts[0])),
                  let started = Int64(parts[1]), let firstID = Int64(parts[2]), let first = Int64(parts[3]),
                  let properties = try? file.resourceValues(forKeys: keys),
                  let size = properties.fileSize, let modified = properties.contentModificationDate else {
                return nil
            }
            let byteCount = Int64(size)
            let firstTimestamp = Self.date(milliseconds: first)
            var lastID: Int64?
            var lastTimestamp = max(firstTimestamp, modified)
            let lineCount: Int
            if let hit = cachedCounts[name], hit.bytes == byteCount {
                lineCount = hit.count
                lastID = hit.lastID
                if let cachedLast = hit.lastTimestamp {
                    lastTimestamp = max(lastTimestamp, cachedLast)
                }
            } else {
                lineCount = -1
            }
            return Segment(
                url: file, launch: RuntimeLogLaunch(id: id, startedAt: Self.date(milliseconds: started)),
                firstID: firstID, lastID: lastID, firstTimestamp: firstTimestamp,
                lastTimestamp: lastTimestamp, bytes: byteCount, lineCount: lineCount
            )
        }.sorted {
            ($0.firstTimestamp, $0.launch.startedAt, $0.firstID, $0.url.lastPathComponent)
                < ($1.firstTimestamp, $1.launch.startedAt, $1.firstID, $1.url.lastPathComponent)
        }
    }

    private func populateMissingLineCounts() {
        var updated = false
        for index in segments.indices where segments[index].lineCount < 0 {
            let scanned = Self.scanEntries(at: segments[index].url)
            segments[index].lineCount = scanned.count
            if let lastID = scanned.lastID {
                segments[index].lastID = lastID
            }
            if let lastTimestamp = scanned.lastTimestamp {
                segments[index].lastTimestamp = max(segments[index].lastTimestamp, lastTimestamp)
            }
            updated = true
        }
        if updated {
            saveCountCache()
        }
    }

    private func loadCountCache() -> [String: CachedSegmentStats] {
        guard let countCacheURL, let text = try? String(contentsOf: countCacheURL, encoding: .utf8) else { return [:] }
        var out: [String: CachedSegmentStats] = [:]
        for line in text.split(separator: "\n") {
            let cols = line.split(separator: "\t")
            guard cols.count >= 3, let bytes = Int64(cols[1]), let count = Int(cols[2]), count >= 0 else { continue }
            var lastID: Int64?
            var lastTimestamp: Date?
            if cols.count >= 4 {
                let meta = cols[3].split(separator: ":")
                if meta.count == 2, let id = Int64(meta[0]), let ms = Int64(meta[1]) {
                    lastID = id
                    lastTimestamp = Self.date(milliseconds: ms)
                }
            }
            out[String(cols[0])] = CachedSegmentStats(
                bytes: bytes,
                count: count,
                lastID: lastID,
                lastTimestamp: lastTimestamp
            )
        }
        return out
    }

    private func saveCountCache(for list: [Segment]? = nil) {
        guard let countCacheURL else { return }
        let items = (list ?? segments).filter { $0.lineCount >= 0 }
        if items.isEmpty {
            _ = removeFile(countCacheURL)
            return
        }
        let body = items.map { segment -> String in
            let base = "\(segment.url.lastPathComponent)\t\(segment.bytes)\t\(segment.lineCount)"
            if let lastID = segment.lastID {
                return "\(base)\t\(lastID):\(Self.milliseconds(segment.lastTimestamp))"
            }
            return base
        }.joined(separator: "\n") + "\n"
        do {
            try FileManager.default.createDirectory(
                at: countCacheURL.deletingLastPathComponent(),
                withIntermediateDirectories: true
            )
            try Data(body.utf8).write(to: countCacheURL, options: .atomic)
        } catch {
            return
        }
    }

    private static func scanEntries(at url: URL) -> ScannedSegmentStats {
        guard let data = try? Data(contentsOf: url, options: .mappedIfSafe), !data.isEmpty else {
            return ScannedSegmentStats(count: 0, lastID: nil, lastTimestamp: nil)
        }
        let decoder = JSONDecoder()
        var count = 0
        var lastID: Int64?
        var lastTimestamp: Date?
        for line in data.split(separator: 0x0A) {
            guard let entry = try? decoder.decode(LogEntry.self, from: line) else { continue }
            count += 1
            lastID = entry.id
            lastTimestamp = lastTimestamp.map { max($0, entry.timestamp) } ?? entry.timestamp
        }
        return ScannedSegmentStats(count: count, lastID: lastID, lastTimestamp: lastTimestamp)
    }

    private func prune(now: Date, checkExpiration: Bool) {
        guard let policy else { return }
        var changed = false
        if checkExpiration {
            let cutoff = now.addingTimeInterval(-policy.retentionSeconds)
            nextExpirationCheck = now.addingTimeInterval(60)
            var retained: [Segment] = []
            for var segment in segments {
                if segment.lastTimestamp < cutoff, segment.lastID != nil, removeFile(segment.url) {
                    changed = true
                    continue
                }
                if segment.firstTimestamp < cutoff || segment.lastTimestamp < cutoff,
                   trimExpired(from: &segment, cutoff: cutoff) {
                    changed = true
                    if segment.bytes == 0 { continue }
                }
                retained.append(segment)
            }
            segments = retained
        }

        var excess = segments.reduce(Int64(0)) { $0 + $1.bytes } - policy.maxBytes
        if excess > 0 {
            segments.removeAll { segment in
                guard excess > 0, self.removeFile(segment.url) else { return false }
                excess -= segment.bytes
                changed = true
                return true
            }
        }
        if changed {
            revision += 1
            saveCountCache()
        }
    }

    private func trimExpired(from segment: inout Segment, cutoff: Date) -> Bool {
        guard let data = try? Data(contentsOf: segment.url) else { return false }
        let decoder = JSONDecoder()
        var kept = Data()
        var keptLines = 0
        var first: LogEntry?
        var lastID: Int64?
        var lastTimestamp = Date.distantPast
        for line in data.split(separator: 0x0A) {
            guard let entry = try? decoder.decode(LogEntry.self, from: line), entry.timestamp >= cutoff else { continue }
            first = first ?? entry
            lastID = entry.id
            lastTimestamp = max(lastTimestamp, entry.timestamp)
            kept.append(line)
            kept.append(0x0A)
            keptLines += 1
        }
        guard let first else {
            guard removeFile(segment.url) else { return false }
            segment.bytes = 0
            segment.lineCount = 0
            return true
        }

        var changed = kept.count != data.count
        if changed {
            guard (try? kept.write(to: segment.url, options: .atomic)) != nil else { return false }
        }
        let destination = segmentURL(in: segment.url.deletingLastPathComponent(), launch: segment.launch, first: first)
        if destination != segment.url, (try? FileManager.default.moveItem(at: segment.url, to: destination)) != nil {
            segment.url = destination
            changed = true
        }
        if segment.url == destination {
            segment.firstID = first.id
            segment.firstTimestamp = first.timestamp
        }
        segment.lastID = lastID
        segment.lastTimestamp = lastTimestamp
        segment.bytes = Int64(kept.count)
        segment.lineCount = keptLines
        updateModificationDate(at: segment.url, to: lastTimestamp)
        return changed
    }

    private func removeFile(_ url: URL) -> Bool {
        do {
            try FileManager.default.removeItem(at: url)
            return true
        } catch {
            return !FileManager.default.fileExists(atPath: url.path)
        }
    }

    private func schedulePublish() {
        guard !publishScheduled else { return }
        publishScheduled = true
        queue.asyncAfter(deadline: .now() + .milliseconds(150)) { [weak self] in
            guard let self else { return }
            self.publishScheduled = false
            self.populateMissingLineCounts()
            let launches = Dictionary(grouping: self.segments, by: \.launch.id).values
                .compactMap { $0.first?.launch }
                .sorted { $0.startedAt > $1.startedAt }
            let snapshot = RuntimeLogHistory(
                launches: launches,
                totalCount: self.segments.reduce(0) { $0 + max(0, $1.lineCount) },
                totalBytes: self.segments.reduce(0) { $0 + $1.bytes },
                revision: self.revision
            )
            guard snapshot != self.lastPublished else { return }
            self.lastPublished = snapshot
            self.observer?(snapshot)
        }
    }

    private func readPage(
        _ snapshot: ArchiveSnapshot, beforeID: Int64?, afterID: Int64?, filter: RuntimeLogFilter, limit: Int
    ) async -> RuntimeLogPage {
        var page = RuntimeLogPage()
        let decoder = JSONDecoder()
        for segment in snapshot.segments {
            guard !Task.isCancelled else { return page }
            // Copy one committed segment on the write queue and decode it outside that queue.
            let data = await onQueue { store -> Data? in
                guard store.revision == snapshot.revision,
                      let handle = try? FileHandle(forReadingFrom: segment.url) else { return nil }
                defer { try? handle.close() }
                return try? handle.read(upToCount: Int(segment.bytes))
            }
            guard let data else { continue }
            for line in data.split(separator: 0x0A).reversed() {
                guard !Task.isCancelled else { return page }
                guard let entry = try? decoder.decode(LogEntry.self, from: line) else { continue }
                if let afterID, entry.id <= afterID { return page }
                guard entry.timestamp >= snapshot.cutoff, beforeID.map({ entry.id < $0 }) ?? true,
                      filter.matches(entry) else { continue }
                if page.entries.count == limit {
                    page.hasMore = true
                    return page
                }
                page.entries.append(entry)
            }
        }
        return page
    }

    private static func milliseconds(_ date: Date) -> String {
        String(Int64(date.timeIntervalSince1970 * 1_000))
    }

    private static func date(milliseconds: Int64) -> Date {
        Date(timeIntervalSince1970: Double(milliseconds) / 1_000)
    }
}
