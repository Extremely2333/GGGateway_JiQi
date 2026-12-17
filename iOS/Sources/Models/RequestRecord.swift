import Foundation

enum InvocationDay {
    static let timeZone = TimeZone(identifier: "America/Los_Angeles") ?? .gmt
    static let beijingTime = hourMinuteFormat(in: TimeZone(identifier: "Asia/Shanghai") ?? .gmt)

    static var calendar: Calendar {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = timeZone
        return calendar
    }

    static func interval(at date: Date = .now) -> DateInterval {
        calendar.dateInterval(of: .day, for: date) ?? DateInterval(start: date, duration: 86_400)
    }

    static func previousInterval(at date: Date = .now) -> DateInterval {
        let current = interval(at: date)
        let prevAnchor = current.start.addingTimeInterval(-1)
        return interval(at: prevAnchor)
    }

    static func key(at date: Date = .now) -> String {
        let fields = calendar.dateComponents([.year, .month, .day], from: date)
        return String(format: "%04d-%02d-%02d", fields.year ?? 0, fields.month ?? 0, fields.day ?? 0)
    }

    static func previousKey(at date: Date = .now) -> String {
        key(at: previousInterval(at: date).start)
    }

    static func cycleRangeText(previous: Bool, now: Date = .now, timeZone localTZ: TimeZone = .autoupdatingCurrent) -> String {
        let window = previous ? previousInterval(at: now) : interval(at: now)
        let startText = monthDayHourMinute(window.start, in: localTZ)
        let endText = monthDayHourMinute(window.end, in: localTZ)
        if previous {
            return "\(startText) – \(endText) · 已结束"
        }
        let remaining = max(0, Int(window.end.timeIntervalSince(now)))
        let hours = remaining / 3_600
        let minutes = (remaining % 3_600) / 60
        let resetLabel = hours > 0 ? "\(hours) 小时 \(minutes) 分后重置" : "\(minutes) 分后重置"
        return "\(startText) – \(endText) · \(resetLabel)"
    }

    static func monthDayHourMinute(_ date: Date, in timeZone: TimeZone = .autoupdatingCurrent) -> String {
        var local = Calendar(identifier: .gregorian)
        local.timeZone = timeZone
        let c = local.dateComponents([.month, .day], from: date)
        let hm = date.formatted(hourMinuteFormat(in: timeZone))
        return "\(c.month ?? 1)/\(c.day ?? 1) \(hm)"
    }

    static func localRefreshTime(at now: Date, timeZone: TimeZone = .autoupdatingCurrent) -> String {
        let next = interval(at: now).end
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = timeZone
        let dayOffset = calendar.dateComponents([.day], from: calendar.startOfDay(for: now), to: calendar.startOfDay(for: next)).day
        let day: String
        switch dayOffset {
        case 0: day = "今日"
        case 1: day = "明日"
        default: day = "后日"
        }
        return "\(day) \(next.formatted(hourMinuteFormat(in: timeZone)))"
    }

    private static func hourMinuteFormat(in timeZone: TimeZone) -> Date.VerbatimFormatStyle {
        Date.VerbatimFormatStyle(
            format: "\(hour: .twoDigits(clock: .twentyFourHour, hourCycle: .zeroBased)):\(minute: .twoDigits)",
            locale: Locale(identifier: "en_US_POSIX"), timeZone: timeZone, calendar: Calendar(identifier: .gregorian)
        )
    }
}

struct InvocationStart: Sendable {
    let date = Date.now
    let instant = ContinuousClock.now
}

struct InvocationEvent: Codable, Equatable, Sendable {
    enum Kind: String, Codable, Sendable {
        case received, resolved, selected, switched, skipped, signed, failed, retry, cooledDown
        case firstContent, continued, tool, grounded, finished, other
    }

    let kind: Kind
    let offsetMs: Int
    let detail: String
}

extension InvocationEvent {
    private enum CodingKeys: String, CodingKey {
        case kind, offsetMs, detail
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        kind = (try? c.decode(String.self, forKey: .kind)).flatMap(Kind.init(rawValue:)) ?? .other
        offsetMs = try c.decodeIfPresent(Int.self, forKey: .offsetMs) ?? 0
        detail = try c.decodeIfPresent(String.self, forKey: .detail) ?? ""
    }
}

