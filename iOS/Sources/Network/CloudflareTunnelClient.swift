import Combine
#if canImport(Darwin)
import Darwin
#endif
import Foundation
import Network
import NIOCore
import NIOHPACK
import NIOHTTP2
import NIOTransportServices
import Security

enum CloudflareTunnelPhase: String, Equatable, Sendable {
    case stopped
    case connecting
    case connected
    case reconnecting
    case failed

    var label: String {
        switch self {
        case .stopped: return "未启动"
        case .connecting: return "正在连接"
        case .connected: return "已连接"
        case .reconnecting: return "正在重连"
        case .failed: return "连接失败"
        }
    }
}

struct CloudflareTunnelStatus: Equatable, Sendable {
    var phase: CloudflareTunnelPhase = .stopped
    var location: String = ""
    var hostnames: [String] = []
    var connectionID: String = ""
    var error: String?
    var connectedSince: Date?
    var activeConnections: Int = 0
    var targetConnections: Int = 0
}

struct TunnelEdgeEndpoint: Equatable, Sendable {
    let host: String
    let port: UInt16
    let addresses: [String]

    init(host: String, port: UInt16, addresses: [String] = []) {
        self.host = host
        self.port = port
        self.addresses = addresses
    }
}

final class TunnelBufferBudget: @unchecked Sendable {
    private let lock = NSLock()
    let maxTotalBytes: Int
    private var usedBytes: Int = 0

    init(maxTotalBytes: Int = 32 * 1024 * 1024) {
        self.maxTotalBytes = maxTotalBytes
    }

    var currentBytes: Int {
        lock.withLock { usedBytes }
    }

    func reserve(_ delta: Int) -> Bool {
        guard delta > 0 else { return true }
        return lock.withLock {
            guard usedBytes + delta <= maxTotalBytes else { return false }
            usedBytes += delta
            return true
        }
    }

    func release(_ delta: Int) {
        guard delta > 0 else { return }
        lock.withLock {
            usedBytes = max(0, usedBytes - delta)
        }
    }
}

/// Three-state body buffer ownership guard (pending -> writing -> released).
/// Guarantees budget is never returned while a loopback write still holds the Data buffer.
final class ReleasingBodyTransfer: @unchecked Sendable {
    private enum State {
        case pending
        case writing
        case released
    }

    private let lock = NSLock()
    private var state: State = .pending
    private var data: Data?
    private let onRelease: @Sendable () -> Void

    init(data: Data, onRelease: @escaping @Sendable () -> Void) {
        self.data = data
        self.onRelease = onRelease
    }

    var isReleased: Bool {
        lock.withLock { state == .released }
    }

    func beginWrite() -> Data? {
        lock.withLock {
            guard state == .pending, let data else { return nil }
            state = .writing
            return data
        }
    }

    func finishWrite() {
        let shouldNotify: Bool = lock.withLock {
            guard state == .writing else { return false }
            data = nil
            state = .released
            return true
        }
        if shouldNotify {
            onRelease()
        }
    }

    @discardableResult
    func releaseIfNotWriting() -> Bool {
        let shouldNotify: Bool = lock.withLock {
            guard state == .pending else { return false }
            data = nil
            state = .released
            return true
        }
        if shouldNotify {
            onRelease()
        }
        return shouldNotify
    }
}

final class CloudflareTunnelClient: ObservableObject, @unchecked Sendable {
    @MainActor @Published private(set) var status = CloudflareTunnelStatus()

    private let localPortProvider: @Sendable () -> UInt16?
    private let apiKeyProvider: (@Sendable () -> String)?
    private let sharedAPIKeysProvider: (@Sendable () -> [SharedAPIKey])?
    private let tunnelOriginToken: String?
    private let clientVersion: String
    private let clientArch: String
    let enforceIngressPort: Bool
    let maxConcurrentStreams: Int
    let maxStreamBodyBytes: Int
    let responseBackpressureTimeout: Duration
    let registrationTimeout: Duration
    private let edgeDiscoveryOverride: (@Sendable () async -> [TunnelEdgeEndpoint])?
    private let sniHostOverride: String?
    private let verifyHostname: Bool
    private let onDebug: (@Sendable (String) -> Void)?
    private let logger = DiagnosticLogger.shared

    let bufferBudget: TunnelBufferBudget
    var currentBufferedBytes: Int { bufferBudget.currentBytes }

    static let minConnections = 1
    static let maxConnections = 4

    struct SlotState: Equatable, Sendable {
        var phase: CloudflareTunnelPhase = .connecting
        var location: String = ""
        var connectionID: String = ""
        var error: String?
        var connectedSince: Date?
    }

    private let stateLock = NSLock()
    private var desiredGeneration: UInt64 = 0
    private var statusSequence: UInt64 = 0
    @MainActor private var lastPublishedSequence: UInt64 = 0
    private var lifecycleTask: Task<Void, Never>?
    private var activeDiscoveryTask: Task<[TunnelEdgeEndpoint], Never>?
    private var runnerTasks: [Task<Void, Never>] = []
    private var activeSessions: [Int: TunnelSession] = [:]
    private var activeSlotAddresses: [Int: String] = [:]
    private var activeGroup: NIOTSEventLoopGroup?
    private var backoffWakeups: [Int: PendingCallback<Bool>] = [:]
    private var slotStates: [Int: SlotState] = [:]
    private var targetConnectionCount: Int = 0

    private var appliedVersion: Int = -1
    private var appliedIngress: CloudflareIngressConfig?

    private let pathQueue = DispatchQueue(label: "com.gggateway.app.cftunnel.path", qos: .utility)
    private var pathMonitor: NWPathMonitor?
    private var lastPathSignature: String?
    private var hadUnsatisfiedSinceLastSatisfied = false
    private var reconnectDebounceTask: Task<Void, Never>?

    private static func makeClientIDBytes() -> Data {
        let u = UUID()
        return withUnsafeBytes(of: u.uuid) { Data($0) }
    }

    private static let bodyMethods: Set<String> = ["POST", "PUT", "PATCH", "DELETE"]
    private static let maxRequestHeaderBytes = 64 * 1024
    private static let initialStreamWindowSize = 262_144

    init(
        localPortProvider: @escaping @Sendable () -> UInt16?,
        apiKeyProvider: (@Sendable () -> String)? = nil,
        sharedAPIKeysProvider: (@Sendable () -> [SharedAPIKey])? = nil,
        tunnelOriginToken: String? = nil,
        clientVersion: String = CloudflareCapnpRpc.defaultClientVersion,
        clientArch: String = "darwin_arm64",
        enforceIngressPort: Bool = true,
        maxConcurrentStreams: Int = 64,
        maxStreamBodyBytes: Int = 32 * 1024 * 1024,
        maxTotalBufferBytes: Int = 32 * 1024 * 1024,
        responseBackpressureTimeout: Duration = .seconds(60),
        registrationTimeout: Duration = .seconds(15),
        edgeDiscoveryOverride: (@Sendable () async -> [TunnelEdgeEndpoint])? = nil,
        sniHostOverride: String? = nil,
        verifyHostname: Bool = true,
        onDebug: (@Sendable (String) -> Void)? = nil
    ) {
        self.localPortProvider = localPortProvider
        self.apiKeyProvider = apiKeyProvider
        self.sharedAPIKeysProvider = sharedAPIKeysProvider
        self.tunnelOriginToken = tunnelOriginToken
        self.clientVersion = clientVersion
        self.clientArch = clientArch
        self.enforceIngressPort = enforceIngressPort
        self.maxConcurrentStreams = maxConcurrentStreams
        self.maxStreamBodyBytes = maxStreamBodyBytes
        self.bufferBudget = TunnelBufferBudget(maxTotalBytes: maxTotalBufferBytes)
        self.responseBackpressureTimeout = responseBackpressureTimeout
        self.registrationTimeout = registrationTimeout
        self.edgeDiscoveryOverride = edgeDiscoveryOverride
        self.sniHostOverride = sniHostOverride
        self.verifyHostname = verifyHostname
        self.onDebug = onDebug
    }

    // MARK: - Public Lifecycle

    func start(rawToken: String, connectionCount: Int = 1) throws {
        let token = try CloudflareTunnelToken.parse(rawToken)
        let count = min(Self.maxConnections, max(Self.minConnections, connectionCount))
        let runClientID = Self.makeClientIDBytes()
        let (gen, seq, prevDiscovery): (UInt64, UInt64, Task<[TunnelEdgeEndpoint], Never>?) = stateLock.withLock {
            desiredGeneration &+= 1
            let g = desiredGeneration
            statusSequence &+= 1
            let s = statusSequence
            let d = activeDiscoveryTask
            activeDiscoveryTask = nil
            let previous = lifecycleTask
            let task = Task.detached(priority: .userInitiated) { [weak self] in
                _ = await previous?.value
                guard let self else { return }
                await self.startAfterPrevious(
                    token: token,
                    clientID: runClientID,
                    connectionCount: count,
                    generation: g
                )
            }
            lifecycleTask = task
            return (g, s, d)
        }
        prevDiscovery?.cancel()
        publishStatus(
            CloudflareTunnelStatus(phase: .connecting, activeConnections: 0, targetConnections: count),
            generation: gen,
            sequence: seq
        )
    }

    func stop() async {
        let (stopTask, prevDiscovery): (Task<Void, Never>, Task<[TunnelEdgeEndpoint], Never>?) = stateLock.withLock {
            desiredGeneration &+= 1
            let g = desiredGeneration
            let d = activeDiscoveryTask
            activeDiscoveryTask = nil
            let previous = lifecycleTask
            let task = Task.detached(priority: .userInitiated) { [weak self] in
                _ = await previous?.value
                guard let self else { return }
                await self.stopInternal(updateStatus: true, generation: g)
            }
            lifecycleTask = task
            return (task, d)
        }
        prevDiscovery?.cancel()
        await stopTask.value
    }

    func triggerReconnect() {
        let (sessions, wakeups) = stateLock.withLock {
            (Array(activeSessions.values), Array(backoffWakeups.values))
        }
        for wakeup in wakeups { wakeup.resolve(.success(true)) }
        for session in sessions { session.closeForReconnect() }
    }

    // MARK: - Internal Serialized Lifecycle

    private func startAfterPrevious(
        token: CloudflareTunnelToken,
        clientID: Data,
        connectionCount: Int,
        generation: UInt64
    ) async {
        guard isGenerationCurrent(generation) else { return }
        await stopInternal(updateStatus: false, generation: generation)
        guard isGenerationCurrent(generation) else { return }

        let discovery = Task.detached(priority: .userInitiated) { [weak self] () -> [TunnelEdgeEndpoint] in
            guard let self else { return [] }
            return await self.discoverEdgeEndpoints()
        }
        let registeredDiscovery: Bool = stateLock.withLock {
            guard desiredGeneration == generation else { return false }
            activeDiscoveryTask = discovery
            return true
        }
        if !registeredDiscovery {
            discovery.cancel()
            return
        }
        let resolvedInitialEndpoints = await discovery.value
        stateLock.withLock {
            if activeDiscoveryTask == discovery { activeDiscoveryTask = nil }
        }
        guard isGenerationCurrent(generation) else { return }

        let initialEndpoints = resolvedInitialEndpoints.isEmpty
            ? CloudflareEdgeTLS.fallbackEdgeHosts.map { TunnelEdgeEndpoint(host: $0, port: CloudflareEdgeTLS.defaultEdgePort) }
            : resolvedInitialEndpoints
        let effectiveCount = Self.effectiveConnectionCount(requested: connectionCount, endpoints: initialEndpoints)
        if effectiveCount < connectionCount {
            logger.info("Tunnel", "当前可用边缘地址为 \(effectiveCount) 个，已将隧道连接数调整为 \(effectiveCount) 条")
        }

        let group = NIOTSEventLoopGroup(loopCount: 2, defaultQoS: .userInitiated)
        let initialPublication: (CloudflareTunnelStatus, UInt64)? = stateLock.withLock {
            guard desiredGeneration == generation else { return nil }
            activeGroup = group
            activeSlotAddresses.removeAll()
            targetConnectionCount = effectiveCount
            slotStates.removeAll()
            for idx in 0..<effectiveCount {
                slotStates[idx] = SlotState(phase: .connecting)
            }
            statusSequence &+= 1
            let aggregated = Self.aggregateSlotStates(
                slots: slotStates,
                targetConnections: effectiveCount,
                hostnames: appliedIngress?.forwardHostnames ?? []
            )
            return (aggregated, statusSequence)
        }
        guard let (initialStatus, initialSeq) = initialPublication else {
            try? await group.shutdownGracefully()
            return
        }
        publishStatus(initialStatus, generation: generation, sequence: initialSeq)

        var tasks: [Task<Void, Never>] = []
        tasks.reserveCapacity(effectiveCount)
        for connIndex in 0..<effectiveCount {
            let task = Task.detached(priority: .userInitiated) { [weak self] in
                if connIndex > 0 {
                    do {
                        try await Task.sleep(for: .milliseconds(connIndex * 150))
                    } catch {
                        return
                    }
                }
                guard let self else { return }
                await self.runSlotLoop(
                    token: token,
                    clientID: clientID,
                    connIndex: connIndex,
                    totalSlots: effectiveCount,
                    initialEndpoints: initialEndpoints,
                    group: group,
                    generation: generation
                )
            }
            tasks.append(task)
        }
        stateLock.withLock {
            runnerTasks = tasks
        }
        startPathMonitor()
    }

