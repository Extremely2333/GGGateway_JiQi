import Combine
import Foundation
import Security

enum SharedKeyStatus: String, Sendable, Equatable {
    case active
    case disabled
    case expired
    case exhausted

    var label: String {
        switch self {
        case .active: return "有效"
        case .disabled: return "已停用"
        case .expired: return "已过期"
        case .exhausted: return "次数用完"
        }
    }
}

struct SharedAPIKey: Identifiable, Codable, Equatable, Sendable {
    var id: String = UUID().uuidString
    var label: String = SharedAPIKeys.defaultLabel
    var code: String = ""
    var enabled: Bool = true
    /// `nil` means unlimited.
    var maxRequests: Int64? = nil
    var usedRequests: Int64 = 0
    /// `nil` means never expires.
    var expiresAt: Date? = nil
    /// `nil` means unlimited.
    var requestsPerMinute: Int? = nil
    /// Estimated input context token limit; `nil` means unlimited.
    var maxInputTokens: Int? = nil
    /// `nil` permits every model, an empty array permits none.
    var allowedModels: [String]? = nil
    /// `nil` permits every account, an empty array permits none.
    var allowedAccounts: [UUID]? = nil
    /// `nil` permits every account tier, an empty array permits none.
    var allowedTiers: [AccountTier]? = nil
    var createdAt: Date = Date()
    var lastUsedAt: Date? = nil
    /// 是否保存该 Key 的请求与响应报文；关闭后只保留调用记录与用量统计。
    var saveCaptures: Bool = true

    enum CodingKeys: String, CodingKey {
        case id, label, code, enabled, maxRequests, usedRequests, expiresAt, requestsPerMinute
        case allowedModels, allowedAccounts, allowedTiers, createdAt, lastUsedAt, saveCaptures, maxInputTokens
    }

    init(
        id: String = UUID().uuidString,
        label: String = SharedAPIKeys.defaultLabel,
        code: String = "",
        enabled: Bool = true,
        maxRequests: Int64? = nil,
        usedRequests: Int64 = 0,
        expiresAt: Date? = nil,
        requestsPerMinute: Int? = nil,
        maxInputTokens: Int? = nil,
        allowedModels: [String]? = nil,
        allowedAccounts: [UUID]? = nil,
        allowedTiers: [AccountTier]? = nil,
        createdAt: Date = Date(),
        lastUsedAt: Date? = nil,
        saveCaptures: Bool = true
    ) {
        self.id = id
        self.label = label
        self.code = code
        self.enabled = enabled
        self.maxRequests = maxRequests
        self.usedRequests = usedRequests
        self.expiresAt = expiresAt
        self.requestsPerMinute = requestsPerMinute
        self.maxInputTokens = maxInputTokens
        self.allowedModels = allowedModels
        self.allowedAccounts = allowedAccounts
        self.allowedTiers = allowedTiers
        self.createdAt = createdAt
        self.lastUsedAt = lastUsedAt
        self.saveCaptures = saveCaptures
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decodeIfPresent(String.self, forKey: .id) ?? UUID().uuidString
        label = try c.decodeIfPresent(String.self, forKey: .label) ?? SharedAPIKeys.defaultLabel
        code = try c.decodeIfPresent(String.self, forKey: .code) ?? ""
        enabled = try c.decodeIfPresent(Bool.self, forKey: .enabled) ?? true
        maxRequests = try c.decodeIfPresent(Int64.self, forKey: .maxRequests)
        usedRequests = try c.decodeIfPresent(Int64.self, forKey: .usedRequests) ?? 0
        expiresAt = try c.decodeIfPresent(Date.self, forKey: .expiresAt)
        requestsPerMinute = try c.decodeIfPresent(Int.self, forKey: .requestsPerMinute)
        maxInputTokens = try c.decodeIfPresent(Int.self, forKey: .maxInputTokens)
        allowedModels = try c.decodeIfPresent([String].self, forKey: .allowedModels)
        allowedAccounts = try c.decodeIfPresent([UUID].self, forKey: .allowedAccounts)
        allowedTiers = try c.decodeIfPresent([AccountTier].self, forKey: .allowedTiers)
        createdAt = try c.decodeIfPresent(Date.self, forKey: .createdAt) ?? Date()
        lastUsedAt = try c.decodeIfPresent(Date.self, forKey: .lastUsedAt)
        saveCaptures = try c.decodeIfPresent(Bool.self, forKey: .saveCaptures) ?? true
    }