struct QuotaAttemptRecord: Codable, Equatable, Sendable {
    var accountID: UUID
    var accountLabel: String? = nil
    var accountTier: AccountTier? = nil
    var upstreamModel: String
    var startedAt: Date? = nil
    var quotaDay: String? = nil
    var countedCall: Bool = false
    var tokens: Int = 0
    var hitRequestLimit: Bool = false
    var hitTokenLimit: Bool = false
}

struct RequestRecord: Identifiable, Codable, Equatable, Sendable {
    enum Delivery: String, Codable, Sendable {
        case sync = "Sync"
        case sse = "SSE"
        case jsonStream = "JSON 流"

        var displayName: String {
            switch self {
            case .sync: return "非流式"
            case .sse: return "SSE"
            case .jsonStream: return "JSON 流"
            }
        }

        var shortLabel: String {
            switch self {
            case .sync: return "非流"
            case .sse, .jsonStream: return "流式"
            }
        }

        var detailLabel: String {
            switch self {
            case .sync: return "非流"
            case .sse: return "流式（SSE）"
            case .jsonStream: return "流式（JSON 流）"
            }
        }
    }

    let id: String
    let startedAt: Date
    let quotaDay: String
    let protocolKind: APIProtocolKind
    let path: String
    let model: String
    let upstreamModel: String
    let thinkingLevel: String?
    let disableThinking: Bool
    let delivery: Delivery
    let clientUserAgent: String?

    var accountID: UUID?
    var accountLabel = ""
    var accountTier: AccountTier?
    var status: RequestStatus = .active
    var httpStatus: Int?
    var inputTokens: Int?
    var toolInputTokens: Int?
    var outputTokens: Int?
    var thoughtsTokens: Int?
    var cachedTokens: Int?
    var totalTokens: Int?
    var durationMs: Int?
    var ttftMs: Int?
    var signingMs: Int?
    var generationStartMs: Int?
    var generationStartTokens: Int?
    var generationEndMs: Int?
    var retryCount = 0
    var switchCount = 0
    var continuationRounds = 1
    var finishReason: String?
    var clientFinishReason: String?
    var errorStatus: String?
    var errorMessage: String?
    var toolNames: [String] = []
    var toolCallCount: Int?
    var groundingSources = 0
    var hasImageInput = false
    var promptBlocked = false
    var appliedThinkingLevel: String?
    var thinkingBudget: Int?
    var quotaAttempts: [QuotaAttemptRecord]?
    var events: [InvocationEvent] = []
    var keyID: String? = nil
    var keyName: String = ""

    var stream: Bool { delivery != .sync }
    var filterModel: String { upstreamModel.isEmpty ? model : upstreamModel }
    // The stored round number starts at 1 for the initial generation.
    var continuationCount: Int { max(continuationRounds, 1) - 1 }

    var totalInputTokens: Int? {
        guard inputTokens != nil || toolInputTokens != nil else { return nil }
        return Self.add(inputTokens ?? 0, toolInputTokens ?? 0)
    }

    var cacheHitRate: Double? {
        guard let total = totalInputTokens, total > 0, let cachedTokens else { return nil }
        return Double(min(inputTokens ?? 0, cachedTokens)) / Double(total)
    }

    var generatedTokens: Int? {
        guard let outputTokens else { return nil }
        return Self.add(outputTokens, thoughtsTokens ?? 0)
    }

    var effectiveQuotaTokens: Int {
        let splitSum = Self.add(totalInputTokens ?? 0, generatedTokens ?? 0)
        return max(splitSum, max(0, totalTokens ?? 0))
    }

    var latestQuotaDay: String {
        max(quotaDay, quotaAttempts?.compactMap(\.quotaDay).max() ?? quotaDay)
    }

    var generationSpeedSample: (tokens: Int, milliseconds: Int)? {
        guard status == .success, let generated = generatedTokens, generated > 0 else { return nil }
        if let startMs = generationStartMs, let startTokens = generationStartTokens {
            let endMs = generationEndMs ?? startMs
            guard startMs >= 0, endMs > startMs, startTokens >= 0, generated > startTokens else { return nil }
            let elapsed = endMs - startMs
            guard elapsed >= 100 else { return nil }
            return (tokens: generated - startTokens, milliseconds: elapsed)
        }
        guard stream, let ttftMs, ttftMs >= 0, let durationMs, durationMs > ttftMs else { return nil }
        let elapsed = durationMs - ttftMs
        guard elapsed >= 100 else { return nil }
        return (tokens: generated, milliseconds: elapsed)
    }

