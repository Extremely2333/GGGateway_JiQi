import Combine
import Foundation

enum RawCaptureCategory: String, Codable, CaseIterable, Sendable {
    case chat
    case control

    var displayName: String {
        switch self {
        case .chat: return "对话请求"
        case .control: return "其他请求"
        }
    }
}

struct RawCaptureSummary: Identifiable, Codable, Equatable, Sendable {
    let id: String
    let invocationID: String?
    let createdAt: Date
    let category: RawCaptureCategory
    let method: String
    let clientPath: String
    let protocolKind: String
    let model: String
    let accountLabel: String
    let keyID: String?
    let keyName: String
    let stream: Bool
    let httpStatus: Int
    let durationMs: Int
    var byteSize: Int
    var errorMessage: String?

    var formattedSize: String {
        ByteCountFormatter.string(fromByteCount: Int64(byteSize), countStyle: .file)
    }

    init(
        id: String,
        invocationID: String?,
        createdAt: Date,
        category: RawCaptureCategory,
        method: String,
        clientPath: String,
        protocolKind: String,
        model: String,
        accountLabel: String,
        stream: Bool,
        httpStatus: Int,
        durationMs: Int,
        byteSize: Int,
        errorMessage: String?,
        keyID: String? = nil,
        keyName: String = "管理员"
    ) {
        self.id = id
        self.invocationID = invocationID
        self.createdAt = createdAt
        self.category = category
        self.method = method
        self.clientPath = clientPath
        self.protocolKind = protocolKind
        self.model = model
        self.accountLabel = accountLabel
        self.keyID = keyID
        self.keyName = keyName
        self.stream = stream
        self.httpStatus = httpStatus
        self.durationMs = durationMs
        self.byteSize = byteSize
        self.errorMessage = errorMessage
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        invocationID = try c.decodeIfPresent(String.self, forKey: .invocationID)
        createdAt = try c.decode(Date.self, forKey: .createdAt)
        category = try c.decode(RawCaptureCategory.self, forKey: .category)
        method = try c.decode(String.self, forKey: .method)
        clientPath = try c.decode(String.self, forKey: .clientPath)
        protocolKind = try c.decode(String.self, forKey: .protocolKind)
        model = try c.decode(String.self, forKey: .model)
        accountLabel = try c.decodeIfPresent(String.self, forKey: .accountLabel) ?? ""
        keyID = try c.decodeIfPresent(String.self, forKey: .keyID)
        keyName = try c.decodeIfPresent(String.self, forKey: .keyName) ?? "管理员"
        stream = try c.decode(Bool.self, forKey: .stream)
        httpStatus = try c.decode(Int.self, forKey: .httpStatus)
        durationMs = try c.decode(Int.self, forKey: .durationMs)
        byteSize = try c.decodeIfPresent(Int.self, forKey: .byteSize) ?? 0
        errorMessage = try c.decodeIfPresent(String.self, forKey: .errorMessage)
    }
}

struct RawCaptureEntry: Identifiable, Codable, Sendable {
    let id: String
    let invocationID: String?
    let createdAt: Date
    let category: RawCaptureCategory
    let method: String
    let clientPath: String
    let protocolKind: String
    let model: String
    let accountLabel: String
    let keyID: String?
    let keyName: String
    let stream: Bool
    let httpStatus: Int
    let durationMs: Int
    let clientRequestHeaders: String
    let clientRequestBody: String
    let upstreamWireBody: String
    let upstreamRawResponse: String
    let upstreamRounds: [RawCaptureUpstreamRound]?
    let upstreamChunks: [String]
    let upstreamMergedResponse: String
    let clientRawResponse: String
    let clientChunks: [String]
    let clientMergedResponse: String
    let errorMessage: String?
    var byteSize: Int