    func status(at now: Date = Date()) -> SharedKeyStatus {
        if !enabled { return .disabled }
        if let expiresAt, now >= expiresAt { return .expired }
        if let maxRequests, usedRequests >= maxRequests { return .exhausted }
        return .active
    }

    func allowedModelSet() -> Set<String>? {
        guard let allowedModels else { return nil }
        return Set(allowedModels.map { PlaygroundModelCatalog.canonicalUpstreamModel($0) }.filter { !$0.isEmpty })
    }

    func allowsModel(_ model: String) -> Bool {
        guard let allowed = allowedModelSet() else { return true }
        return allowed.contains(PlaygroundModelCatalog.canonicalUpstreamModel(model))
    }

    func allowsAccount(_ account: AccountProfile) -> Bool {
        if let allowedAccounts, !allowedAccounts.contains(account.id) {
            return false
        }
        if let allowedTiers {
            let tier = account.session.accountTier
            guard tier != .unknown else { return false }
            // 试用订阅与正式订阅共享额度桶：勾选 Pro 时 ProTrial 账号同样可用，Ultra 同理。
            let bucket = tier.quotaTier
            let matched = allowedTiers.contains { allowed in
                allowed == tier || (allowed != .unknown && allowed.quotaTier == bucket)
            }
            if !matched { return false }
        }
        return true
    }

    func normalized() -> SharedAPIKey {
        var copy = self
        copy.label = SharedAPIKeys.normalizeLabel(label)
        copy.code = SharedAPIKeys.normalizeCode(code)
        copy.maxRequests = maxRequests.flatMap { $0 > 0 ? $0 : nil }
        copy.usedRequests = max(0, usedRequests)
        copy.requestsPerMinute = requestsPerMinute.flatMap {
            $0 > 0 ? min($0, SharedAPIKeys.maxRequestsPerMinute) : nil
        }
        copy.maxInputTokens = maxInputTokens.flatMap {
            $0 > 0 ? min($0, InputContextEstimator.maxInputTokens) : nil
        }
        if let models = allowedModels {
            let cleaned = Array(Set(
                models.map { PlaygroundModelCatalog.canonicalUpstreamModel($0) }.filter { !$0.isEmpty }
            )).sorted()
            copy.allowedModels = cleaned
        }
        if let accounts = allowedAccounts {
            var seen = Set<UUID>()
            copy.allowedAccounts = accounts.filter { seen.insert($0).inserted }.sorted { $0.uuidString < $1.uuidString }
        }
        if let tiers = allowedTiers {
            let order: [AccountTier] = [.free, .proTrial, .pro, .ultraTrial, .ultra]
            let valid = Set(tiers.filter { $0 != .unknown })
            copy.allowedTiers = order.filter { valid.contains($0) }
        }
        return copy
    }
}

enum SharedAPIKeys {
    static let prefix = "JiQi-"
    private static let legacyPrefix = "sk-"
    static let codeLength = 32
    static let defaultLabel = "分享 Key"
    static let maxRequestsPerMinute = 1_000_000
    private static let maxLabelLength = 80
    private static let alphabet: [Character] = Array("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789")

    static func generateCode(taken: [String] = []) -> String {
        let used = Set(taken.map(normalizeCode))
        for _ in 0..<16 {
            var randomBytes = [UInt8](repeating: 0, count: codeLength)
            let status = SecRandomCopyBytes(kSecRandomDefault, randomBytes.count, &randomBytes)
            var chars: [Character] = []
            chars.reserveCapacity(codeLength)
            for i in 0..<codeLength {
                let value: Int
                if status == errSecSuccess {
                    value = Int(randomBytes[i]) % alphabet.count
                } else {
                    value = Int.random(in: 0..<alphabet.count)
                }
                chars.append(alphabet[value])
            }
            let candidate = prefix + String(chars)
            if !used.contains(candidate) {
                return candidate
            }
        }
        return prefix + UUID().uuidString.replacingOccurrences(of: "-", with: "")
    }

    static func normalizeCode(_ raw: String) -> String {
        LocalAPIKey.normalized(raw)
    }

    static func validCode(_ raw: String) -> Bool {
        let code = normalizeCode(raw)
        let matchedPrefix = [prefix, legacyPrefix].first { code.hasPrefix($0) }
        guard let matchedPrefix else { return false }
        return code.count > matchedPrefix.count && LocalAPIKey.isValid(code)
    }