    var tokensPerSecond: Double? {
        guard let sample = generationSpeedSample else { return nil }
        return Double(sample.tokens) * 1_000 / Double(sample.milliseconds)
    }

    var matchesSafetyBlock: Bool {
        promptBlocked || clientFinishReason == "content_filter" || clientFinishReason == "refusal"
            || MakerSuiteWireDecoder.isSafetyFinishReason(finishReason)
    }

    static func add(_ lhs: Int, _ rhs: Int) -> Int {
        let (result, overflow) = lhs.addingReportingOverflow(rhs)
        return overflow ? Int.max : result
    }
}

extension RequestRecord {
    private enum CodingKeys: String, CodingKey {
        case id, startedAt, quotaDay, protocolKind, path, model, upstreamModel, thinkingLevel, disableThinking, delivery, clientUserAgent
        case accountID, accountLabel, accountTier, status, httpStatus, inputTokens, toolInputTokens, outputTokens, thoughtsTokens, cachedTokens, totalTokens
        case durationMs, ttftMs, signingMs, generationStartMs, generationStartTokens, generationEndMs
        case retryCount, switchCount, continuationRounds, finishReason, clientFinishReason
        case errorStatus, errorMessage, toolNames, toolCallCount, groundingSources, hasImageInput, promptBlocked, appliedThinkingLevel
        case thinkingBudget, quotaAttempts, events, keyID, keyName
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        startedAt = try c.decode(Date.self, forKey: .startedAt)
        quotaDay = try c.decodeIfPresent(String.self, forKey: .quotaDay) ?? InvocationDay.key(at: startedAt)
        protocolKind = (try? c.decode(String.self, forKey: .protocolKind))
            .flatMap(APIProtocolKind.init(rawValue:)) ?? .debug
        path = try c.decodeIfPresent(String.self, forKey: .path) ?? ""
        model = try c.decodeIfPresent(String.self, forKey: .model) ?? ""
        upstreamModel = try c.decodeIfPresent(String.self, forKey: .upstreamModel) ?? ""
        thinkingLevel = try c.decodeIfPresent(String.self, forKey: .thinkingLevel)
        disableThinking = try c.decodeIfPresent(Bool.self, forKey: .disableThinking) ?? false
        delivery = (try? c.decode(String.self, forKey: .delivery)).flatMap(Delivery.init(rawValue:)) ?? .sync
        clientUserAgent = try c.decodeIfPresent(String.self, forKey: .clientUserAgent)
        accountID = try c.decodeIfPresent(UUID.self, forKey: .accountID)
        accountLabel = try c.decodeIfPresent(String.self, forKey: .accountLabel) ?? ""
        if let tier = try? c.decode(String.self, forKey: .accountTier) {
            accountTier = AccountTier(rawOrLegacy: tier)
        }
        httpStatus = try c.decodeIfPresent(Int.self, forKey: .httpStatus)
        if let saved = (try? c.decode(String.self, forKey: .status)).flatMap(RequestStatus.init(rawValue:)) {
            status = saved
        } else if let httpStatus {
            switch httpStatus {
            case 200..<300: status = .success
            case 499: status = .cancelled
            default: status = .error
            }
        }
        inputTokens = try c.decodeIfPresent(Int.self, forKey: .inputTokens)
        toolInputTokens = try c.decodeIfPresent(Int.self, forKey: .toolInputTokens)
        outputTokens = try c.decodeIfPresent(Int.self, forKey: .outputTokens)
        thoughtsTokens = try c.decodeIfPresent(Int.self, forKey: .thoughtsTokens)
        cachedTokens = try c.decodeIfPresent(Int.self, forKey: .cachedTokens)
        totalTokens = try c.decodeIfPresent(Int.self, forKey: .totalTokens)
        durationMs = try c.decodeIfPresent(Int.self, forKey: .durationMs)
        ttftMs = try c.decodeIfPresent(Int.self, forKey: .ttftMs)
        signingMs = try c.decodeIfPresent(Int.self, forKey: .signingMs)
        generationStartMs = try c.decodeIfPresent(Int.self, forKey: .generationStartMs)
        generationStartTokens = try c.decodeIfPresent(Int.self, forKey: .generationStartTokens)
        generationEndMs = try c.decodeIfPresent(Int.self, forKey: .generationEndMs)
        retryCount = try c.decodeIfPresent(Int.self, forKey: .retryCount) ?? 0
        switchCount = try c.decodeIfPresent(Int.self, forKey: .switchCount) ?? 0
        continuationRounds = try c.decodeIfPresent(Int.self, forKey: .continuationRounds) ?? 1
        finishReason = try c.decodeIfPresent(String.self, forKey: .finishReason)
        clientFinishReason = try c.decodeIfPresent(String.self, forKey: .clientFinishReason)
        errorStatus = try c.decodeIfPresent(String.self, forKey: .errorStatus)
        errorMessage = try c.decodeIfPresent(String.self, forKey: .errorMessage)
        toolNames = try c.decodeIfPresent([String].self, forKey: .toolNames) ?? []
        toolCallCount = try c.decodeIfPresent(Int.self, forKey: .toolCallCount)
        groundingSources = try c.decodeIfPresent(Int.self, forKey: .groundingSources) ?? 0
        hasImageInput = try c.decodeIfPresent(Bool.self, forKey: .hasImageInput) ?? false
        promptBlocked = try c.decodeIfPresent(Bool.self, forKey: .promptBlocked) ?? false
        appliedThinkingLevel = try c.decodeIfPresent(String.self, forKey: .appliedThinkingLevel)
        thinkingBudget = try c.decodeIfPresent(Int.self, forKey: .thinkingBudget)
        quotaAttempts = try c.decodeIfPresent([QuotaAttemptRecord].self, forKey: .quotaAttempts)
        events = try c.decodeIfPresent([InvocationEvent].self, forKey: .events) ?? []
        keyID = try c.decodeIfPresent(String.self, forKey: .keyID)
        keyName = try c.decodeIfPresent(String.self, forKey: .keyName) ?? ""
    }
}