    init(
        id: String,
        invocationID: String?,
        createdAt: Date,
        category: RawCaptureCategory,
        method: String,
        clientPath: String,
        protocolKind: String,
        model: String,
        accountLabel: String,
        stream: Bool,
        httpStatus: Int,
        durationMs: Int,
        clientRequestHeaders: String,
        clientRequestBody: String,
        upstreamWireBody: String,
        upstreamRawResponse: String,
        upstreamRounds: [RawCaptureUpstreamRound]?,
        upstreamChunks: [String],
        upstreamMergedResponse: String,
        clientRawResponse: String,
        clientChunks: [String],
        clientMergedResponse: String,
        errorMessage: String?,
        byteSize: Int,
        keyID: String? = nil,
        keyName: String = "管理员"
    ) {
        self.id = id
        self.invocationID = invocationID
        self.createdAt = createdAt
        self.category = category
        self.method = method
        self.clientPath = clientPath
        self.protocolKind = protocolKind
        self.model = model
        self.accountLabel = accountLabel
        self.keyID = keyID
        self.keyName = keyName
        self.stream = stream
        self.httpStatus = httpStatus
        self.durationMs = durationMs
        self.clientRequestHeaders = clientRequestHeaders
        self.clientRequestBody = clientRequestBody
        self.upstreamWireBody = upstreamWireBody
        self.upstreamRawResponse = upstreamRawResponse
        self.upstreamRounds = upstreamRounds
        self.upstreamChunks = upstreamChunks
        self.upstreamMergedResponse = upstreamMergedResponse
        self.clientRawResponse = clientRawResponse
        self.clientChunks = clientChunks
        self.clientMergedResponse = clientMergedResponse
        self.errorMessage = errorMessage
        self.byteSize = byteSize
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        invocationID = try c.decodeIfPresent(String.self, forKey: .invocationID)
        createdAt = try c.decode(Date.self, forKey: .createdAt)
        category = try c.decode(RawCaptureCategory.self, forKey: .category)
        method = try c.decode(String.self, forKey: .method)
        clientPath = try c.decode(String.self, forKey: .clientPath)
        protocolKind = try c.decode(String.self, forKey: .protocolKind)
        model = try c.decode(String.self, forKey: .model)
        accountLabel = try c.decodeIfPresent(String.self, forKey: .accountLabel) ?? ""
        keyID = try c.decodeIfPresent(String.self, forKey: .keyID)
        keyName = try c.decodeIfPresent(String.self, forKey: .keyName) ?? "管理员"
        stream = try c.decode(Bool.self, forKey: .stream)
        httpStatus = try c.decode(Int.self, forKey: .httpStatus)
        durationMs = try c.decode(Int.self, forKey: .durationMs)
        clientRequestHeaders = try c.decodeIfPresent(String.self, forKey: .clientRequestHeaders) ?? ""
        clientRequestBody = try c.decode(String.self, forKey: .clientRequestBody)
        upstreamWireBody = try c.decodeIfPresent(String.self, forKey: .upstreamWireBody) ?? ""
        upstreamRawResponse = try c.decodeIfPresent(String.self, forKey: .upstreamRawResponse) ?? ""
        upstreamRounds = try c.decodeIfPresent([RawCaptureUpstreamRound].self, forKey: .upstreamRounds)
        upstreamChunks = try c.decodeIfPresent([String].self, forKey: .upstreamChunks) ?? []
        upstreamMergedResponse = try c.decodeIfPresent(String.self, forKey: .upstreamMergedResponse) ?? ""
        clientRawResponse = try c.decode(String.self, forKey: .clientRawResponse)
        clientChunks = try c.decodeIfPresent([String].self, forKey: .clientChunks) ?? []
        clientMergedResponse = try c.decodeIfPresent(String.self, forKey: .clientMergedResponse) ?? ""
        errorMessage = try c.decodeIfPresent(String.self, forKey: .errorMessage)
        byteSize = try c.decodeIfPresent(Int.self, forKey: .byteSize) ?? 0
    }
}