    static func normalizeLabel(_ raw: String) -> String {
        let collapsed = raw
            .replacingOccurrences(of: #"[\r\n\t]+"#, with: " ", options: .regularExpression)
            .replacingOccurrences(of: #" {2,}"#, with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let limited = String(collapsed.prefix(maxLabelLength))
        return limited.isEmpty ? defaultLabel : limited
    }

    static func matchCode(keys: [SharedAPIKey], candidates: [String]) -> SharedAPIKey? {
        guard !candidates.isEmpty else { return nil }
        return keys.first { key in
            validCode(key.code) && candidates.contains { candidate in
                LocalAPIKey.matches(key.code, candidate: candidate)
            }
        }
    }
}

enum GatewayIdentity: Equatable, Sendable {
    case owner
    case shared(keyID: String)
}

enum SharedKeyFailure: LocalizedError, Sendable {
    case notFound
    case disabled
    case expired
    case exhausted
    case rateLimited(retryAfterSeconds: Int)
    case modelNotAllowed(String)
    case noAuthorizedAccount

    var statusCode: Int {
        switch self {
        case .rateLimited: return 429
        case .noAuthorizedAccount: return 503
        default: return 403
        }
    }

    var retryAfterSeconds: Int? {
        if case .rateLimited(let seconds) = self { return seconds }
        return nil
    }

    var errorDescription: String? {
        switch self {
        case .notFound: return "分享 Key 不存在或已删除。"
        case .disabled: return "分享 Key 已停用。"
        case .expired: return "分享 Key 已过期。"
        case .exhausted: return "分享 Key 使用次数已用完。"
        case .rateLimited(let seconds): return "分享 Key 请求过于频繁，请 \(seconds) 秒后重试。"
        case .modelNotAllowed(let model): return "分享 Key 不能使用模型：\(model)"
        case .noAuthorizedAccount: return "当前分享 Key 没有可用的授权账号，请检查 Key 的账号权限或账号状态。"
        }
    }
}

struct SharedKeyReservation: Sendable {
    let keyID: String
}

/// Manages shared API keys, persistence, rate limits, and atomic successful-request quota reservations.
final class SharedKeyStore: ObservableObject, @unchecked Sendable {
    @MainActor @Published private(set) var keys: [SharedAPIKey] = []

    private let lock = NSLock()
    private var snapshotKeys: [SharedAPIKey] = []
    private var rateWindows: [String: [TimeInterval]] = [:]
    private var reservedCounts: [String: Int] = [:]

    private let persist: @Sendable ([SharedAPIKey]) -> Void
    private let clock: @Sendable () -> Date
    private let monotonicSeconds: @Sendable () -> TimeInterval

    private static let rateWindowSeconds: TimeInterval = 60.0

    init(
        initial: [SharedAPIKey] = [],
        persist: @escaping @Sendable ([SharedAPIKey]) -> Void = { SessionStore.shared.saveSharedKeys($0) },
        clock: @escaping @Sendable () -> Date = { Date() },
        monotonicSeconds: @escaping @Sendable () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }
    ) {
        let normalized = initial.map { $0.normalized() }
        self.snapshotKeys = normalized
        self.persist = persist
        self.clock = clock
        self.monotonicSeconds = monotonicSeconds
        Task { @MainActor [weak self] in
            self?.keys = normalized
        }
    }

    var currentKeys: [SharedAPIKey] {
        lock.withLock { snapshotKeys }
    }

    func key(withID id: String) -> SharedAPIKey? {
        lock.withLock { snapshotKeys.first { $0.id == id } }
    }

    func matchCode(candidates: [String]) -> SharedAPIKey? {
        lock.withLock { SharedAPIKeys.matchCode(keys: snapshotKeys, candidates: candidates) }
    }

    var hasAnyValidKey: Bool {
        lock.withLock { snapshotKeys.contains { SharedAPIKeys.validCode($0.code) } }
    }

    @discardableResult
    func createKey(masterAPIKey: String, configure: (String) -> SharedAPIKey) -> SharedAPIKey {
        let created: SharedAPIKey = lock.withLock {
            var taken = snapshotKeys.map(\.code)
            taken.append(masterAPIKey)
            let code = SharedAPIKeys.generateCode(taken: taken)
            var key = configure(code).normalized()
            key.code = code
            snapshotKeys.append(key)
            persistLocked()
            return key
        }
        publishSnapshot()
        return created
    }

    func updateKey(id: String, change: (SharedAPIKey) -> SharedAPIKey) {
        lock.withLock {
            snapshotKeys = snapshotKeys.map { existing in
                guard existing.id == id else { return existing }
                var updated = change(existing).normalized()
                updated.id = existing.id
                updated.code = existing.code
                updated.usedRequests = existing.usedRequests
                updated.createdAt = existing.createdAt
                updated.lastUsedAt = existing.lastUsedAt
                return updated
            }
            persistLocked()
        }
        publishSnapshot()
    }

    func deleteKey(id: String) {
        lock.withLock {
            snapshotKeys.removeAll { $0.id == id }
            rateWindows.removeValue(forKey: id)
            persistLocked()
        }
        publishSnapshot()
    }

    func resetUsage(id: String) {
        lock.withLock {
            snapshotKeys = snapshotKeys.map { existing in
                guard existing.id == id else { return existing }
                var copy = existing
                copy.usedRequests = 0
                return copy
            }
            persistLocked()
        }
        publishSnapshot()
    }

    @discardableResult
    func regenerateCode(id: String, masterAPIKey: String) -> String? {
        let generated: String? = lock.withLock {
            guard snapshotKeys.contains(where: { $0.id == id }) else { return nil }
            var taken = snapshotKeys.filter { $0.id != id }.map(\.code)
            taken.append(masterAPIKey)
            let code = SharedAPIKeys.generateCode(taken: taken)
            snapshotKeys = snapshotKeys.map { existing in
                guard existing.id == id else { return existing }
                var copy = existing
                copy.code = code
                return copy
            }
            persistLocked()
            return code
        }
        publishSnapshot()
        return generated
    }

    func clearAll() {
        lock.withLock {
            snapshotKeys.removeAll()
            rateWindows.removeAll()
            reservedCounts.removeAll()
            persistLocked()
        }
        publishSnapshot()
    }

    // MARK: - Gate & Quota Enforcement

    func requireUsable(keyID: String) throws -> SharedAPIKey {
        try lock.withLock {
            try requireUsableLocked(keyID: keyID)
        }
    }

    /// Returns seconds to wait when this attempt exceeds the key's RPM limit, otherwise `nil`.
    func consumeRate(keyID: String) throws -> Int? {
        try lock.withLock {
            let key = try requireUsableLocked(keyID: keyID)
            guard let limit = key.requestsPerMinute else { return nil }
            let now = monotonicSeconds()
            var window = rateWindows[keyID] ?? []
            window.removeAll { now - $0 >= Self.rateWindowSeconds }
            if window.count >= limit {
                rateWindows[keyID] = window
                let earliest = window.first ?? now
                let waitSeconds = max(1.0, earliest + Self.rateWindowSeconds - now)
                return min(60, max(1, Int(ceil(waitSeconds))))
            } else {
                window.append(now)
                rateWindows[keyID] = window
                return nil
            }
        }
    }

    func reserve(keyID: String) throws -> SharedKeyReservation {
        try lock.withLock {
            let key = try requireUsableLocked(keyID: keyID)
            let active = reservedCounts[keyID] ?? 0
            if let maxRequests = key.maxRequests {
                if key.usedRequests >= maxRequests || Int64(active) >= (maxRequests - key.usedRequests) {
                    throw SharedKeyFailure.exhausted
                }
            }
            reservedCounts[keyID] = active + 1
            return SharedKeyReservation(keyID: keyID)
        }
    }

    func settle(_ reservation: SharedKeyReservation, success: Bool) {
        let shouldPublish: Bool = lock.withLock {
            let active = reservedCounts[reservation.keyID] ?? 0
            if active <= 1 {
                reservedCounts.removeValue(forKey: reservation.keyID)
            } else {
                reservedCounts[reservation.keyID] = active - 1
            }
            guard success else { return false }
            let now = clock()
            snapshotKeys = snapshotKeys.map { existing in
                guard existing.id == reservation.keyID else { return existing }
                var copy = existing
                copy.usedRequests = existing.usedRequests == Int64.max ? Int64.max : existing.usedRequests + 1
                copy.lastUsedAt = now
                return copy
            }
            persistLocked()
            return true
        }
        if shouldPublish {
            publishSnapshot()
        }
    }

    private func requireUsableLocked(keyID: String) throws -> SharedAPIKey {
        guard let key = snapshotKeys.first(where: { $0.id == keyID }) else {
            throw SharedKeyFailure.notFound
        }
        switch key.status(at: clock()) {
        case .active: return key
        case .disabled: throw SharedKeyFailure.disabled
        case .expired: throw SharedKeyFailure.expired
        case .exhausted: throw SharedKeyFailure.exhausted
        }
    }

    private func persistLocked() {
        let copy = snapshotKeys
        persist(copy)
    }

    private func publishSnapshot() {
        let copy = lock.withLock { snapshotKeys }
        Task { @MainActor [weak self] in
            self?.keys = copy
        }
    }
}