final class InvocationTrace: @unchecked Sendable {
    private let lock = NSLock()
    private let elapsedProvider: @Sendable () -> Int
    private var record: RequestRecord
    private var groundingURLs: Set<String> = []
    private var toolCallIDs: Set<String> = []
    private var lastProgressPublishedMs = Int.min
    private let onProgress: (@Sendable (String) -> Void)?
    let id: String
    let startedAt: Date

    init(
        _ record: RequestRecord, started: ContinuousClock.Instant = .now,
        onProgress: (@Sendable (String) -> Void)? = nil, elapsedMs: (@Sendable () -> Int)? = nil
    ) {
        self.record = record
        self.elapsedProvider = elapsedMs ?? { started.duration(to: .now).wholeMilliseconds }
        self.id = record.id
        self.startedAt = record.startedAt
        self.onProgress = onProgress
        self.record.events = [InvocationEvent(kind: .received, offsetMs: 0, detail: "POST \(record.path)")]
        if !record.upstreamModel.isEmpty {
            let thought = record.thinkingLevel.map { " · 思考 \($0)" } ?? (record.disableThinking ? " · 关闭思考" : "")
            append(.resolved, "\(record.model) → \(record.upstreamModel)\(thought)")
        }
    }

    var snapshot: RequestRecord { lock.withLock { record } }
    var elapsedMs: Int { elapsedProvider() }
    var accountLabel: String { lock.withLock { record.accountLabel } }
    var keyID: String? { lock.withLock { record.keyID } }
    var keyName: String { lock.withLock { record.keyName } }

    func enableQuotaTracking() {
        lock.withLock {
            if record.quotaAttempts == nil {
                record.quotaAttempts = []
            }
        }
    }

