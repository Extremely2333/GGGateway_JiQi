import Combine
import Foundation
import OSLog

final class DiagnosticLogger: ObservableObject, @unchecked Sendable {
    static let shared = DiagnosticLogger()

    @Published private(set) var entries: [LogEntry] = []
    @Published private(set) var history = RuntimeLogHistory()

    let archive = RuntimeLogStore()

    private let lock = NSLock()
    private var buffer: [LogEntry] = []
    private var nextID: Int64 = 1
    private let maxEntries = 600
    private let osLogger = Logger(subsystem: "com.gggateway.app", category: "Runtime")
    private var pendingPublish = false

    private init() {
        archive.observe { [weak self] history in
            guard let self else { return }
            DispatchQueue.main.async {
                self.history = history
            }
        }
    }

    func log(_ level: LogLevel, category: String, _ message: String) {
        let sanitized = DiagnosticRedaction.sanitize(message)
        let entry: LogEntry

        lock.lock()
        entry = LogEntry(
            id: nextID,
            timestamp: Date(),
            level: level,
            category: category,
            message: sanitized
        )
        nextID += 1
        buffer.append(entry)
        if buffer.count > maxEntries {
            buffer.removeFirst(buffer.count - maxEntries)
        }
        archive.append(entry)
        publishEntriesLocked()
        lock.unlock()

        switch level {
        case .debug:
            osLogger.debug("[\(entry.category, privacy: .public)] \(entry.message, privacy: .public)")
        case .info:
            osLogger.info("[\(entry.category, privacy: .public)] \(entry.message, privacy: .public)")
        case .warn:
            osLogger.warning("[\(entry.category, privacy: .public)] \(entry.message, privacy: .public)")
        case .error:
            osLogger.error("[\(entry.category, privacy: .public)] \(entry.message, privacy: .public)")
        }

    }

    func debug(_ category: String, _ message: String) { log(.debug, category: category, message) }
    func info(_ category: String, _ message: String) { log(.info, category: category, message) }
    func warn(_ category: String, _ message: String) { log(.warn, category: category, message) }
    func error(_ category: String, _ message: String) { log(.error, category: category, message) }

    func clear(launchID: UUID? = nil) {
        let id = launchID ?? archive.currentLaunch.id
        if id != archive.currentLaunch.id {
            archive.clear(launchID: id)
            return
        }

        lock.lock()
        buffer.removeAll(keepingCapacity: true)
        archive.clear(launchID: id)
        publishEntriesLocked()
        lock.unlock()
    }

    func clearAll() async -> Bool {
        await withCheckedContinuation { continuation in
            lock.withLock {
                buffer.removeAll(keepingCapacity: true)
                archive.clearAll { continuation.resume(returning: $0) }
                publishEntriesLocked()
            }
        }
    }

    private func publishEntriesLocked() {
        guard !pendingPublish else { return }
        pendingPublish = true
        DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(80)) { [weak self] in
            guard let self else { return }
            self.lock.lock()
            let snapshot = self.buffer
            self.pendingPublish = false
            self.lock.unlock()
            self.entries = snapshot
        }
    }
}