final class RawTrafficStore: ObservableObject, @unchecked Sendable {
    static let shared: RawTrafficStore = {
        let config = SessionStore.shared.loadConfig()
        let directory = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)
            .first?.appendingPathComponent("GGGateway", isDirectory: true)
            .appendingPathComponent("RawCaptures", isDirectory: true)
        return RawTrafficStore(
            directory: directory, maxStorageMB: config.rawCaptureMaxStorageMB,
            retentionHours: config.rawCaptureRetentionHours
        )
    }()

    @Published private(set) var summaries: [RawCaptureSummary] = []
    @Published private(set) var totalBytes: Int64 = 0

    private struct StoredCapture {
        let url: URL
        let summary: RawCaptureSummary
    }

    private let queue = DispatchQueue(label: "com.gggateway.app.raw-capture-store", qos: .utility)
    private var maxStorageBytes: Int64
    private var retentionSeconds: TimeInterval
    private let directory: URL?
    private var stored: [StoredCapture] = []
    private var lastPublished: ([RawCaptureSummary], Int64) = ([], 0)
    private let maxChunksCount = 500

    private let encoder: JSONEncoder = {
        let e = JSONEncoder()
        e.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        e.dateEncodingStrategy = .iso8601
        return e
    }()

    private let decoder: JSONDecoder = {
        let d = JSONDecoder()
        d.dateDecodingStrategy = .iso8601
        return d
    }()

    init(directory: URL?, maxStorageMB: Int, retentionHours: Int) {
        self.directory = directory
        maxStorageBytes = Self.storageBytes(for: maxStorageMB)
        retentionSeconds = TimeInterval(max(1, retentionHours)) * 3600
        queue.async {
            self.stored = self.loadIndex()
            self.publish(self.prune())
        }
    }

    func updatePolicy(maxStorageMB: Int, retentionHours: Int) {
        let bytes = Self.storageBytes(for: maxStorageMB)
        let seconds = TimeInterval(max(1, retentionHours)) * 3600
        queue.async {
            guard self.maxStorageBytes != bytes || self.retentionSeconds != seconds else { return }
            self.maxStorageBytes = bytes
            self.retentionSeconds = seconds
            self.publish(self.prune())
        }
    }

    func saveCapture(
        invocationID: String? = nil,
        category: RawCaptureCategory,
        method: String,
        clientPath: String,
        protocolKind: APIProtocolKind,
        model: String,
        accountLabel: String = "",
        stream: Bool,
        httpStatus: Int,
        durationMs: Int,
        clientRequestHeaders: String = "",
        clientRequestBody: String,
        upstreamWireBody: String = "",
        upstreamRawResponse: String = "",
        upstreamRounds: [RawCaptureUpstreamRound]? = nil,
        upstreamChunks: [String] = [],
        upstreamMergedResponse: String = "",
        clientRawResponse: String,
        clientChunks: [String] = [],
        clientMergedResponse: String = "",
        errorMessage: String?,
        keyID: String? = nil,
        keyName: String = "管理员"
    ) {
        let now = Date()
        queue.async { [self] in
            let requestBytes = (upstreamRounds ?? []).reduce(clientRequestBody.utf8.count + upstreamWireBody.utf8.count) {
                $0 + $1.wireBody.utf8.count
            }
            guard requestBytes <= maxStorageBytes else { return }

            let id = "\(Int64(now.timeIntervalSince1970 * 1000))-\(UUID().uuidString.prefix(8))"

            let trimmedUpChunks = upstreamChunks.prefix(maxChunksCount).map { CaptureText.limited($0, to: 64 * 1024) }
            let trimmedCliChunks = clientChunks.prefix(maxChunksCount).map { CaptureText.limited($0, to: 64 * 1024) }
            let trimmedRounds = upstreamRounds?.map { round in
                RawCaptureUpstreamRound(
                    number: round.number,
                    wireBody: round.wireBody,
                    rawResponse: CaptureText.limited(round.rawResponse, to: CaptureText.fieldByteLimit)
                )
            }

            let entry = RawCaptureEntry(
                id: id,
                invocationID: invocationID,
                createdAt: now,
                category: category,
                method: method,
                clientPath: clientPath,
                protocolKind: protocolKind.rawValue,
                model: model,
                accountLabel: accountLabel,
                stream: stream,
                httpStatus: httpStatus,
                durationMs: durationMs,
                clientRequestHeaders: CaptureText.limited(clientRequestHeaders, to: 16 * 1024),
                clientRequestBody: clientRequestBody,
                upstreamWireBody: upstreamWireBody,
                upstreamRawResponse: CaptureText.limited(upstreamRawResponse, to: CaptureText.fieldByteLimit),
                upstreamRounds: trimmedRounds,
                upstreamChunks: trimmedUpChunks,
                upstreamMergedResponse: CaptureText.limited(upstreamMergedResponse, to: CaptureText.fieldByteLimit),
                clientRawResponse: CaptureText.limited(clientRawResponse, to: CaptureText.fieldByteLimit),
                clientChunks: trimmedCliChunks,
                clientMergedResponse: CaptureText.limited(clientMergedResponse, to: CaptureText.fieldByteLimit),
                errorMessage: errorMessage.map(DiagnosticRedaction.sanitize),
                byteSize: 0,
                keyID: keyID,
                keyName: keyName
            )

            guard let finalData = try? encoder.encode(entry),
                  finalData.count <= maxStorageBytes else { return }

            guard let directory else { return }
            let url = directory.appendingPathComponent("\(id).json")
            do {
                try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
                try Self.excludeFromBackup(directory)
                try finalData.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
            } catch {
                let failure = error as NSError
                DiagnosticLogger.shared.warn("Capture", "保存请求与响应失败（\(failure.domain) \(failure.code)）。")
                return
            }
            let summary = Self.summary(for: entry, diskSize: finalData.count)
            self.saveMetadata(summary, beside: url)
            let insertion = self.stored.firstIndex { $0.summary.createdAt < summary.createdAt } ?? self.stored.endIndex
            self.stored.insert(StoredCapture(url: url, summary: summary), at: insertion)
            self.publish(self.prune())
        }
    }

    func loadEntry(id: String) async -> RawCaptureEntry? {
        guard let loaded = await readCapture(id: id, as: RawCaptureEntry.self) else { return nil }
        var entry = loaded.entry
        if entry.byteSize == 0 { entry.byteSize = loaded.data.count }
        return entry
    }

    func loadEntryData(id: String) async -> Data? {
        await readCapture(id: id, as: RawCaptureSummary.self)?.data
    }

    private func readCapture<Entry: Decodable & Identifiable & Sendable>(
        id: String, as _: Entry.Type
    ) async -> (entry: Entry, data: Data)? where Entry.ID == String {
        await withCheckedContinuation { continuation in
            queue.async { [self] in
                guard let index = stored.firstIndex(where: { $0.summary.id == id }),
                      let data = try? Data(contentsOf: stored[index].url, options: .mappedIfSafe) else {
                    continuation.resume(returning: nil)
                    return
                }
                guard let entry = try? decoder.decode(Entry.self, from: data), entry.id == id else {
                    if Self.removeCapture(stored[index].url) {
                        stored.remove(at: index)
                        publish(prune())
                    }
                    continuation.resume(returning: nil)
                    return
                }
                continuation.resume(returning: (entry, data))
            }
        }
    }

    func clearAll() async {
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            queue.async {
                if let directory = self.directory {
                    for url in Self.captureFiles(in: directory) where url.pathExtension == "json" || url.pathExtension == "summary" {
                        _ = Self.removeFile(url)
                    }
                }
                self.stored.removeAll { !FileManager.default.fileExists(atPath: $0.url.path) }
                self.publish(self.prune())
                continuation.resume()
            }
        }
    }

    func pruneExpired() {
        queue.async { self.publish(self.prune()) }
    }

    // MARK: - Private

    private func loadIndex() -> [StoredCapture] {
        guard let directory, FileManager.default.fileExists(atPath: directory.path) else { return [] }

        try? Self.excludeFromBackup(directory)
        let fileURLs = Self.captureFiles(in: directory)
        #if os(iOS)
        for url in fileURLs where url.pathExtension == "json" || url.pathExtension == "summary" {
            try? FileManager.default.setAttributes(
                [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication],
                ofItemAtPath: url.path
            )
        }
        #endif

        var captures: [StoredCapture] = []
        let bodyURLs = Set(fileURLs.filter { $0.pathExtension == "json" })
        for url in fileURLs where url.pathExtension == "summary"
            && !bodyURLs.contains(url.deletingPathExtension().appendingPathExtension("json")) {
            _ = Self.removeFile(url)
        }
        for url in bodyURLs {
            guard let values = try? url.resourceValues(forKeys: [.fileSizeKey, .contentModificationDateKey]),
                  let diskSize = values.fileSize else { continue }
            if diskSize > maxStorageBytes, Self.removeCapture(url) { continue }
            let metadataURL = Self.metadataURL(beside: url)
            if let bodyModified = values.contentModificationDate,
               let metadataModified = try? metadataURL.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate,
               metadataModified >= bodyModified,
               let data = try? Data(contentsOf: metadataURL),
               let summary = try? decoder.decode(RawCaptureSummary.self, from: data),
               summary.id == url.deletingPathExtension().lastPathComponent,
               summary.byteSize == diskSize {
                captures.append(StoredCapture(url: url, summary: summary))
                continue
            }
            // Older files lack a sidecar. Decode only their metadata and cache it for the next launch.
            guard let data = try? Data(contentsOf: url, options: .mappedIfSafe) else { continue }
            guard var summary = try? decoder.decode(RawCaptureSummary.self, from: data),
                  summary.id == url.deletingPathExtension().lastPathComponent else {
                _ = Self.removeCapture(url)
                continue
            }
            summary.byteSize = diskSize
            summary.errorMessage = summary.errorMessage.map(DiagnosticRedaction.sanitize)
            saveMetadata(summary, beside: url)
            captures.append(StoredCapture(url: url, summary: summary))
        }
        return captures.sorted { $0.summary.createdAt > $1.summary.createdAt }
    }

    private static func captureFiles(in directory: URL) -> [URL] {
        (try? FileManager.default.contentsOfDirectory(
            at: directory, includingPropertiesForKeys: [.fileSizeKey, .contentModificationDateKey], options: [.skipsHiddenFiles]
        )) ?? []
    }

    private static func excludeFromBackup(_ directory: URL) throws {
        var directory = directory
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try directory.setResourceValues(values)
    }

    private static func metadataURL(beside url: URL) -> URL {
        url.deletingPathExtension().appendingPathExtension("summary")
    }

    private func saveMetadata(_ summary: RawCaptureSummary, beside url: URL) {
        guard let data = try? encoder.encode(summary) else { return }
        try? data.write(to: Self.metadataURL(beside: url), options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }

    private static func removeCapture(_ url: URL) -> Bool {
        guard removeFile(url) else { return false }
        _ = removeFile(metadataURL(beside: url))
        return true
    }

    private static func summary(for entry: RawCaptureEntry, diskSize: Int) -> RawCaptureSummary {
        RawCaptureSummary(
            id: entry.id, invocationID: entry.invocationID, createdAt: entry.createdAt, category: entry.category, method: entry.method,
            clientPath: entry.clientPath, protocolKind: entry.protocolKind, model: entry.model,
            accountLabel: entry.accountLabel, stream: entry.stream, httpStatus: entry.httpStatus,
            durationMs: entry.durationMs, byteSize: diskSize, errorMessage: entry.errorMessage,
            keyID: entry.keyID, keyName: entry.keyName
        )
    }

    private func prune() -> ([RawCaptureSummary], Int64) {
        let cutoff = Date().addingTimeInterval(-retentionSeconds)
        stored.removeAll {
            ($0.summary.createdAt < cutoff || $0.summary.byteSize > maxStorageBytes) && Self.removeCapture($0.url)
        }
        var total = stored.reduce(Int64(0)) { $0 + Int64($1.summary.byteSize) }
        for index in stored.indices.reversed() where total > maxStorageBytes {
            let capture = stored[index]
            if Self.removeCapture(capture.url) {
                total -= Int64(capture.summary.byteSize)
                stored.remove(at: index)
            }
        }
        return (stored.map(\.summary), total)
    }

    private static func storageBytes(for megabytes: Int) -> Int64 {
        let scale: Int64 = 1024 * 1024
        return min(Int64(max(1, megabytes)), Int64.max / scale) * scale
    }

    private static func removeFile(_ url: URL) -> Bool {
        do {
            try FileManager.default.removeItem(at: url)
            return true
        } catch {
            return !FileManager.default.fileExists(atPath: url.path)
        }
    }

    private func publish(_ snapshot: ([RawCaptureSummary], Int64)) {
        let summariesChanged = snapshot.0 != lastPublished.0
        let sizeChanged = snapshot.1 != lastPublished.1
        guard summariesChanged || sizeChanged else { return }
        lastPublished = snapshot
        DispatchQueue.main.async { [weak self] in
            if summariesChanged { self?.summaries = snapshot.0 }
            if sizeChanged { self?.totalBytes = snapshot.1 }
        }
    }
}