    func recordUpstreamCallAccepted(
        accountID: UUID,
        accountLabel: String? = nil,
        accountTier: AccountTier? = nil,
        upstreamModel: String,
        at date: Date = .now
    ) {
        let dayKey = InvocationDay.key(at: date)
        lock.withLock {
            var attempts = record.quotaAttempts ?? []
            if let idx = attempts.lastIndex(where: { $0.accountID == accountID && $0.upstreamModel == upstreamModel && $0.countedCall }) {
                if attempts[idx].quotaDay == nil { attempts[idx].quotaDay = dayKey }
                if attempts[idx].startedAt == nil { attempts[idx].startedAt = date }
                if attempts[idx].accountLabel == nil { attempts[idx].accountLabel = accountLabel ?? record.accountLabel }
                if attempts[idx].accountTier == nil { attempts[idx].accountTier = accountTier ?? record.accountTier }
            } else if let stubIdx = attempts.lastIndex(where: {
                $0.accountID == accountID && ($0.upstreamModel == upstreamModel || $0.upstreamModel.isEmpty)
                    && !$0.countedCall && !$0.hitRequestLimit && !$0.hitTokenLimit
            }) {
                attempts[stubIdx].upstreamModel = upstreamModel
                attempts[stubIdx].startedAt = date
                attempts[stubIdx].quotaDay = dayKey
                attempts[stubIdx].countedCall = true
                if let accountLabel, !accountLabel.isEmpty { attempts[stubIdx].accountLabel = accountLabel }
                if let accountTier, accountTier != .unknown { attempts[stubIdx].accountTier = accountTier }
            } else {
                attempts.append(QuotaAttemptRecord(
                    accountID: accountID,
                    accountLabel: accountLabel ?? (record.accountID == accountID ? record.accountLabel : nil),
                    accountTier: accountTier ?? (record.accountID == accountID ? record.accountTier : nil),
                    upstreamModel: upstreamModel,
                    startedAt: date,
                    quotaDay: dayKey,
                    countedCall: true
                ))
            }
            record.quotaAttempts = attempts
        }
    }

    func recordDailyQuotaHit(
        accountID: UUID,
        accountLabel: String? = nil,
        accountTier: AccountTier? = nil,
        upstreamModel: String,
        hitRequestLimit: Bool,
        hitTokenLimit: Bool,
        at date: Date = .now
    ) {
        guard hitRequestLimit || hitTokenLimit else { return }
        let dayKey = InvocationDay.key(at: date)
        lock.withLock {
            var attempts = record.quotaAttempts ?? []
            if let idx = attempts.lastIndex(where: {
                $0.accountID == accountID && ($0.upstreamModel == upstreamModel || $0.upstreamModel.isEmpty) && !$0.countedCall
            }) {
                attempts[idx].upstreamModel = upstreamModel
                attempts[idx].startedAt = date
                attempts[idx].quotaDay = dayKey
                if hitRequestLimit { attempts[idx].hitRequestLimit = true }
                if hitTokenLimit { attempts[idx].hitTokenLimit = true }
                if let accountLabel, !accountLabel.isEmpty { attempts[idx].accountLabel = accountLabel }
                if let accountTier, accountTier != .unknown { attempts[idx].accountTier = accountTier }
            } else {
                attempts.append(QuotaAttemptRecord(
                    accountID: accountID,
                    accountLabel: accountLabel ?? (record.accountID == accountID ? record.accountLabel : nil),
                    accountTier: accountTier ?? (record.accountID == accountID ? record.accountTier : nil),
                    upstreamModel: upstreamModel,
                    startedAt: date,
                    quotaDay: dayKey,
                    countedCall: false,
                    tokens: 0,
                    hitRequestLimit: hitRequestLimit,
                    hitTokenLimit: hitTokenLimit
                ))
            }
            record.quotaAttempts = attempts
        }
    }

    func select(_ account: AccountProfile, strategy: RoutingStrategy, at date: Date = .now) {
        let dayKey = InvocationDay.key(at: date)
        let changed = lock.withLock {
            guard record.status == .active else { return false }
            let switched = record.accountID != nil && record.accountID != account.id
            if switched { record.switchCount += 1 }
            append(switched ? .switched : .selected, "\(strategy.displayName) · \(account.label)")
            record.accountID = account.id
            record.accountLabel = account.label
            record.accountTier = account.session.accountTier
            if var attempts = record.quotaAttempts {
                let modelName = record.filterModel
                let hasPendingStub = attempts.last.map {
                    $0.accountID == account.id && !$0.countedCall && !$0.hitRequestLimit && !$0.hitTokenLimit
                } ?? false
                if !hasPendingStub {
                    attempts.append(QuotaAttemptRecord(
                        accountID: account.id,
                        accountLabel: account.label,
                        accountTier: account.session.accountTier,
                        upstreamModel: modelName,
                        startedAt: date,
                        quotaDay: dayKey,
                        countedCall: false
                    ))
                    record.quotaAttempts = attempts
                }
            }
            lastProgressPublishedMs = elapsedMs
            return true
        }
        if changed { onProgress?(id) }
    }