    private func stopInternal(updateStatus: Bool, generation: UInt64) async {
        stopPathMonitor()
        let (sessions, runners, group, wakeups) = stateLock.withLock {
            () -> ([TunnelSession], [Task<Void, Never>], NIOTSEventLoopGroup?, [PendingCallback<Bool>]) in
            let s = Array(activeSessions.values)
            activeSessions.removeAll()
            activeSlotAddresses.removeAll()
            let r = runnerTasks
            runnerTasks.removeAll()
            let g = activeGroup
            activeGroup = nil
            let w = Array(backoffWakeups.values)
            backoffWakeups.removeAll()
            slotStates.removeAll()
            targetConnectionCount = 0
            appliedVersion = -1
            appliedIngress = nil
            return (s, r, g, w)
        }
        for wakeup in wakeups { wakeup.resolve(.success(false)) }
        if !sessions.isEmpty {
            await withTaskGroup(of: Void.self) { taskGroup in
                for session in sessions {
                    taskGroup.addTask { await session.gracefulClose() }
                }
            }
        }
        for runner in runners { runner.cancel() }
        for runner in runners { _ = await runner.value }
        if let group {
            try? await group.shutdownGracefully()
        }
        if updateStatus {
            let stoppedSeq: UInt64? = stateLock.withLock {
                guard desiredGeneration == generation else { return nil }
                statusSequence &+= 1
                return statusSequence
            }
            if let stoppedSeq {
                await MainActor.run { [weak self] in
                    guard let self, self.isGenerationCurrent(generation) else { return }
                    guard stoppedSeq > self.lastPublishedSequence else { return }
                    self.lastPublishedSequence = stoppedSeq
                    self.status = CloudflareTunnelStatus(phase: .stopped)
                }
            }
        }
    }

    private func updateSlotState(generation: UInt64, connIndex: Int, state: SlotState) {
        let publication: (CloudflareTunnelStatus, UInt64)? = stateLock.withLock {
            guard desiredGeneration == generation, slotStates[connIndex] != nil else { return nil }
            slotStates[connIndex] = state
            statusSequence &+= 1
            let aggregated = Self.aggregateSlotStates(
                slots: slotStates,
                targetConnections: targetConnectionCount,
                hostnames: appliedIngress?.forwardHostnames ?? []
            )
            return (aggregated, statusSequence)
        }
        if let (aggregated, seq) = publication {
            publishStatus(aggregated, generation: generation, sequence: seq)
        }
    }

    static func aggregateSlotStates(
        slots: [Int: SlotState],
        targetConnections: Int,
        hostnames: [String]
    ) -> CloudflareTunnelStatus {
        guard targetConnections > 0, !slots.isEmpty else {
            return CloudflareTunnelStatus(phase: .stopped)
        }
        let ordered = (0..<targetConnections).compactMap { slots[$0] }
        guard !ordered.isEmpty else {
            return CloudflareTunnelStatus(phase: .stopped)
        }
        let connected = ordered.filter { $0.phase == .connected }
        if !connected.isEmpty {
            var seenLocations: Set<String> = []
            var locations: [String] = []
            for slot in connected where !slot.location.isEmpty {
                if seenLocations.insert(slot.location).inserted {
                    locations.append(slot.location)
                }
            }
            let earliest = connected.compactMap(\.connectedSince).min()
            return CloudflareTunnelStatus(
                phase: .connected,
                location: locations.joined(separator: ", "),
                hostnames: hostnames,
                connectionID: connected[0].connectionID,
                error: nil,
                connectedSince: earliest,
                activeConnections: connected.count,
                targetConnections: targetConnections
            )
        }
        if ordered.allSatisfy({ $0.phase == .failed }) {
            return CloudflareTunnelStatus(
                phase: .failed,
                hostnames: hostnames,
                error: ordered.compactMap(\.error).first,
                activeConnections: 0,
                targetConnections: targetConnections
            )
        }
        if ordered.contains(where: { $0.phase == .reconnecting }) {
            return CloudflareTunnelStatus(
                phase: .reconnecting,
                hostnames: hostnames,
                error: ordered.compactMap(\.error).first,
                activeConnections: 0,
                targetConnections: targetConnections
            )
        }
        return CloudflareTunnelStatus(
            phase: .connecting,
            hostnames: hostnames,
            activeConnections: 0,
            targetConnections: targetConnections
        )
    }

    private func isGenerationCurrent(_ generation: UInt64) -> Bool {
        stateLock.withLock { desiredGeneration == generation }
    }

    private func publishStatus(_ newStatus: CloudflareTunnelStatus, generation: UInt64? = nil, sequence: UInt64) {
        Task { @MainActor [weak self] in
            guard let self else { return }
            if let generation, !self.isGenerationCurrent(generation) { return }
            guard sequence > self.lastPublishedSequence else { return }
            self.lastPublishedSequence = sequence
            self.status = newStatus
        }
    }

    private func updateStatus(
        generation: UInt64? = nil,
        sequence: UInt64,
        _ transform: @escaping @Sendable (inout CloudflareTunnelStatus) -> Void
    ) {
        Task { @MainActor [weak self] in
            guard let self else { return }
            if let generation, !self.isGenerationCurrent(generation) { return }
            guard sequence > self.lastPublishedSequence else { return }
            self.lastPublishedSequence = sequence
            var copy = self.status
            transform(&copy)
            self.status = copy
        }
    }

    // MARK: - Network Change Monitoring

    private func startPathMonitor() {
        pathQueue.async { [weak self] in
            guard let self, self.pathMonitor == nil else { return }
            self.lastPathSignature = nil
            self.hadUnsatisfiedSinceLastSatisfied = false
            let monitor = NWPathMonitor()
            monitor.pathUpdateHandler = { [weak self] path in
                guard let self else { return }
                if path.status != .satisfied {
                    self.hadUnsatisfiedSinceLastSatisfied = true
                    return
                }
                let sig = path.availableInterfaces
                    .map { "\($0.type)-\($0.index)" }
                    .sorted()
                    .joined(separator: ",")
                let previous = self.lastPathSignature
                let hadLoss = self.hadUnsatisfiedSinceLastSatisfied
                self.lastPathSignature = sig
                self.hadUnsatisfiedSinceLastSatisfied = false
                if let previous, previous != sig || hadLoss {
                    self.schedulePathReconnect()
                }
            }
            monitor.start(queue: self.pathQueue)
            self.pathMonitor = monitor
        }
    }

    private func stopPathMonitor() {
        pathQueue.async { [weak self] in
            guard let self else { return }
            self.reconnectDebounceTask?.cancel()
            self.reconnectDebounceTask = nil
            self.pathMonitor?.cancel()
            self.pathMonitor = nil
            self.lastPathSignature = nil
            self.hadUnsatisfiedSinceLastSatisfied = false
        }
    }

    private func schedulePathReconnect() {
        reconnectDebounceTask?.cancel()
        reconnectDebounceTask = Task.detached(priority: .utility) { [weak self] in
            do { try await Task.sleep(for: .seconds(1)) } catch { return }
            guard let self, !Task.isCancelled else { return }
            let stillRunning = self.stateLock.withLock { self.activeGroup != nil }
            guard stillRunning else { return }
            let active = await MainActor.run {
                let p = self.status.phase
                return p == .connected || p == .connecting || p == .reconnecting
            }
            guard active else { return }
            self.logger.info("Tunnel", "检测到网络切换，正在重连 Cloudflare 隧道")
            self.triggerReconnect()
        }
    }

    // MARK: - Connection Loop

    private enum SessionOutcome: Sendable {
        case stopped
        case failed(message: String, retryable: Bool, retryAfterSeconds: TimeInterval?, duplicateEdge: Bool = false)
    }

    static func isDuplicateConnectionCause(_ cause: String) -> Bool {
        let lower = cause.lowercased()
        return lower.contains("edupconn")
            || lower.contains("duplicate connection")
            || lower.contains("already connected")
    }

    static func effectiveConnectionCount(requested: Int, endpoints: [TunnelEdgeEndpoint]) -> Int {
        let clamped = min(maxConnections, max(minConnections, requested))
        let distinctAddresses = Set(endpoints.flatMap(\.addresses))
        guard !distinctAddresses.isEmpty else { return clamped }
        return max(minConnections, min(clamped, distinctAddresses.count))
    }

    static func mergeAddressesPreferringIPv4(_ lists: [[String]]) -> [String] {
        var ipv4: [String] = []
        var ipv6: [String] = []
        var other: [String] = []
        var seen = Set<String>()
        for list in lists {
            for raw in list {
                let ip = raw.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !ip.isEmpty, seen.insert(ip).inserted else { continue }
                if IPv4Address(ip) != nil {
                    ipv4.append(ip)
                } else if IPv6Address(ip) != nil {
                    ipv6.append(ip)
                } else {
                    other.append(ip)
                }
            }
        }
        return ipv4 + ipv6 + other
    }

    static func selectEdgeTarget(
        endpoints: [TunnelEdgeEndpoint],
        connIndex: Int,
        attempt: Int,
        hostAttempts: inout [String: Int],
        inUseAddresses: Set<String>,
        excludedAddresses: Set<String>
    ) -> (endpoint: TunnelEdgeEndpoint, connectHost: String) {
        guard !endpoints.isEmpty else {
            let fallback = TunnelEdgeEndpoint(host: CloudflareEdgeTLS.fallbackEdgeHosts[0], port: CloudflareEdgeTLS.defaultEdgePort)
            return (fallback, fallback.host)
        }
        let primaryIndex = (connIndex + attempt) % endpoints.count
        let primary = endpoints[primaryIndex]
        let hostTry = hostAttempts[primary.host] ?? 0
        hostAttempts[primary.host] = hostTry + 1

        func pickUnused(in ep: TunnelEdgeEndpoint, start: Int, allowExcluded: Bool) -> String? {
            guard !ep.addresses.isEmpty else { return nil }
            let addrs = ep.addresses
            let base = start % addrs.count
            for offset in 0..<addrs.count {
                let candidate = addrs[(base + offset) % addrs.count]
                if !inUseAddresses.contains(candidate) && (allowExcluded || !excludedAddresses.contains(candidate)) {
                    return candidate
                }
            }
            return nil
        }

        if let chosen = pickUnused(in: primary, start: connIndex + hostTry, allowExcluded: false) {
            return (primary, chosen)
        }
        for step in 1..<endpoints.count {
            let alt = endpoints[(primaryIndex + step) % endpoints.count]
            let altTry = hostAttempts[alt.host] ?? 0
            if let chosen = pickUnused(in: alt, start: connIndex + altTry, allowExcluded: false) {
                hostAttempts[alt.host] = altTry + 1
                return (alt, chosen)
            }
        }
        if let chosen = pickUnused(in: primary, start: connIndex + hostTry, allowExcluded: true) {
            return (primary, chosen)
        }
        for step in 1..<endpoints.count {
            let alt = endpoints[(primaryIndex + step) % endpoints.count]
            let altTry = hostAttempts[alt.host] ?? 0
            if let chosen = pickUnused(in: alt, start: connIndex + altTry, allowExcluded: true) {
                hostAttempts[alt.host] = altTry + 1
                return (alt, chosen)
            }
        }
        if !primary.addresses.isEmpty {
            return (primary, primary.addresses[(connIndex + hostTry) % primary.addresses.count])
        }
        return (primary, primary.host)
    }