    func markReplay() {
        let changed = lock.withLock {
            guard record.status == .active else { return false }
            record.accountLabel = "补发缓存"
            append(.selected, "命中补发缓存")
            lastProgressPublishedMs = elapsedMs
            return true
        }
        if changed { onProgress?(id) }
    }

    func add(_ kind: InvocationEvent.Kind, _ detail: String) {
        let changed = lock.withLock {
            guard record.status == .active else { return false }
            append(kind, detail)
            lastProgressPublishedMs = elapsedMs
            return true
        }
        if changed { onProgress?(id) }
    }

    func retry(_ detail: String) {
        let changed = lock.withLock {
            guard record.status == .active else { return false }
            record.retryCount += 1
            append(.retry, detail)
            lastProgressPublishedMs = elapsedMs
            return true
        }
        if changed { onProgress?(id) }
    }

    func signed(in milliseconds: Int) {
        let changed = lock.withLock {
            guard record.status == .active else { return false }
            record.signingMs = RequestRecord.add(record.signingMs ?? 0, milliseconds)
            let formatted = milliseconds < 1_000
                ? "\(milliseconds) ms"
                : String(format: "%.2f s", Double(milliseconds) / 1_000)
            append(.signed, formatted)
            lastProgressPublishedMs = elapsedMs
            return true
        }
        if changed { onProgress?(id) }
    }

    func continued(round: Int, limit: Int64) {
        let changed = lock.withLock {
            guard record.status == .active, round > record.continuationRounds else { return false }
            record.continuationRounds = round
            append(.continued, "第 \(round) 轮 · 输出上限 \(limit.formatted()) tokens")
            lastProgressPublishedMs = elapsedMs
            return true
        }
        if changed { onProgress?(id) }
    }

    func inspectInput(_ request: JSONValue, notify: Bool = true) {
        let hasImage = request["contents"]?.arrayValue?.contains { content in
            content["parts"]?.arrayValue?.contains { part in
                let mime = part["inlineData"]?["mimeType"]?.stringValue ?? part["fileData"]?["mimeType"]?.stringValue
                return mime?.hasPrefix("image/") == true
            } == true
        } == true
        let thinking = request["generationConfig"]?["thinkingConfig"]
        let changed = lock.withLock {
            guard record.status == .active else { return false }
            record.hasImageInput = hasImage
            record.appliedThinkingLevel = thinking?["thinkingLevel"]?.stringValue.map { CaptureText.limited($0, to: 32) }
            record.thinkingBudget = thinking?["thinkingBudget"]?.intValue
            if notify { lastProgressPublishedMs = elapsedMs }
            return notify
        }
        if changed { onProgress?(id) }
    }

    func observe(_ chunk: GeminiDecodedChunk) {
        let shouldNotify = lock.withLock {
            guard record.status == .active else { return false }
            let nowMs = elapsedMs
            let first = record.ttftMs == nil && (!record.stream || chunk.parts.contains {
                $0.text?.isEmpty == false || $0.inlineData != nil || $0.fileData != nil
                    || $0.executableCode != nil || $0.codeExecutionResult != nil
                    || $0.functionCall.map { !$0.name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty } == true
            })
            if first {
                recordFirstContent(record.stream ? "收到上游首段内容" : "收到上游首段响应")
            }
            var emittedEvent = first
            let previousGenerated = record.generatedTokens ?? 0
            if let usage = chunk.usageMetadata {
                record.inputTokens = max(record.inputTokens ?? 0, usage.promptTokenCount)
                if usage.toolUsePromptTokenCount > 0 {
                    record.toolInputTokens = max(record.toolInputTokens ?? 0, usage.toolUsePromptTokenCount)
                }
                record.outputTokens = max(record.outputTokens ?? 0, usage.candidatesTokenCount)
                record.thoughtsTokens = max(record.thoughtsTokens ?? 0, usage.thoughtsTokenCount)
                record.cachedTokens = max(record.cachedTokens ?? 0, usage.cachedContentTokenCount)
                record.totalTokens = max(record.totalTokens ?? 0, usage.totalTokenCount)
                if var attempts = record.quotaAttempts,
                   let idx = attempts.lastIndex(where: { $0.countedCall && $0.accountID == record.accountID }) {
                    attempts[idx].tokens = record.effectiveQuotaTokens
                    record.quotaAttempts = attempts
                }
                let currentGenerated = record.generatedTokens ?? 0
                if currentGenerated > 0 {
                    if record.generationStartMs == nil {
                        record.generationStartMs = nowMs
                        record.generationStartTokens = currentGenerated
                        record.generationEndMs = nowMs
                    } else if currentGenerated > previousGenerated {
                        record.generationEndMs = nowMs
                    }
                }
            }
            if let reason = chunk.finishReason, !reason.isEmpty { record.finishReason = reason }
            if let feedback = chunk.promptFeedback, feedback.isBlocked {
                record.promptBlocked = true
                record.finishReason = feedback.blockReason
            }
            for part in chunk.parts {
                guard let call = part.functionCall,
                      !call.name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { continue }
                if let id = call.id, !id.isEmpty {
                    // Only count IDs we can retain for deduplication.
                    guard toolCallIDs.count < 256,
                          toolCallIDs.insert(CaptureText.limited(id, to: 256)).inserted else { continue }
                }
                record.toolCallCount = (record.toolCallCount ?? 0) + 1
                let name = CaptureText.limited(call.name, to: 128)
                if record.toolNames.count < 32, !record.toolNames.contains(name) { record.toolNames.append(name) }
                append(.tool, name)
                emittedEvent = true
            }
            if let metadata = chunk.groundingMetadata, groundingURLs.count < 256 {
                let previous = groundingURLs.count
                for source in metadata.sourceReferences {
                    groundingURLs.insert(CaptureText.limited(source, to: 2_048))
                    if groundingURLs.count == 256 { break }
                }
                if groundingURLs.count != previous {
                    record.groundingSources = groundingURLs.count
                    if previous == 0 {
                        append(.grounded, "收到搜索来源")
                        emittedEvent = true
                    }
                }
            }
            let throttled = lastProgressPublishedMs == Int.min || (nowMs - lastProgressPublishedMs) >= 250
            if emittedEvent || throttled {
                lastProgressPublishedMs = nowMs
                return true
            }
            return false
        }
        if shouldNotify { onProgress?(id) }
    }

    func setClientFinishReason(_ reason: String?) {
        guard let reason, !reason.isEmpty else { return }
        lock.withLock { record.clientFinishReason = reason }
    }

    func complete(status: RequestStatus, code: Int, errorStatus: String?, error: String?) -> RequestRecord {
        lock.withLock {
            record.status = status
            record.httpStatus = code
            record.durationMs = elapsedMs
            record.errorStatus = errorStatus
            record.errorMessage = error.map { CaptureText.limited(DiagnosticRedaction.sanitize($0), to: 2_048) }
            let result = record.finishReason ?? record.clientFinishReason ?? "HTTP \(code)"
            let detail = record.clientFinishReason.map { $0 == result ? result : "\(result) → \($0)" } ?? result
            append(.finished, detail)
            return record
        }
    }

    private func recordFirstContent(_ detail: String) {
        guard record.ttftMs == nil else { return }
        record.ttftMs = elapsedMs
        append(.firstContent, detail)
    }

    private func append(_ kind: InvocationEvent.Kind, _ detail: String) {
        if record.events.count >= 128 {
            // Retain the beginning and the latest decisions when a long request exceeds the event limit.
            record.events.remove(at: 96)
        }
        record.events.append(InvocationEvent(
            kind: kind, offsetMs: elapsedMs,
            detail: CaptureText.limited(DiagnosticRedaction.sanitize(detail), to: 768)
        ))
    }
}

extension Duration {
    var wholeMilliseconds: Int {
        let value = components
        return Int(value.seconds * 1_000 + value.attoseconds / 1_000_000_000_000_000)
    }
}