    private func runSlotLoop(
        token: CloudflareTunnelToken,
        clientID: Data,
        connIndex: Int,
        totalSlots: Int,
        initialEndpoints: [TunnelEdgeEndpoint],
        group: NIOTSEventLoopGroup,
        generation: UInt64
    ) async {
        var attempt = 0
        var duplicateRetries = 0
        var hostAttempts: [String: Int] = [:]
        var excludedAddresses = Set<String>()
        var cachedEndpoints: [TunnelEdgeEndpoint] = initialEndpoints
        let slotTag = totalSlots > 1 ? "[\(connIndex + 1)/\(totalSlots)] " : ""

        while !Task.isCancelled && isGenerationCurrent(generation) {
            if cachedEndpoints.isEmpty || (attempt > 0 && attempt % 4 == 0) {
                let refreshed = await discoverEdgeEndpoints()
                if Task.isCancelled || !isGenerationCurrent(generation) { break }
                if !refreshed.isEmpty {
                    cachedEndpoints = refreshed
                    excludedAddresses.removeAll()
                }
            }
            if cachedEndpoints.isEmpty {
                cachedEndpoints = CloudflareEdgeTLS.fallbackEdgeHosts.map {
                    TunnelEdgeEndpoint(host: $0, port: CloudflareEdgeTLS.defaultEdgePort)
                }
            }
            guard !Task.isCancelled && isGenerationCurrent(generation) else { break }
            let (endpoint, connectHost): (TunnelEdgeEndpoint, String) = stateLock.withLock {
                var inUse = Set<String>()
                for (slot, addr) in activeSlotAddresses where slot != connIndex {
                    inUse.insert(addr)
                }
                let picked = Self.selectEdgeTarget(
                    endpoints: cachedEndpoints,
                    connIndex: connIndex,
                    attempt: attempt,
                    hostAttempts: &hostAttempts,
                    inUseAddresses: inUse,
                    excludedAddresses: excludedAddresses
                )
                activeSlotAddresses[connIndex] = picked.connectHost
                return picked
            }
            if attempt > 0 {
                updateSlotState(generation: generation, connIndex: connIndex, state: SlotState(phase: .reconnecting))
            }
            let addrLabel = connectHost != endpoint.host
                ? "\(endpoint.host) (\(connectHost)):\(endpoint.port)"
                : "\(endpoint.host):\(endpoint.port)"
            logger.info("Tunnel", "正在连接 Cloudflare 边缘节点 \(slotTag)\(addrLabel)（第 \(attempt + 1) 次尝试）")
            onDebug?("Connecting \(slotTag)to \(addrLabel) (attempt \(attempt + 1))")

            let session = TunnelSession(
                client: self,
                token: token,
                clientID: clientID,
                connIndex: connIndex,
                totalSlots: totalSlots,
                endpoint: endpoint,
                connectHost: connectHost,
                sniHost: sniHostOverride ?? CloudflareEdgeTLS.http2SNI,
                verifyHostname: verifyHostname,
                group: group,
                attempt: attempt,
                generation: generation
            )
            stateLock.withLock { activeSessions[connIndex] = session }

            let outcome = await session.run()
            session.forceCloseChannel()
            stateLock.withLock {
                if activeSessions[connIndex] === session { activeSessions.removeValue(forKey: connIndex) }
                if activeSlotAddresses[connIndex] == connectHost { activeSlotAddresses.removeValue(forKey: connIndex) }
            }

            if Task.isCancelled || !isGenerationCurrent(generation) { break }

            switch outcome {
            case .stopped:
                return
            case .failed(let message, let retryable, let retryAfter, let duplicateEdge):
                let prefix = slotTag.isEmpty ? "" : " \(slotTag)"
                if duplicateEdge {
                    excludedAddresses.insert(connectHost)
                    duplicateRetries += 1
                    logger.info("Tunnel", "隧道连接\(prefix)命中有同隧道连接的边缘节点，切换其他边缘地址重试")
                    onDebug?("Session \(slotTag)duplicate edge \(connectHost); rotating address")
                    attempt += 1
                    let backoffSeconds = min(3.0, 0.5 * Double(duplicateRetries))
                    updateSlotState(
                        generation: generation,
                        connIndex: connIndex,
                        state: SlotState(phase: .reconnecting)
                    )
                    let woken = await sleepOrWakeup(connIndex: connIndex, seconds: backoffSeconds)
                    if woken {
                        attempt = 0
                        duplicateRetries = 0
                        excludedAddresses.removeAll()
                        cachedEndpoints = []
                    }
                    continue
                }
                duplicateRetries = 0
                logger.warn("Tunnel", "隧道连接中断\(prefix)：\(message)")
                onDebug?("Session \(slotTag)failed (retryable=\(retryable)): \(message)")
                if !retryable {
                    updateSlotState(
                        generation: generation,
                        connIndex: connIndex,
                        state: SlotState(phase: .failed, error: message)
                    )
                    return
                }
                attempt = session.wasConnected ? 0 : (attempt + 1)
                if session.wasConnected {
                    excludedAddresses.removeAll()
                }
                let backoffSeconds = retryAfter ?? min(30.0, Double(1 << min(attempt, 5)))
                updateSlotState(
                    generation: generation,
                    connIndex: connIndex,
                    state: SlotState(phase: .reconnecting, error: message)
                )
                let woken = await sleepOrWakeup(connIndex: connIndex, seconds: backoffSeconds)
                if woken {
                    attempt = 0
                    excludedAddresses.removeAll()
                    cachedEndpoints = []
                }
            }
        }
    }

    private func sleepOrWakeup(connIndex: Int, seconds: TimeInterval) async -> Bool {
        let callback = PendingCallback<Bool>()
        stateLock.withLock { backoffWakeups[connIndex] = callback }
        defer {
            stateLock.withLock {
                if backoffWakeups[connIndex] === callback { backoffWakeups.removeValue(forKey: connIndex) }
            }
        }
        let deadline = ContinuousClock.now + .milliseconds(Int(max(100, seconds * 1000)))
        struct BackoffExpired: Error {}
        do {
            return try await callback.value(deadline: deadline, timeoutError: BackoffExpired())
        } catch is BackoffExpired {
            return false
        } catch {
            return false
        }
    }

    private func discoverEdgeEndpoints() async -> [TunnelEdgeEndpoint] {
        if let override = edgeDiscoveryOverride {
            let discovered = await override()
            guard !Task.isCancelled else { return [] }
            if !discovered.isEmpty { return discovered }
        }
        guard !Task.isCancelled else { return [] }
        let dohEndpoints = await queryDohSRV()
        guard !Task.isCancelled else { return [] }
        let baseEndpoints = dohEndpoints.isEmpty
            ? CloudflareEdgeTLS.fallbackEdgeHosts.map { TunnelEdgeEndpoint(host: $0, port: CloudflareEdgeTLS.defaultEdgePort) }
            : dohEndpoints
        return await withTaskGroup(of: (Int, TunnelEdgeEndpoint).self) { group in
            for (idx, ep) in baseEndpoints.enumerated() {
                group.addTask { [self] in
                    let addrs = ep.addresses.isEmpty ? await self.resolveEdgeAddresses(for: ep.host) : ep.addresses
                    return (idx, TunnelEdgeEndpoint(host: ep.host, port: ep.port, addresses: addrs))
                }
            }
            var resolved = baseEndpoints
            for await (idx, ep) in group {
                resolved[idx] = ep
            }
            return resolved
        }
    }

    private func resolveEdgeAddresses(for host: String) async -> [String] {
        if IPv4Address(host) != nil || IPv6Address(host) != nil {
            return [host]
        }
        async let dohIPv4 = queryDohAddresses(for: host, recordType: "A")
        async let dohIPv6 = queryDohAddresses(for: host, recordType: "AAAA")
        let (v4, v6) = await (dohIPv4, dohIPv6)
        let dohMerged = Self.mergeAddressesPreferringIPv4([v4, v6])
        if !dohMerged.isEmpty || Task.isCancelled {
            return dohMerged
        }
        let systemAddrs = await resolveSystemAddressesCancellable(for: host, timeout: .seconds(3))
        return Self.mergeAddressesPreferringIPv4([systemAddrs])
    }

    private func resolveSystemAddressesCancellable(for host: String, timeout: Duration) async -> [String] {
        let reply = PendingCallback<[String]>()
        DispatchQueue.global(qos: .utility).async {
            let addrs = Self.resolveSystemAddressesPreferringIPv4(for: host)
            reply.resolve(.success(addrs))
        }
        struct DNSTimeout: Error {}
        return await withTaskCancellationHandler {
            (try? await reply.value(deadline: .now + timeout, timeoutError: DNSTimeout())) ?? []
        } onCancel: {
            reply.resolve(.success([]))
        }
    }

    private func queryDohAddresses(for host: String, recordType: String) async -> [String] {
        guard let encoded = host.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed),
              let url = URL(string: "https://cloudflare-dns.com/dns-query?name=\(encoded)&type=\(recordType)") else {
            return []
        }
        var request = URLRequest(url: url)
        request.timeoutInterval = 4
        request.setValue("application/dns-json", forHTTPHeaderField: "Accept")
        do {
            let (data, response) = try await URLSession.shared.data(for: request)
            guard let http = response as? HTTPURLResponse, (200...299).contains(http.statusCode),
                  let parsed = try? JSONValue.parse(data),
                  let answers = parsed["Answer"]?.arrayValue else {
                return []
            }
            var seen = Set<String>()
            var result: [String] = []
            for item in answers {
                guard let ip = item["data"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines) else { continue }
                let valid = recordType == "A" ? (IPv4Address(ip) != nil) : (IPv6Address(ip) != nil)
                guard valid else { continue }
                if seen.insert(ip).inserted {
                    result.append(ip)
                }
            }
            return result
        } catch {
            return []
        }
    }

    private static func resolveSystemAddressesPreferringIPv4(for host: String) -> [String] {
        #if canImport(Darwin)
        var hints = addrinfo(
            ai_flags: 0,
            ai_family: AF_UNSPEC,
            ai_socktype: SOCK_STREAM,
            ai_protocol: IPPROTO_TCP,
            ai_addrlen: 0,
            ai_canonname: nil,
            ai_addr: nil,
            ai_next: nil
        )
        var res: UnsafeMutablePointer<addrinfo>?
        guard getaddrinfo(host, nil, &hints, &res) == 0, let head = res else {
            return []
        }
        defer { freeaddrinfo(head) }
        var ipv4: [String] = []
        var ipv6: [String] = []
        var seen = Set<String>()
        var cursor: UnsafeMutablePointer<addrinfo>? = head
        while let info = cursor {
            if let sa = info.pointee.ai_addr {
                var buf = [CChar](repeating: 0, count: Int(INET6_ADDRSTRLEN))
                if info.pointee.ai_family == AF_INET {
                    var addr = sa.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { $0.pointee.sin_addr }
                    if inet_ntop(AF_INET, &addr, &buf, socklen_t(INET6_ADDRSTRLEN)) != nil {
                        let ip = String(decoding: buf.prefix(while: { $0 != 0 }).map(UInt8.init(bitPattern:)), as: UTF8.self)
                        if seen.insert(ip).inserted { ipv4.append(ip) }
                    }
                } else if info.pointee.ai_family == AF_INET6 {
                    var addr = sa.withMemoryRebound(to: sockaddr_in6.self, capacity: 1) { $0.pointee.sin6_addr }
                    if inet_ntop(AF_INET6, &addr, &buf, socklen_t(INET6_ADDRSTRLEN)) != nil {
                        let ip = String(decoding: buf.prefix(while: { $0 != 0 }).map(UInt8.init(bitPattern:)), as: UTF8.self)
                        if seen.insert(ip).inserted { ipv6.append(ip) }
                    }
                }
            }
            cursor = info.pointee.ai_next
        }
        return ipv4 + ipv6
        #else
        return []
        #endif
    }

    private func queryDohSRV() async -> [TunnelEdgeEndpoint] {
        guard let url = URL(string: "https://cloudflare-dns.com/dns-query?name=\(CloudflareEdgeTLS.srvRecord)&type=SRV") else {
            return []
        }
        var request = URLRequest(url: url)
        request.timeoutInterval = 6
        request.setValue("application/dns-json", forHTTPHeaderField: "Accept")
        do {
            let (data, response) = try await URLSession.shared.data(for: request)
            guard let http = response as? HTTPURLResponse, (200...299).contains(http.statusCode),
                  let parsed = try? JSONValue.parse(data),
                  let answers = parsed["Answer"]?.arrayValue else {
                return []
            }
            var seen = Set<String>()
            var result: [TunnelEdgeEndpoint] = []
            for item in answers {
                guard let record = item["data"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines) else { continue }
                let parts = record.split(whereSeparator: { $0.isWhitespace })
                guard parts.count >= 4 else { continue }
                let port = UInt16(parts[2]) ?? CloudflareEdgeTLS.defaultEdgePort
                let target = String(parts[3]).trimmingCharacters(in: CharacterSet(charactersIn: "."))
                guard !target.isEmpty else { continue }
                let key = "\(target):\(port)"
                if seen.insert(key).inserted {
                    result.append(TunnelEdgeEndpoint(host: target, port: port))
                }
            }
            return result
        } catch {
            return []
        }
    }

    // MARK: - Remote Configuration Application

    func currentIngressConfig() -> CloudflareIngressConfig? {
        stateLock.withLock { appliedIngress }
    }

    func applyRemoteConfig(_ rawJSON: String, generation: UInt64? = nil) -> String {
        let rootObj = (try? JSONValue.parse(rawJSON))?.objectValue
        let (reply, statusToPublish, generationToPublish, publishSeq, hostnamesFallback, logMessage, isWarning) = stateLock.withLock {
            () -> (String, CloudflareTunnelStatus?, UInt64?, UInt64?, [String]?, String?, Bool) in
            if let generation, desiredGeneration != generation {
                return (
                    encodeConfigReply(version: appliedVersion, error: "Tunnel session superseded"),
                    nil,
                    nil,
                    nil,
                    nil,
                    nil,
                    false
                )
            }
            guard let rootObj else {
                let msg = "Invalid configuration JSON"
                return (
                    encodeConfigReply(version: appliedVersion, error: msg),
                    nil,
                    nil,
                    nil,
                    nil,
                    "已拒绝无效的 Cloudflare 路由配置：\(msg)",
                    true
                )
            }
            let incomingVersion = rootObj["version"]?.intValue ?? 0
            if appliedVersion >= incomingVersion {
                return (encodeConfigReply(version: appliedVersion, error: nil), nil, nil, nil, nil, nil, false)
            }
            do {
                let parsed = try CloudflareIngressConfig.parse(rawJSON)
                appliedVersion = incomingVersion
                appliedIngress = parsed
                let hosts = parsed.forwardHostnames
                let note = hosts.isEmpty
                    ? "已应用 Cloudflare 路由配置（v\(incomingVersion)），当前无已发布公网域名"
                    : "已应用 Cloudflare 路由配置（v\(incomingVersion)）：\(hosts.joined(separator: ", "))"
                statusSequence &+= 1
                let seq = statusSequence
                let aggregated: CloudflareTunnelStatus? = targetConnectionCount > 0
                    ? Self.aggregateSlotStates(slots: slotStates, targetConnections: targetConnectionCount, hostnames: hosts)
                    : nil
                return (
                    encodeConfigReply(version: appliedVersion, error: nil),
                    aggregated,
                    generation ?? (targetConnectionCount > 0 ? desiredGeneration : nil),
                    seq,
                    aggregated == nil ? hosts : nil,
                    note,
                    false
                )
            } catch {
                let msg = error.localizedDescription
                return (
                    encodeConfigReply(version: appliedVersion, error: msg),
                    nil,
                    nil,
                    nil,
                    nil,
                    "已拒绝不支持的 Cloudflare 路由配置（v\(incomingVersion)）：\(msg)",
                    true
                )
            }
        }
        if let logMessage {
            if isWarning {
                logger.warn("Tunnel", logMessage)
            } else {
                logger.info("Tunnel", logMessage)
            }
        }
        if let statusToPublish, let publishSeq {
            publishStatus(statusToPublish, generation: generationToPublish, sequence: publishSeq)
        } else if let hostnamesFallback, let publishSeq {
            updateStatus(generation: generationToPublish, sequence: publishSeq) { $0.hostnames = hostnamesFallback }
        }
        return reply
    }

    private func encodeConfigReply(version: Int, error: String?) -> String {
        var obj: [String: JSONValue] = ["lastAppliedVersion": .int(Int64(version))]
        if let error {
            obj["err"] = .string(error)
        }
        return JSONValue.object(obj).encodedString()
    }

    struct SanitizedRequestHeaders: Equatable, Sendable {
        let method: String
        let target: ParsedTunnelRequestTarget
        let incomingHost: String
        let declaredContentLength: Int?
        let headers: [(String, String)]

        static func == (lhs: SanitizedRequestHeaders, rhs: SanitizedRequestHeaders) -> Bool {
            lhs.method == rhs.method
                && lhs.target == rhs.target
                && lhs.incomingHost == rhs.incomingHost
                && lhs.declaredContentLength == rhs.declaredContentLength
                && lhs.headers.count == rhs.headers.count
                && zip(lhs.headers, rhs.headers).allSatisfy { $0.0 == $1.0 && $0.1 == $1.1 }
        }
    }

    enum RequestHeaderValidationError: Error, Equatable, Sendable {
        case invalid(status: Int, message: String)
    }

    /// Parses and validates incoming HTTP/2 request headers from Cloudflare Edge:
    /// HTTP/2 pseudo-headers (`:method`, `:path`, `:scheme`, `:authority`) are handled BEFORE regular header validation,
    /// while serialized user headers in `cf-cloudflared-request-headers` are strictly validated as HTTP/1.1 headers.
    static func parseIncomingRequestHeaders(_ pairs: [(String, String)]) -> Result<SanitizedRequestHeaders, RequestHeaderValidationError> {
        parseIncomingRequestHeaders(HPACKHeaders(pairs))
    }

    static func parseIncomingRequestHeaders(_ h: HPACKHeaders) -> Result<SanitizedRequestHeaders, RequestHeaderValidationError> {
        let method = (h.first(name: ":method") ?? "GET").uppercased()
        let rawPath = h.first(name: ":path") ?? "/"
        guard let target = CloudflareIngressConfig.parseCanonicalTarget(rawPath, method: method) else {
            return .failure(.invalid(status: 400, message: "Invalid request path"))
        }

        var incomingHost = (h.first(name: ":authority") ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        var headerBytes = 0
        var declaredContentLength: Int?
        var requestHeaders: [(String, String)] = []

        func acceptUserHeader(name: String, value: String) -> RequestHeaderValidationError? {
            guard isValidHeaderName(name), isValidHeaderValue(value) else {
                return .invalid(status: 400, message: "Invalid HTTP header")
            }
            let lower = name.lowercased()
            if lower == "host" {
                if incomingHost.isEmpty { incomingHost = value.trimmingCharacters(in: .whitespacesAndNewlines) }
                return nil
            }
            if lower == "content-length" {
                let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !trimmed.isEmpty, trimmed.utf8.allSatisfy({ (48...57).contains($0) }),
                      let parsedLen = Int(trimmed), parsedLen >= 0 else {
                    return .invalid(status: 400, message: "Invalid Content-Length")
                }
                declaredContentLength = parsedLen
                return nil
            }
            if lower == "connection" || lower == "transfer-encoding" || lower == "keep-alive"
                || lower == "proxy-connection" || lower == "upgrade" || lower == "te" || lower == "expect"
                || lower == LocalHTTPServer.tunnelOriginHeader
                || CloudflareHeaderCodec.isControlHeader(lower) {
                return nil
            }
            headerBytes += name.utf8.count + value.utf8.count + 4
            if headerBytes > maxRequestHeaderBytes {
                return .invalid(status: 431, message: "Request headers exceed 64 KiB")
            }
            requestHeaders.append((name, value))
            return nil
        }

        for (name, value, _) in h {
            // Skip HTTP/2 pseudo-headers before regular HTTP/1.1 header name validation.
            if name.hasPrefix(":") { continue }
            let lower = name.lowercased()
            if lower == CloudflareHeaderCodec.requestUserHeaders {
                for (uName, uVal) in CloudflareHeaderCodec.deserializeHeaders(value) {
                    if let err = acceptUserHeader(name: uName, value: uVal) {
                        return .failure(err)
                    }
                }
                continue
            }
            if CloudflareHeaderCodec.isControlHeader(lower) { continue }
            if let err = acceptUserHeader(name: name, value: value) {
                return .failure(err)
            }
        }

        return .success(SanitizedRequestHeaders(
            method: method,
            target: target,
            incomingHost: incomingHost,
            declaredContentLength: declaredContentLength,
            headers: requestHeaders
        ))
    }

    private static func isValidHeaderName(_ name: String) -> Bool {
        guard !name.isEmpty else { return false }
        return name.utf8.allSatisfy { b in
            b > 0x20 && b < 0x7F && b != 0x3A // printable ASCII, no space or ':'
        }
    }

    private static func isValidHeaderValue(_ value: String) -> Bool {
        value.utf8.allSatisfy { b in
            b == 0x09 || (b >= 0x20 && b != 0x7F) // no CR, LF, NUL, DEL
        }
    }

    // MARK: - Early Auth Helper

    static func isAuthorizedTunnelRequest(
        method: String,
        target: ParsedTunnelRequestTarget,
        headers: [(String, String)],
        expectedAPIKey: String,
        sharedAPIKeys: [SharedAPIKey] = []
    ) -> Bool {
        if method.uppercased() == "OPTIONS" { return true }
        var candidates: [String] = []
        for (name, value) in headers {
            let lower = name.lowercased()
            if lower == "authorization", value.lowercased().hasPrefix("bearer ") {
                candidates.append(String(value.dropFirst("bearer ".count)))
            } else if lower == "x-api-key" || lower == "x-goog-api-key" {
                candidates.append(value)
            }
        }
        for (name, value) in target.queryItems where name == "key" {
            candidates.append(value)
        }
        let expected = LocalAPIKey.normalized(expectedAPIKey)
        if !expected.isEmpty, LocalAPIKey.isValid(expected),
           candidates.contains(where: { LocalAPIKey.matches(expected, candidate: $0) }) {
            return true
        }
        return SharedAPIKeys.matchCode(keys: sharedAPIKeys, candidates: candidates) != nil
    }

    private static func isValidCORSOrigin(_ origin: String) -> Bool {
        if origin == "null" { return true }
        guard origin.utf8.allSatisfy({ (33...126).contains($0) }),
              !origin.contains(","),
              let components = URLComponents(string: origin),
              let scheme = components.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              let host = components.host, !host.isEmpty,
              components.user == nil, components.password == nil,
              components.path.isEmpty, components.query == nil, components.fragment == nil else {
            return false
        }
        return true
    }

    private static func formatConnectErrorDetail(_ error: Error) -> String {
        if case ChannelError.connectTimeout = error {
            return "ChannelError.connectTimeout"
        }
        if let nwError = error as? NWError {
            switch nwError {
            case .tls(let status):
                let desc = (SecCopyErrorMessageString(status, nil) as String?)?.trimmingCharacters(in: .whitespacesAndNewlines)
                if let desc, !desc.isEmpty {
                    return "NWError.tls(OSStatus=\(status), \(desc))"
                }
                return "NWError.tls(OSStatus=\(status))"
            case .posix(let code):
                return "NWError.posix(\(code.rawValue) \(code))"
            case .dns(let code):
                return "NWError.dns(\(code))"
            default:
                return "NWError(\(nwError))"
            }
        }
        return "\(type(of: error)): \(error.localizedDescription)"
    }

    private static func classifyConnectError(_ error: Error, endpoint: TunnelEdgeEndpoint, connectHost: String? = nil) -> String {
        let target = "\(connectHost ?? endpoint.host):\(endpoint.port)"
        DiagnosticLogger.shared.warn("Tunnel", "连接诊断（\(target)）：\(formatConnectErrorDetail(error))")
        if case ChannelError.connectTimeout = error {
            return "连接 Cloudflare 边缘节点超时（TCP \(endpoint.port)），请检查网络或代理分流"
        }
        if let nwError = error as? NWError {
            switch nwError {
            case .tls(let status):
                return "Cloudflare 边缘 TLS 握手失败（OSStatus \(status)）。若代理客户端或节点开启了 TLS 嗅探覆写，请跳过探测 h2.cftunnel.com、关闭覆盖目标地址，或将隧道边缘网段设为直连，同时检查系统时间"
            case .posix(let code):
                if code == .ECONNRESET || code == .EPIPE || code == .ECONNABORTED {
                    return "与 Cloudflare 边缘握手中断（TCP \(endpoint.port)，POSIX \(code.rawValue)）。若代理客户端或节点开启了流量嗅探覆写，请跳过探测 h2.cftunnel.com、关闭覆盖目标地址，或将隧道边缘网段设为直连"
                }
                return "无法连接 Cloudflare 边缘节点（TCP \(endpoint.port)，POSIX \(code.rawValue)），请检查网络或代理分流"
            case .dns(let code):
                return "无法解析 Cloudflare 边缘节点域名（DNS \(code)），请检查网络或 DNS 配置"
            default:
                break
            }
        }
        let msg = error.localizedDescription
        let lower = msg.lowercased()
        if lower.contains("timed out") || lower.contains("timeout") || lower.contains("refused") || lower.contains("unreachable") {
            return "无法连接 Cloudflare 边缘节点（TCP \(endpoint.port)），请检查网络或代理分流"
        }
        if lower.contains("ssl") || lower.contains("tls") || lower.contains("certificate") || lower.contains("trust") {
            return "Cloudflare 边缘 TLS 握手失败。若代理客户端或节点开启了 TLS 嗅探覆写，请跳过探测 h2.cftunnel.com、关闭覆盖目标地址，或将隧道边缘网段设为直连，同时检查系统时间"
        }
        return msg.isEmpty ? "与 Cloudflare 边缘连接失败" : msg
    }

    // MARK: - Tunnel Session (Single Outbound TLS + HTTP/2 Server Connection)

    private final class TunnelSession: @unchecked Sendable {
        private unowned let client: CloudflareTunnelClient
        private let token: CloudflareTunnelToken
        fileprivate let clientID: Data
        fileprivate let connIndex: Int
        fileprivate let totalSlots: Int
        private let endpoint: TunnelEdgeEndpoint
        private let connectHost: String
        private let sniHost: String
        private let verifyHostname: Bool
        private let group: NIOTSEventLoopGroup
        private let attempt: Int
        fileprivate let generation: UInt64

        private let lock = NSLock()
        private var _wasConnected = false
        private var closed = false
        private var manualStop = false
        private var reconnectRequested = false
        private var parentChannel: Channel?
        private var pendingConnect: PendingCallback<Channel>?
        private var controlHandler: ControlStreamHandler?
        private var registrationTimeoutTask: Task<Void, Never>?
        private let finished = PendingCallback<SessionOutcome>()

        var wasConnected: Bool { lock.withLock { _wasConnected } }

        init(
            client: CloudflareTunnelClient,
            token: CloudflareTunnelToken,
            clientID: Data,
            connIndex: Int,
            totalSlots: Int,
            endpoint: TunnelEdgeEndpoint,
            connectHost: String,
            sniHost: String,
            verifyHostname: Bool,
            group: NIOTSEventLoopGroup,
            attempt: Int,
            generation: UInt64
        ) {
            self.client = client
            self.token = token
            self.clientID = clientID
            self.connIndex = connIndex
            self.totalSlots = totalSlots
            self.endpoint = endpoint
            self.connectHost = connectHost
            self.sniHost = sniHost
            self.verifyHostname = verifyHostname
            self.group = group
            self.attempt = attempt
            self.generation = generation
        }

        func run() async -> SessionOutcome {
            let tlsOptions = CloudflareEdgeTLS.makeTLSOptions(sniHost: sniHost, verifyHostname: verifyHostname)
            let tcpOptions = NWProtocolTCP.Options()
            tcpOptions.noDelay = true
            tcpOptions.enableKeepalive = true
            tcpOptions.keepaliveIdle = 30
            tcpOptions.keepaliveInterval = 15
            tcpOptions.keepaliveCount = 3

            var connConfig = NIOHTTP2Handler.ConnectionConfiguration()
            connConfig.initialSettings = [
                HTTP2Setting(parameter: .maxConcurrentStreams, value: client.maxConcurrentStreams),
                HTTP2Setting(parameter: .initialWindowSize, value: CloudflareTunnelClient.initialStreamWindowSize),
                HTTP2Setting(parameter: .maxHeaderListSize, value: CloudflareTunnelClient.maxRequestHeaderBytes)
            ]
            connConfig.targetWindowSize = CloudflareTunnelClient.initialStreamWindowSize
            connConfig.contentLengthValidation = .disabled

            var streamConfig = NIOHTTP2Handler.StreamConfiguration()
            streamConfig.targetWindowSize = CloudflareTunnelClient.initialStreamWindowSize
            streamConfig.outboundBufferSizeHighWatermark = 32_768
            streamConfig.outboundBufferSizeLowWatermark = 16_384

            let capturedConnConfig = connConfig
            let capturedStreamConfig = streamConfig

            let bootstrap = NIOTSConnectionBootstrap(group: group)
                .connectTimeout(.seconds(15))
                .channelOption(NIOTSChannelOptions.waitForActivity, value: false)
                .tcpOptions(tcpOptions)
                .tlsOptions(tlsOptions)
                .channelInitializer { [weak self] channel in
                    guard let self else { return channel.eventLoop.makeSucceededFuture(()) }
                    let alreadyAborted = self.lock.withLock { () -> Bool in
                        self.parentChannel = channel
                        return self.closed || self.manualStop || self.reconnectRequested
                    }
                    if alreadyAborted {
                        channel.close(promise: nil)
                        return channel.eventLoop.makeFailedFuture(CancellationError())
                    }
                    return channel.configureHTTP2Pipeline(
                        mode: .server,
                        connectionConfiguration: capturedConnConfig,
                        streamConfiguration: capturedStreamConfig
                    ) { [weak self] childChannel in
                        guard let self else { return childChannel.eventLoop.makeSucceededFuture(()) }
                        return childChannel.pipeline.addHandler(StreamDispatchHandler(session: self))
                    }.flatMap { _ in
                        channel.pipeline.addHandler(ParentLifecycleHandler(session: self))
                    }
                }

            let connectReply = PendingCallback<Channel>()
            let preConnectOutcome: SessionOutcome? = lock.withLock {
                if closed || manualStop { return .stopped }
                if reconnectRequested {
                    return .failed(message: "检测到网络切换，正在重连", retryable: true, retryAfterSeconds: nil)
                }
                pendingConnect = connectReply
                return nil
            }
            if let preConnectOutcome {
                return preConnectOutcome
            }

            let connectFuture = bootstrap.connect(host: connectHost, port: Int(endpoint.port))
            connectFuture.whenComplete { [weak self] result in
                switch result {
                case .success(let ch):
                    let aborted = self?.lock.withLock { () -> Bool in
                        if self?.pendingConnect === connectReply { self?.pendingConnect = nil }
                        self?.parentChannel = ch
                        return (self?.closed ?? true) || (self?.manualStop ?? true) || (self?.reconnectRequested ?? false)
                    } ?? true
                    if aborted {
                        ch.close(promise: nil)
                        connectReply.resolve(.failure(CancellationError()))
                    } else {
                        connectReply.resolve(.success(ch))
                    }
                case .failure(let error):
                    self?.lock.withLock {
                        if self?.pendingConnect === connectReply { self?.pendingConnect = nil }
                    }
                    connectReply.resolve(.failure(error))
                }
            }

            let channel: Channel
            do {
                channel = try await connectReply.value(onCancel: { [weak self] in
                    self?.forceCloseChannel()
                })
            } catch is CancellationError {
                return lock.withLock { manualStop || closed }
                    ? .stopped
                    : .failed(message: "检测到网络切换，正在重连", retryable: true, retryAfterSeconds: nil)
            } catch {
                let state = lock.withLock { (manualStop || closed, reconnectRequested) }
                if state.0 { return .stopped }
                if state.1 {
                    return .failed(message: "检测到网络切换，正在重连", retryable: true, retryAfterSeconds: nil)
                }
                return .failed(message: CloudflareTunnelClient.classifyConnectError(error, endpoint: endpoint, connectHost: connectHost), retryable: true, retryAfterSeconds: nil)
            }

            let postConnectOutcome: SessionOutcome? = lock.withLock {
                parentChannel = channel
                if closed || manualStop { return .stopped }
                if reconnectRequested {
                    return .failed(message: "检测到网络切换，正在重连", retryable: true, retryAfterSeconds: nil)
                }
                return nil
            }
            if let postConnectOutcome {
                channel.close(promise: nil)
                return postConnectOutcome
            }

            // Start the post-TLS registration timeout immediately so hanging before control-stream never stalls forever.
            startRegistrationTimer(closing: channel)
            defer {
                cancelRegistrationTimer()
                channel.close(promise: nil)
            }

            do {
                return try await finished.value()
            } catch {
                return .stopped
            }
        }

        private func startRegistrationTimer(closing channel: Channel) {
            let timeout = client.registrationTimeout
            let timer = Task.detached(priority: .utility) { [weak self] in
                do { try await Task.sleep(for: timeout) } catch { return }
                guard let self, !Task.isCancelled else { return }
                if !self.wasConnected {
                    self.complete(.failed(message: "Cloudflare 隧道注册超时。", retryable: true, retryAfterSeconds: nil))
                    channel.close(promise: nil)
                }
            }
            lock.withLock {
                registrationTimeoutTask?.cancel()
                registrationTimeoutTask = timer
            }
        }

        fileprivate func cancelRegistrationTimer() {
            let task = lock.withLock { () -> Task<Void, Never>? in
                let t = registrationTimeoutTask
                registrationTimeoutTask = nil
                return t
            }
            task?.cancel()
        }

        fileprivate func markConnected() {
            cancelRegistrationTimer()
            lock.withLock { _wasConnected = true }
        }

        fileprivate func registerControlHandler(_ handler: ControlStreamHandler) {
            lock.withLock { controlHandler = handler }
        }

        fileprivate func complete(_ outcome: SessionOutcome) {
            cancelRegistrationTimer()
            finished.resolve(.success(outcome))
        }

        fileprivate func handleParentClosed(error: Error? = nil) {
            cancelRegistrationTimer()
            let wasManual = lock.withLock { manualStop }
            if wasManual {
                finished.resolve(.success(.stopped))
            } else if let error {
                finished.resolve(.success(.failed(message: CloudflareTunnelClient.classifyConnectError(error, endpoint: endpoint, connectHost: connectHost), retryable: true, retryAfterSeconds: nil)))
            } else {
                finished.resolve(.success(.failed(message: "与 Cloudflare 边缘连接已断开", retryable: true, retryAfterSeconds: nil)))
            }
        }

        func closeForReconnect() {
            cancelRegistrationTimer()
            let (ch, pending) = lock.withLock { () -> (Channel?, PendingCallback<Channel>?) in
                reconnectRequested = true
                let p = pendingConnect
                pendingConnect = nil
                return (parentChannel, p)
            }
            pending?.resolve(.failure(CancellationError()))
            finished.resolve(.success(.failed(message: "检测到网络切换，正在重连", retryable: true, retryAfterSeconds: nil)))
            ch?.close(promise: nil)
        }

        func forceCloseChannel() {
            cancelRegistrationTimer()
            let (ch, pending) = lock.withLock { () -> (Channel?, PendingCallback<Channel>?) in
                let p = pendingConnect
                pendingConnect = nil
                return (parentChannel, p)
            }
            pending?.resolve(.failure(CancellationError()))
            ch?.close(promise: nil)
        }

        func gracefulClose() async {
            cancelRegistrationTimer()
            let (shouldUnregister, ctrl, ch, pending) = lock.withLock { () -> (Bool, ControlStreamHandler?, Channel?, PendingCallback<Channel>?) in
                manualStop = true
                let p = pendingConnect
                pendingConnect = nil
                if closed {
                    return (false, nil, parentChannel, p)
                }
                closed = true
                return (true, controlHandler, parentChannel, p)
            }
            pending?.resolve(.failure(CancellationError()))
            if shouldUnregister, let ctrl {
                await ctrl.sendUnregisterAndAwait()
            }
            ch?.close(promise: nil)
            finished.resolve(.success(.stopped))
        }

        // MARK: - Parent Connection Lifecycle Handler

        private final class ParentLifecycleHandler: ChannelInboundHandler, @unchecked Sendable {
            typealias InboundIn = Any
            private weak var session: TunnelSession?

            init(session: TunnelSession) {
                self.session = session
            }

            func channelInactive(context: ChannelHandlerContext) {
                session?.handleParentClosed()
                context.fireChannelInactive()
            }

            func errorCaught(context: ChannelHandlerContext, error: Error) {
                session?.client.onDebug?("Parent channel exception: \(error)")
                session?.handleParentClosed(error: error)
                context.close(promise: nil)
            }
        }

        // MARK: - Per-Stream Router Handler (Isolated Child Channel)

        private final class StreamDispatchHandler: ChannelInboundHandler, @unchecked Sendable {
            typealias InboundIn = HTTP2Frame.FramePayload
            typealias OutboundOut = HTTP2Frame.FramePayload

            private enum Delegate {
                case control(ControlStreamHandler)
                case configUpdate(ConfigUpdateStreamHandler)
                case httpProxy(HTTPProxyStreamHandler)
                case rejected
            }

            private weak var session: TunnelSession?
            private var delegate: Delegate?

            init(session: TunnelSession) {
                self.session = session
            }

            func channelRead(context: ChannelHandlerContext, data: NIOAny) {
                let payload = unwrapInboundIn(data)
                if let delegate {
                    switch delegate {
                    case .control(let h): h.onPayload(context: context, payload: payload)
                    case .configUpdate(let h): h.onPayload(context: context, payload: payload)
                    case .httpProxy(let h): h.onPayload(context: context, payload: payload)
                    case .rejected: break
                    }
                    return
                }

                guard case .headers(let headerPayload) = payload, let session else { return }
                let headers = headerPayload.headers
                let upgrade = headers.first(name: CloudflareHeaderCodec.internalUpgradeHeader)?.lowercased()
                let method = headers.first(name: ":method") ?? ""
                let path = headers.first(name: ":path") ?? ""
                session.client.onDebug?("Incoming H2 stream: method=\(method) path=\(path) upgrade=\(upgrade ?? "nil")")

                if upgrade == CloudflareHeaderCodec.controlStreamUpgrade {
                    let ctrl = ControlStreamHandler(session: session, channel: context.channel)
                    delegate = .control(ctrl)
                    session.registerControlHandler(ctrl)
                    ctrl.start(context: context)
                } else if upgrade == CloudflareHeaderCodec.configurationUpdateUpgrade {
                    let cfg = ConfigUpdateStreamHandler(session: session)
                    delegate = .configUpdate(cfg)
                    cfg.onPayload(context: context, payload: payload)
                } else if headers.first(name: CloudflareHeaderCodec.internalTCPProxySrcHeader) != nil
                            || upgrade == CloudflareHeaderCodec.websocketUpgrade {
                    delegate = .rejected
                    let respHeaders = HPACKHeaders([
                        (":status", "501"),
                        (CloudflareHeaderCodec.responseMetaHeader, CloudflareHeaderCodec.responseMetaCloudflared)
                    ])
                    context.writeAndFlush(wrapOutboundOut(.headers(.init(headers: respHeaders, endStream: true))), promise: nil)
                } else {
                    let proxy = HTTPProxyStreamHandler(session: session, channel: context.channel)
                    delegate = .httpProxy(proxy)
                    proxy.onPayload(context: context, payload: payload)
                }
            }

            func channelInactive(context: ChannelHandlerContext) {
                if let delegate {
                    switch delegate {
                    case .control(let h): h.onClose()
                    case .configUpdate: break
                    case .httpProxy(let h): h.onClose()
                    case .rejected: break
                    }
                }
                context.fireChannelInactive()
            }

            func errorCaught(context: ChannelHandlerContext, error: Error) {
                session?.client.onDebug?("Stream channel error: \(error)")
                if case .httpProxy(let h) = delegate {
                    h.onClose()
                } else if case .control(let h) = delegate {
                    h.onClose()
                }
                context.close(promise: nil)
            }
        }

        // MARK: - Control Stream Handler (Cap'n Proto Registration / Unregister)

        fileprivate final class ControlStreamHandler: @unchecked Sendable {
            private weak var session: TunnelSession?
            private let channel: Channel
            private var rxBuffer = Data()
            private let capLock = NSLock()
            private var importedCapID: UInt32?
            private let unregisterAck = PendingCallback<Void>()

            init(session: TunnelSession, channel: Channel) {
                self.session = session
                self.channel = channel
            }

            func start(context: ChannelHandlerContext) {
                guard let session else { return }
                let respHeaders = HPACKHeaders([(":status", "200")])
                context.write(NIOAny(HTTP2Frame.FramePayload.headers(.init(headers: respHeaders, endStream: false))), promise: nil)

                let bootData = CloudflareCapnpRpc.encodeBootstrap(questionID: 0)
                let regData = CloudflareCapnpRpc.encodeRegisterConnection(
                    questionID: 1,
                    bootstrapQuestionID: 0,
                    token: session.token,
                    clientID: session.clientID,
                    connIndex: UInt8(session.connIndex),
                    numPreviousAttempts: UInt8(min(session.attempt, 255)),
                    version: session.client.clientVersion,
                    arch: session.client.clientArch
                )
                var bootBuf = context.channel.allocator.buffer(capacity: bootData.count)
                bootBuf.writeBytes(bootData)
                var regBuf = context.channel.allocator.buffer(capacity: regData.count)
                regBuf.writeBytes(regData)

                context.write(NIOAny(HTTP2Frame.FramePayload.data(.init(data: .byteBuffer(bootBuf), endStream: false))), promise: nil)
                context.writeAndFlush(NIOAny(HTTP2Frame.FramePayload.data(.init(data: .byteBuffer(regBuf), endStream: false))), promise: nil)
                session.client.onDebug?("Sent Bootstrap (\(bootData.count)B) + RegisterConnection (\(regData.count)B)")
            }

            func onPayload(context: ChannelHandlerContext, payload: HTTP2Frame.FramePayload) {
                switch payload {
                case .data(let dataPayload):
                    if case .byteBuffer(var buf) = dataPayload.data, buf.readableBytes > 0,
                       let bytes = buf.readBytes(length: buf.readableBytes) {
                        rxBuffer.append(contentsOf: bytes)
                        drainMessages(context: context)
                    }
                    if dataPayload.endStream {
                        onClose()
                    }
                case .rstStream:
                    onClose()
                default:
                    break
                }
            }

            private func drainMessages(context: ChannelHandlerContext) {
                guard let session else { return }
                while true {
                    let decoded: (TunnelRpcMessage, Int)?
                    do {
                        decoded = try CloudflareCapnpRpc.tryDecodeNext(rxBuffer)
                    } catch {
                        session.complete(.failed(message: "控制流解析失败：\(error.localizedDescription)", retryable: true, retryAfterSeconds: nil))
                        session.forceCloseChannel()
                        return
                    }
                    guard let (msg, consumed) = decoded else { return }
                    session.client.onDebug?("Control RPC decoded (\(consumed)B): \(msg)")
                    rxBuffer.removeFirst(consumed)
                    handleRPCMessage(context: context, message: msg)
                }
            }

            private func handleRPCMessage(context: ChannelHandlerContext, message: TunnelRpcMessage) {
                guard let session else { return }
                switch message {
                case .bootstrapReturn(let answerID, let capID):
                    capLock.withLock { importedCapID = capID }
                    writeRPCBytes(context: context, CloudflareCapnpRpc.encodeFinish(questionID: answerID, releaseResultCaps: false), endStream: false)
                case .registerSuccess(let answerID, let uuid, let location, _):
                    session.markConnected()
                    writeRPCBytes(context: context, CloudflareCapnpRpc.encodeFinish(questionID: answerID, releaseResultCaps: false), endStream: false)
                    session.client.updateSlotState(
                        generation: session.generation,
                        connIndex: session.connIndex,
                        state: SlotState(
                            phase: .connected,
                            location: location,
                            connectionID: uuid,
                            error: nil,
                            connectedSince: Date()
                        )
                    )
                    let connTag = session.totalSlots > 1 ? "连接 \(session.connIndex + 1)/\(session.totalSlots) · " : ""
                    session.client.logger.info("Tunnel", "Cloudflare 隧道已连接（\(connTag)节点 \(location)，ID \(String(uuid.prefix(8)))）")
                case .registerRejected(let answerID, let cause, let retryAfterNanos, let shouldRetry):
                    writeRPCBytes(context: context, CloudflareCapnpRpc.encodeFinish(questionID: answerID, releaseResultCaps: true), endStream: false)
                    let duplicateEdge = CloudflareTunnelClient.isDuplicateConnectionCause(cause)
                    let retrySec: TimeInterval? = retryAfterNanos > 0 ? max(1.0, Double(retryAfterNanos) / 1_000_000_000.0) : nil
                    session.complete(.failed(
                        message: "Cloudflare 隧道注册被拒绝：\(cause)",
                        retryable: duplicateEdge || shouldRetry,
                        retryAfterSeconds: retrySec,
                        duplicateEdge: duplicateEdge
                    ))
                    session.forceCloseChannel()
                case .unregisterAck(let answerID):
                    writeRPCBytes(context: context, CloudflareCapnpRpc.encodeFinish(questionID: answerID, releaseResultCaps: true), endStream: true)
                    unregisterAck.resolve(.success(()))
                case .rpcException(_, let reason):
                    session.complete(.failed(message: "Cloudflare 控制流异常：\(reason)", retryable: true, retryAfterSeconds: nil))
                    session.forceCloseChannel()
                case .other:
                    break
                }
            }

            private func writeRPCBytes(context: ChannelHandlerContext, _ data: Data, endStream: Bool) {
                var buf = context.channel.allocator.buffer(capacity: data.count)
                buf.writeBytes(data)
                context.writeAndFlush(NIOAny(HTTP2Frame.FramePayload.data(.init(data: .byteBuffer(buf), endStream: endStream))), promise: nil)
            }

            func sendUnregisterAndAwait() async {
                guard let session, session.wasConnected else { return }
                let capID = capLock.withLock { importedCapID }
                let bytes = CloudflareCapnpRpc.encodeUnregisterConnection(questionID: 2, bootstrapQuestionID: 0, importedCapID: capID)
                channel.eventLoop.execute { [channel] in
                    guard channel.isActive else { return }
                    var buf = channel.allocator.buffer(capacity: bytes.count)
                    buf.writeBytes(bytes)
                    channel.writeAndFlush(HTTP2Frame.FramePayload.data(.init(data: .byteBuffer(buf), endStream: false)), promise: nil)
                }
                struct UnregisterTimeout: Error {}
                _ = try? await unregisterAck.value(deadline: .now + .milliseconds(1_500), timeoutError: UnregisterTimeout())
            }

            func onClose() {
                unregisterAck.resolve(.success(()))
                guard let session else { return }
                let wasManual = session.lock.withLock { session.manualStop }
                if wasManual {
                    session.complete(.stopped)
                } else {
                    session.complete(.failed(message: "Cloudflare 隧道控制流已关闭", retryable: true, retryAfterSeconds: nil))
                }
                session.forceCloseChannel()
            }
        }

        // MARK: - Remote Configuration Update Handler

        private final class ConfigUpdateStreamHandler: @unchecked Sendable {
            private weak var session: TunnelSession?
            private var body = Data()
            private var handled = false

            init(session: TunnelSession) {
                self.session = session
            }

            func onPayload(context: ChannelHandlerContext, payload: HTTP2Frame.FramePayload) {
                switch payload {
                case .headers(let hdr):
                    if hdr.endStream { finish(context: context) }
                case .data(let dataPayload):
                    if case .byteBuffer(var buf) = dataPayload.data, buf.readableBytes > 0 {
                        let remaining = max(0, 1024 * 1024 - body.count)
                        let toRead = min(buf.readableBytes, remaining)
                        if toRead > 0, let bytes = buf.readBytes(length: toRead) {
                            body.append(contentsOf: bytes)
                        }
                    }
                    if dataPayload.endStream { finish(context: context) }
                default:
                    break
                }
            }

            private func finish(context: ChannelHandlerContext) {
                guard !handled, let session else { return }
                handled = true
                let raw = String(decoding: body, as: UTF8.self)
                session.client.onDebug?("ConfigUpdate received: \(raw)")
                let replyJSON = session.client.applyRemoteConfig(raw, generation: session.generation)
                let replyData = Data(replyJSON.utf8)
                let respHeaders = HPACKHeaders([
                    (":status", "200"),
                    ("content-type", "application/json"),
                    ("content-length", String(replyData.count))
                ])
                var buf = context.channel.allocator.buffer(capacity: replyData.count)
                buf.writeBytes(replyData)
                context.write(NIOAny(HTTP2Frame.FramePayload.headers(.init(headers: respHeaders, endStream: false))), promise: nil)
                context.writeAndFlush(NIOAny(HTTP2Frame.FramePayload.data(.init(data: .byteBuffer(buf), endStream: true))), promise: nil)
            }
        }

        // MARK: - HTTP Proxy Stream Handler (Loopback NWConnection + Pull Backpressure)

        private final class HTTPProxyStreamHandler: @unchecked Sendable {
            private weak var session: TunnelSession?
            private let bufferBudget: TunnelBufferBudget
            private let channel: Channel
            private let lock = NSLock()
            private var method = "GET"
            private var parsedTarget: ParsedTunnelRequestTarget?
            private var targetPort: UInt16 = 0
            private var connectTimeoutMs: Int = 10_000
            private var requestHeaders: [(String, String)] = []
            private var bodyBuffer: Data? = Data()
            private var reservedBytes = 0
            private var activeBodyTransfer: ReleasingBodyTransfer?
            private var headersReceived = false
            private var rejected = false
            private var started = false
            private var cancelled = false
            private var loopbackConnection: NWConnection?
            private var proxyTask: Task<Void, Never>?

            init(session: TunnelSession, channel: Channel) {
                self.session = session
                self.bufferBudget = session.client.bufferBudget
                self.channel = channel
            }

            deinit {
                releaseBudget()
            }

            func onPayload(context: ChannelHandlerContext, payload: HTTP2Frame.FramePayload) {
                guard let session else { return }
                switch payload {
                case .headers(let headerPayload):
                    guard !rejected, !started, !isCancelled else { return }
                    if headersReceived {
                        // RFC 9113 §8.1: trailing HEADERS frame (trailers) must end the stream
                        // and must not overwrite the initial request method, target, or headers.
                        if headerPayload.endStream {
                            dispatch(context: context)
                        } else {
                            rejectStream(context: context, code: 400, message: "Malformed trailing HEADERS frame", requestEnded: false)
                        }
                        return
                    }
                    headersReceived = true
                    let parsed: SanitizedRequestHeaders
                    switch CloudflareTunnelClient.parseIncomingRequestHeaders(headerPayload.headers) {
                    case .success(let value):
                        parsed = value
                    case .failure(.invalid(let code, let message)):
                        rejectStream(context: context, code: code, message: message, requestEnded: headerPayload.endStream)
                        return
                    }
                    method = parsed.method
                    let target = parsed.target
                    parsedTarget = target
                    let incomingHost = parsed.incomingHost
                    let declaredContentLength = parsed.declaredContentLength
                    requestHeaders = parsed.headers

                    // 1. Match applied Cloudflare ingress rules on the canonical decoded path before buffering any body.
                    guard let ingress = session.client.currentIngressConfig() else {
                        rejectStream(context: context, code: 503, message: "Tunnel ingress configuration is not loaded yet", requestEnded: headerPayload.endStream)
                        return
                    }
                    let matchedRule = ingress.matchRuleDecodedPath(hostHeader: incomingHost, decodedPath: target.decodedPath)
                    let matchedAction = matchedRule?.action ?? .httpStatus(503)
                    connectTimeoutMs = matchedRule?.connectTimeoutMs ?? 10_000
                    switch matchedAction {
                    case .httpStatus(let code):
                        rejected = true
                        releaseBudget()
                        sendPlainStatus(context: context, code: code, text: "", meta: CloudflareHeaderCodec.responseMetaOrigin, requestEnded: headerPayload.endStream)
                        return
                    case .helloWorld:
                        rejected = true
                        releaseBudget()
                        sendPlainStatus(context: context, code: 200, text: "Hello World", meta: CloudflareHeaderCodec.responseMetaOrigin, requestEnded: headerPayload.endStream)
                        return
                    case .forwardLocal(let rulePort):
                        guard let localPort = session.client.localPortProvider(), localPort > 0 else {
                            rejectStream(context: context, code: 503, message: "Local gateway is not running", requestEnded: headerPayload.endStream)
                            return
                        }
                        if session.client.enforceIngressPort && rulePort != localPort {
                            session.client.logger.warn("Tunnel", "Cloudflare 路由端口 \(rulePort) 与当前本地服务端口 \(localPort) 不一致，已拒绝转发")
                            rejectStream(
                                context: context,
                                code: 502,
                                message: "Configured ingress port (\(rulePort)) does not match local gateway port (\(localPort))",
                                requestEnded: headerPayload.endStream
                            )
                            return
                        }
                        targetPort = localPort
                    }

                    // 2. Authenticate at tunnel layer BEFORE buffering any request body bytes.
                    let expectedKey = session.client.apiKeyProvider?()
                    let sharedAPIKeys = session.client.sharedAPIKeysProvider?() ?? []
                    if (expectedKey != nil || !sharedAPIKeys.isEmpty),
                       !CloudflareTunnelClient.isAuthorizedTunnelRequest(
                           method: method,
                           target: target,
                           headers: requestHeaders,
                           expectedAPIKey: expectedKey ?? "",
                           sharedAPIKeys: sharedAPIKeys
                       ) {
                        rejectStream(context: context, code: 401, message: "Invalid API key", requestEnded: headerPayload.endStream)
                        return
                    }

                    // 3. Reject forbidden method+body or oversized body up front.
                    if let contentLength = declaredContentLength {
                        if !CloudflareTunnelClient.bodyMethods.contains(method) && contentLength > 0 {
                            rejectStream(context: context, code: 400, message: "Method \(method) must not include a request body", requestEnded: headerPayload.endStream)
                            return
                        }
                        if contentLength > session.client.maxStreamBodyBytes {
                            rejectStream(context: context, code: 413, message: "Request body exceeds tunnel proxy limit", requestEnded: headerPayload.endStream)
                            return
                        }
                    }

                    if headerPayload.endStream {
                        dispatch(context: context)
                    }

                case .data(let dataPayload):
                    guard !rejected, !started, !isCancelled else { return }
                    guard headersReceived else {
                        rejectStream(context: context, code: 400, message: "DATA received before request HEADERS", requestEnded: dataPayload.endStream)
                        return
                    }
                    if case .byteBuffer(var buf) = dataPayload.data, buf.readableBytes > 0 {
                        let readable = buf.readableBytes
                        if !CloudflareTunnelClient.bodyMethods.contains(method) {
                            rejectStream(context: context, code: 400, message: "Method \(method) must not include a request body", requestEnded: dataPayload.endStream)
                            return
                        }
                        let nextStreamBytes = lock.withLock { reservedBytes } + readable
                        if nextStreamBytes > session.client.maxStreamBodyBytes {
                            rejectStream(context: context, code: 413, message: "Request body exceeds tunnel proxy limit", requestEnded: dataPayload.endStream)
                            return
                        }
                        guard session.client.bufferBudget.reserve(readable) else {
                            rejectStream(context: context, code: 503, message: "Tunnel request buffer budget exceeded", requestEnded: dataPayload.endStream)
                            return
                        }
                        if let bytes = buf.readBytes(length: readable) {
                            let accepted: Bool = lock.withLock {
                                guard !cancelled, !rejected, !started, bodyBuffer != nil else { return false }
                                reservedBytes += readable
                                bodyBuffer?.append(contentsOf: bytes)
                                return true
                            }
                            if !accepted {
                                session.client.bufferBudget.release(readable)
                                return
                            }
                        } else {
                            session.client.bufferBudget.release(readable)
                        }
                    }
                    if dataPayload.endStream {
                        dispatch(context: context)
                    }

                case .rstStream:
                    onClose()

                default:
                    break
                }
            }

            private var isCancelled: Bool {
                lock.withLock { cancelled }
            }

            func onClose() {
                let (firstClose, conn, task) = lock.withLock { () -> (Bool, NWConnection?, Task<Void, Never>?) in
                    if cancelled { return (false, nil, nil) }
                    cancelled = true
                    let c = loopbackConnection
                    loopbackConnection = nil
                    let t = proxyTask
                    proxyTask = nil
                    return (true, c, t)
                }
                guard firstClose else { return }
                session?.client.onDebug?("HTTP proxy stream cancelled/closed")
                conn?.cancel()
                task?.cancel()
                releaseBudget()
            }

            private func releaseBudgetOnly() {
                let delta = lock.withLock { () -> Int in
                    let d = reservedBytes
                    reservedBytes = 0
                    return d
                }
                if delta > 0 {
                    bufferBudget.release(delta)
                }
            }

            private func releaseBudget() {
                let transfer = lock.withLock { () -> ReleasingBodyTransfer? in
                    bodyBuffer = nil
                    return activeBodyTransfer
                }
                if let transfer {
                    // Ownership belongs to ReleasingBodyTransfer; if write is in flight, contentProcessed will release.
                    transfer.releaseIfNotWriting()
                } else {
                    releaseBudgetOnly()
                }
            }

            private func rejectStream(context: ChannelHandlerContext, code: Int, message: String, requestEnded: Bool) {
                guard !rejected else { return }
                rejected = true
                releaseBudget()
                sendGatewayError(
                    channel: context.channel,
                    code: code,
                    message: message,
                    headersSnapshot: requestHeaders
                )
            }

            private func sendPlainStatus(
                context: ChannelHandlerContext,
                code: Int,
                text: String,
                meta: String,
                requestEnded: Bool
            ) {
                let payload = Data(text.utf8)
                var respHeaders = HPACKHeaders([
                    (":status", String(code)),
                    (CloudflareHeaderCodec.responseMetaHeader, meta),
                    ("content-length", String(payload.count))
                ])
                if !payload.isEmpty {
                    respHeaders.add(
                        name: CloudflareHeaderCodec.responseUserHeaders,
                        value: CloudflareHeaderCodec.serializeResponseHeaders([("content-type", "text/plain; charset=utf-8")])
                    )
                }
                if payload.isEmpty {
                    context.writeAndFlush(NIOAny(HTTP2Frame.FramePayload.headers(.init(headers: respHeaders, endStream: true))), promise: nil)
                } else {
                    var buf = context.channel.allocator.buffer(capacity: payload.count)
                    buf.writeBytes(payload)
                    context.write(NIOAny(HTTP2Frame.FramePayload.headers(.init(headers: respHeaders, endStream: false))), promise: nil)
                    context.writeAndFlush(NIOAny(HTTP2Frame.FramePayload.data(.init(data: .byteBuffer(buf), endStream: true))), promise: nil)
                }
            }

            private func dispatch(context: ChannelHandlerContext) {
                guard !started, !rejected, !isCancelled, let session else { return }
                started = true
                guard let target = parsedTarget else {
                    releaseBudget()
                    sendGatewayError(channel: context.channel, code: 400, message: "Invalid request path", headersSnapshot: requestHeaders)
                    return
                }
                let port = targetPort > 0 ? targetPort : (session.client.localPortProvider() ?? 0)
                guard port > 0, let nwPort = NWEndpoint.Port(rawValue: port) else {
                    releaseBudget()
                    sendGatewayError(channel: context.channel, code: 503, message: "Local gateway is not running", headersSnapshot: requestHeaders)
                    return
                }

                let (rawBody, ownedBytes) = lock.withLock { () -> (Data, Int) in
                    let data = bodyBuffer ?? Data()
                    let owned = reservedBytes
                    bodyBuffer = nil
                    reservedBytes = 0
                    return (data, owned)
                }
                let budget = session.client.bufferBudget
                if !CloudflareTunnelClient.bodyMethods.contains(method) && !rawBody.isEmpty {
                    budget.release(ownedBytes)
                    sendGatewayError(channel: context.channel, code: 400, message: "Method \(method) must not include a request body", headersSnapshot: requestHeaders)
                    return
                }

                let bodyTransfer: ReleasingBodyTransfer?
                if !rawBody.isEmpty {
                    // Capture `budget` and `ownedBytes` directly (no weak chain through stream/session),
                    // so budget is ALWAYS returned even if the stream or session deallocates before contentProcessed fires.
                    let transfer = ReleasingBodyTransfer(data: rawBody) { [weak self] in
                        budget.release(ownedBytes)
                        self?.lock.withLock {
                            if self?.activeBodyTransfer?.isReleased == true {
                                self?.activeBodyTransfer = nil
                            }
                        }
                    }
                    lock.withLock { activeBodyTransfer = transfer }
                    bodyTransfer = transfer
                } else {
                    budget.release(ownedBytes)
                    bodyTransfer = nil
                }

                // Assemble HTTP/1.1 loopback request head.
                var headLines: [String] = [
                    "\(method) \(target.rawTarget) HTTP/1.1",
                    "Host: 127.0.0.1:\(port)"
                ]
                if let token = session.client.tunnelOriginToken, !token.isEmpty {
                    headLines.append("\(LocalHTTPServer.tunnelOriginHeader): \(token)")
                }
                for (name, value) in requestHeaders {
                    headLines.append("\(name): \(value)")
                }
                if !rawBody.isEmpty || CloudflareTunnelClient.bodyMethods.contains(method) {
                    headLines.append("Content-Length: \(rawBody.count)")
                }
                headLines.append("Connection: close")
                let requestHeadData = Data((headLines.joined(separator: "\r\n") + "\r\n\r\n").utf8)

                let capturedMethod = method
                let capturedHeaders = requestHeaders
                let channel = self.channel
                let backpressureTimeout = session.client.responseBackpressureTimeout

                let task = Task.detached(priority: .userInitiated) { [weak self] in
                    guard let self else { return }
                    await self.runLoopbackForward(
                        nwPort: nwPort,
                        method: capturedMethod,
                        requestHeadData: requestHeadData,
                        bodyTransfer: bodyTransfer,
                        requestHeadersSnapshot: capturedHeaders,
                        channel: channel,
                        backpressureTimeout: backpressureTimeout
                    )
                }
                lock.withLock { proxyTask = task }
            }

            private func runLoopbackForward(
                nwPort: NWEndpoint.Port,
                method: String,
                requestHeadData: Data,
                bodyTransfer: ReleasingBodyTransfer?,
                requestHeadersSnapshot: [(String, String)],
                channel: Channel,
                backpressureTimeout: Duration
            ) async {
                let tcpOptions = NWProtocolTCP.Options()
                tcpOptions.noDelay = true
                let params = NWParameters(tls: nil, tcp: tcpOptions)
                let conn = NWConnection(to: .hostPort(host: .ipv4(.loopback), port: nwPort), using: params)
                let shouldCancelImmediately = lock.withLock { () -> Bool in
                    if cancelled { return true }
                    loopbackConnection = conn
                    return false
                }
                if shouldCancelImmediately {
                    conn.cancel()
                    bodyTransfer?.releaseIfNotWriting()
                    return
                }

                defer {
                    lock.withLock {
                        if loopbackConnection === conn { loopbackConnection = nil }
                    }
                    conn.cancel()
                    bodyTransfer?.releaseIfNotWriting()
                }

                let dialTimeout: Duration? = self.connectTimeoutMs > 0 ? .milliseconds(self.connectTimeoutMs) : nil
                var headersSent = false
                do {
                    try await LoopbackIO.connect(conn, timeout: dialTimeout)
                    try Task.checkCancellation()
                    try await LoopbackIO.send(conn, data: requestHeadData)
                    if let bodyTransfer {
                        try await LoopbackIO.sendReleasingBody(conn, transfer: bodyTransfer)
                    }

                    // Read HTTP/1.1 response head from LocalHTTPServer.
                    var reader = LoopbackHTTPResponseReader(connection: conn)
                    let head = try await reader.readHead()
                    guard !isCancelled, channel.isActive else { return }

                    var h2Headers = HPACKHeaders([
                        (":status", String(head.statusCode)),
                        (CloudflareHeaderCodec.responseMetaHeader, CloudflareHeaderCodec.responseMetaOrigin)
                    ])
                    let serialized = CloudflareHeaderCodec.serializeResponseHeaders(head.headers)
                    if !serialized.isEmpty {
                        h2Headers.add(name: CloudflareHeaderCodec.responseUserHeaders, value: serialized)
                    }
                    if let contentLength = head.contentLength {
                        h2Headers.add(name: "content-length", value: String(contentLength))
                    }
                    let hasBody = method != "HEAD" && head.statusCode != 204 && head.statusCode != 304
                    headersSent = true
                    try await writePayload(
                        .headers(.init(headers: h2Headers, endStream: !hasBody)),
                        on: channel,
                        timeout: backpressureTimeout
                    )
                    guard hasBody else { return }

                    // Pull-based streaming: never read the next 16 KiB chunk until HTTP/2 remote flow control
                    // finishes writing the current chunk on this stream.
                    while !isCancelled && !Task.isCancelled && channel.isActive {
                        guard let chunk = try await reader.readNextBodyChunk() else {
                            try await writePayload(
                                .data(.init(data: .byteBuffer(channel.allocator.buffer(capacity: 0)), endStream: true)),
                                on: channel,
                                timeout: backpressureTimeout
                            )
                            break
                        }
                        if chunk.isEmpty { continue }
                        var buf = channel.allocator.buffer(capacity: chunk.count)
                        buf.writeBytes(chunk)
                        try await writePayload(
                            .data(.init(data: .byteBuffer(buf), endStream: false)),
                            on: channel,
                            timeout: backpressureTimeout
                        )
                    }
                } catch is CancellationError {
                    return
                } catch is StreamBackpressureTimeoutError {
                    session?.client.logger.warn("Tunnel", "隧道响应写入超时，已取消当前请求")
                    channel.eventLoop.execute {
                        guard channel.isActive else { return }
                        channel.writeAndFlush(HTTP2Frame.FramePayload.rstStream(.cancel), promise: nil)
                    }
                } catch {
                    guard !isCancelled, channel.isActive else { return }
                    session?.client.logger.warn("Tunnel", "隧道本地转发失败：\(error.localizedDescription)")
                    if headersSent {
                        channel.eventLoop.execute {
                            guard channel.isActive else { return }
                            channel.writeAndFlush(HTTP2Frame.FramePayload.rstStream(.internalError), promise: nil)
                        }
                    } else {
                        sendGatewayError(channel: channel, code: 502, message: error.localizedDescription, headersSnapshot: requestHeadersSnapshot)
                    }
                }
            }

            private struct StreamBackpressureTimeoutError: Error {}

            private func writePayload(_ payload: HTTP2Frame.FramePayload, on channel: Channel, timeout: Duration) async throws {
                try Task.checkCancellation()
                let reply = PendingCallback<Void>()
                channel.eventLoop.execute {
                    guard channel.isActive else {
                        reply.resolve(.failure(CancellationError()))
                        return
                    }
                    channel.writeAndFlush(payload).whenComplete { result in
                        switch result {
                        case .success: reply.resolve(.success(()))
                        case .failure(let err): reply.resolve(.failure(err))
                        }
                    }
                }
                try await reply.value(deadline: .now + timeout, timeoutError: StreamBackpressureTimeoutError())
            }

            private func sendGatewayError(
                channel: Channel,
                code: Int,
                message: String,
                headersSnapshot: [(String, String)]
            ) {
                let payloadObj = JSONValue.object([
                    "error": .object([
                        "message": .string(message),
                        "type": .string("api_error")
                    ])
                ])
                let bodyData = (try? payloadObj.encodedData()) ?? Data(#"{"error":{"message":"Gateway error","type":"api_error"}}"#.utf8)
                var userHeaders: [(String, String)] = [("content-type", "application/json; charset=utf-8")]
                if let origin = headersSnapshot.first(where: { $0.0.lowercased() == "origin" })?.1.trimmingCharacters(in: .whitespacesAndNewlines),
                   !origin.isEmpty, CloudflareTunnelClient.isValidCORSOrigin(origin) {
                    userHeaders.append(("access-control-allow-origin", origin))
                    userHeaders.append(("vary", "Origin"))
                }
                let h2Headers = HPACKHeaders([
                    (":status", String(code)),
                    (CloudflareHeaderCodec.responseMetaHeader, CloudflareHeaderCodec.responseMetaCloudflared),
                    (CloudflareHeaderCodec.responseUserHeaders, CloudflareHeaderCodec.serializeResponseHeaders(userHeaders)),
                    ("content-length", String(bodyData.count))
                ])
                let emit: @Sendable () -> Void = {
                    guard channel.isActive else { return }
                    var buf = channel.allocator.buffer(capacity: bodyData.count)
                    buf.writeBytes(bodyData)
                    channel.write(HTTP2Frame.FramePayload.headers(.init(headers: h2Headers, endStream: false)), promise: nil)
                    channel.writeAndFlush(HTTP2Frame.FramePayload.data(.init(data: .byteBuffer(buf), endStream: true)), promise: nil)
                }
                if channel.eventLoop.inEventLoop {
                    emit()
                } else {
                    channel.eventLoop.execute(emit)
                }
            }
        }
    }
}

// MARK: - Loopback HTTP/1.1 NWConnection Client (Pull-Based + Deterministic Buffer Release)

internal enum LoopbackIO {
    private static let queue = DispatchQueue(label: "com.gggateway.app.cftunnel.loopback", qos: .userInitiated)

    struct LoopbackError: LocalizedError {
        let message: String
        var errorDescription: String? { message }
    }

    static func connect(_ connection: NWConnection, timeout: Duration?) async throws {
        let reply = PendingCallback<Void>()
        connection.stateUpdateHandler = { state in
            switch state {
            case .ready:
                reply.resolve(.success(()))
            case .failed(let err):
                reply.resolve(.failure(err))
            case .cancelled:
                reply.resolve(.failure(CancellationError()))
            default:
                break
            }
        }
        connection.start(queue: queue)
        defer { connection.stateUpdateHandler = nil }
        if let timeout {
            try await reply.value(
                deadline: .now + timeout,
                timeoutError: LoopbackError(message: "Local loopback connection timed out"),
                onCancel: { connection.cancel() }
            )
        } else {
            try await reply.value(onCancel: { connection.cancel() })
        }
    }

    static func send(_ connection: NWConnection, data: Data) async throws {
        try Task.checkCancellation()
        let reply = PendingCallback<Void>()
        connection.send(content: data, contentContext: .defaultMessage, isComplete: false, completion: .contentProcessed { error in
            if let error { reply.resolve(.failure(error)) }
            else { reply.resolve(.success(())) }
        })
        try await reply.value(onCancel: { connection.cancel() })
    }

    static func sendReleasingBody(_ connection: NWConnection, transfer: ReleasingBodyTransfer) async throws {
        try Task.checkCancellation()
        guard let bytes = transfer.beginWrite() else {
            throw CancellationError()
        }
        let reply = PendingCallback<Void>()
        connection.send(content: bytes, contentContext: .defaultMessage, isComplete: false, completion: .contentProcessed { error in
            // Drop Data reference and return budget strictly after Network.framework finishes consuming bytes.
            transfer.finishWrite()
            if let error { reply.resolve(.failure(error)) }
            else { reply.resolve(.success(())) }
        })
        try await reply.value(onCancel: { connection.cancel() })
    }

    struct ReceivePacket: Sendable {
        let data: Data
        let isComplete: Bool
        let error: NWError?
    }

    static func receive(_ connection: NWConnection, maxBytes: Int = 16_384) async throws -> ReceivePacket? {
        try Task.checkCancellation()
        let reply = PendingCallback<ReceivePacket?>()
        connection.receive(minimumIncompleteLength: 1, maximumLength: maxBytes) { data, _, isComplete, error in
            // Deliver any received payload bytes first while preserving concurrent errors separately from clean EOF.
            if let data, !data.isEmpty {
                reply.resolve(.success(ReceivePacket(data: data, isComplete: isComplete, error: error)))
            } else if let error {
                reply.resolve(.failure(error))
            } else if isComplete {
                reply.resolve(.success(nil))
            } else {
                reply.resolve(.success(ReceivePacket(data: Data(), isComplete: false, error: nil)))
            }
        }
        return try await reply.value(onCancel: { connection.cancel() })
    }
}

internal struct LoopbackHTTPResponseHead {
    let statusCode: Int
    let headers: [(String, String)]
    let contentLength: Int?
    let isChunked: Bool
}

internal struct LoopbackHTTPResponseReader {
    private static let headerDelimiter = Data([13, 10, 13, 10])
    private static let crlf = Data([13, 10])

    private let receiveChunk: @Sendable (Int) async throws -> LoopbackIO.ReceivePacket?
    private var buffer = Data()
    private var isChunked = false
    private var remainingContentLength: Int?
    private var chunkedRemainingInChunk: Int = 0
    private var chunkedNeedCRLF = false
    private var chunkedDone = false
    private var eofReached = false
    private var pendingError: NWError?

    init(connection: NWConnection) {
        self.receiveChunk = { maxBytes in
            try await LoopbackIO.receive(connection, maxBytes: maxBytes)
        }
    }

    init(receiveChunk: @escaping @Sendable (Int) async throws -> LoopbackIO.ReceivePacket?) {
        self.receiveChunk = receiveChunk
    }

    private mutating func recordPacketFlags(_ packet: LoopbackIO.ReceivePacket) {
        if let error = packet.error {
            pendingError = error
        }
        if packet.isComplete {
            eofReached = true
        }
    }

    private mutating func takePendingError() -> Error? {
        let error = pendingError
        pendingError = nil
        return error
    }

    mutating func readHead() async throws -> LoopbackHTTPResponseHead {
        while true {
            if let range = buffer.range(of: Self.headerDelimiter) {
                let headData = buffer.subdata(in: buffer.startIndex..<range.lowerBound)
                buffer.removeSubrange(buffer.startIndex..<range.upperBound)
                guard let headText = String(data: headData, encoding: .utf8) else {
                    throw LoopbackIO.LoopbackError(message: "Invalid loopback HTTP response encoding")
                }
                let lines = headText.components(separatedBy: "\r\n")
                guard let statusLine = lines.first else {
                    throw LoopbackIO.LoopbackError(message: "Empty loopback HTTP response")
                }
                let statusParts = statusLine.split(separator: " ", maxSplits: 2)
                guard statusParts.count >= 2, let code = Int(statusParts[1]), (100...599).contains(code) else {
                    throw LoopbackIO.LoopbackError(message: "Malformed loopback HTTP status line")
                }
                var headers: [(String, String)] = []
                var contentLength: Int?
                var chunked = false
                for line in lines.dropFirst() where !line.isEmpty {
                    guard let colon = line.firstIndex(of: ":") else { continue }
                    let name = String(line[..<colon]).trimmingCharacters(in: .whitespaces)
                    let value = String(line[line.index(after: colon)...]).trimmingCharacters(in: .whitespaces)
                    let lower = name.lowercased()
                    if lower == "connection" || lower == "keep-alive" { continue }
                    if lower == "transfer-encoding" {
                        if value.lowercased().contains("chunked") { chunked = true }
                        continue
                    }
                    if lower == "content-length" {
                        contentLength = Int(value)
                    }
                    headers.append((name, value))
                }
                self.isChunked = chunked
                self.remainingContentLength = chunked ? nil : contentLength
                return LoopbackHTTPResponseHead(statusCode: code, headers: headers, contentLength: contentLength, isChunked: chunked)
            }
            guard buffer.count < 64 * 1024 else {
                throw LoopbackIO.LoopbackError(message: "Loopback HTTP response headers too large")
            }
            if let error = takePendingError() {
                throw error
            }
            if eofReached {
                throw LoopbackIO.LoopbackError(message: "Loopback closed before HTTP response headers")
            }
            guard let packet = try await receiveChunk(16_384) else {
                eofReached = true
                throw LoopbackIO.LoopbackError(message: "Loopback closed before HTTP response headers")
            }
            buffer.append(packet.data)
            recordPacketFlags(packet)
        }
    }

    mutating func readNextBodyChunk() async throws -> Data? {
        if isChunked {
            return try await readNextChunkedPiece()
        }
        if let remaining = remainingContentLength {
            if remaining <= 0 { return nil }
            if !buffer.isEmpty {
                let take = min(remaining, buffer.count, 16_384)
                let slice = buffer.prefix(take)
                buffer.removeFirst(take)
                remainingContentLength = remaining - take
                return Data(slice)
            }
            if let error = takePendingError() {
                throw error
            }
            if eofReached {
                throw LoopbackIO.LoopbackError(message: "Loopback response truncated (\(remaining) bytes remaining)")
            }
            guard let packet = try await receiveChunk(min(remaining, 16_384)) else {
                eofReached = true
                throw LoopbackIO.LoopbackError(message: "Loopback response truncated (\(remaining) bytes remaining)")
            }
            recordPacketFlags(packet)
            if packet.data.isEmpty {
                if let error = takePendingError() { throw error }
                if eofReached {
                    throw LoopbackIO.LoopbackError(message: "Loopback response truncated (\(remaining) bytes remaining)")
                }
                return Data()
            }
            let take = min(remaining, packet.data.count)
            remainingContentLength = remaining - take
            if take < packet.data.count {
                buffer.append(packet.data.dropFirst(take))
            }
            return Data(packet.data.prefix(take))
        }
        // Connection: close streaming (used by LocalHTTPServer SSE & JSON stream).
        if !buffer.isEmpty {
            let take = min(buffer.count, 16_384)
            let slice = buffer.prefix(take)
            buffer.removeFirst(take)
            return Data(slice)
        }
        if let error = takePendingError() {
            throw error
        }
        if eofReached { return nil }
        guard let packet = try await receiveChunk(16_384) else {
            eofReached = true
            return nil
        }
        recordPacketFlags(packet)
        if packet.data.isEmpty {
            if let error = takePendingError() { throw error }
            if eofReached { return nil }
            return Data()
        }
        return packet.data
    }

    private mutating func readNextChunkedPiece() async throws -> Data? {
        if chunkedDone { return nil }
        while true {
            if chunkedNeedCRLF {
                try await consumeCRLF()
                chunkedNeedCRLF = false
            }
            if chunkedRemainingInChunk > 0 {
                if !buffer.isEmpty {
                    let take = min(chunkedRemainingInChunk, buffer.count, 16_384)
                    let slice = Data(buffer.prefix(take))
                    buffer.removeFirst(take)
                    chunkedRemainingInChunk -= take
                    if chunkedRemainingInChunk == 0 {
                        chunkedNeedCRLF = true
                    }
                    return slice
                }
                if let error = takePendingError() {
                    throw error
                }
                if eofReached {
                    throw LoopbackIO.LoopbackError(message: "Loopback chunked response truncated")
                }
                guard let packet = try await receiveChunk(16_384) else {
                    eofReached = true
                    throw LoopbackIO.LoopbackError(message: "Loopback chunked response truncated")
                }
                recordPacketFlags(packet)
                buffer.append(packet.data)
                continue
            }
            guard let line = try await readLineCRLF() else {
                throw LoopbackIO.LoopbackError(message: "Loopback chunked response ended before terminating chunk")
            }
            let sizeHex = line.split(separator: ";", maxSplits: 1).first.map { $0.trimmingCharacters(in: .whitespaces) } ?? ""
            guard let size = Int(sizeHex, radix: 16), size >= 0 else {
                throw LoopbackIO.LoopbackError(message: "Malformed loopback chunked size")
            }
            if size == 0 {
                chunkedDone = true
                return nil
            }
            chunkedRemainingInChunk = size
        }
    }

    private mutating func consumeCRLF() async throws {
        while buffer.count < 2 {
            if let error = takePendingError() {
                throw error
            }
            if eofReached {
                throw LoopbackIO.LoopbackError(message: "Loopback chunked response truncated before CRLF")
            }
            guard let packet = try await receiveChunk(16_384) else {
                eofReached = true
                throw LoopbackIO.LoopbackError(message: "Loopback chunked response truncated before CRLF")
            }
            recordPacketFlags(packet)
            buffer.append(packet.data)
        }
        if buffer.prefix(2) == Self.crlf {
            buffer.removeFirst(2)
        }
    }

    private mutating func readLineCRLF() async throws -> String? {
        while true {
            if let range = buffer.range(of: Self.crlf) {
                let lineData = buffer.subdata(in: buffer.startIndex..<range.lowerBound)
                buffer.removeSubrange(buffer.startIndex..<range.upperBound)
                return String(data: lineData, encoding: .utf8) ?? ""
            }
            if let error = takePendingError() {
                throw error
            }
            if eofReached { return nil }
            guard let packet = try await receiveChunk(16_384) else {
                eofReached = true
                return nil
            }
            recordPacketFlags(packet)
            buffer.append(packet.data)
        }
    }
}
