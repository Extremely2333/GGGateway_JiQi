import Combine
import Foundation
import UIKit

private final class TunnelRuntimeSnapshot: @unchecked Sendable {
    private let lock = NSLock()
    private var port: UInt16?
    private var apiKey: String = ""

    func update(port: UInt16?, apiKey: String) {
        lock.withLock {
            self.port = port
            self.apiKey = apiKey
        }
    }

    func currentPort() -> UInt16? {
        lock.withLock { port }
    }

    func currentAPIKey() -> String {
        lock.withLock { apiKey }
    }
}

@MainActor
final class AppContainer: ObservableObject {
    @Published var config: ProxyConfig {
        didSet {
            store.saveConfig(config)
            AppTheme.applyCustomTheme(config.customTheme)
            pool.updateConfig(config)
            upstream.updateConfig(config)
            server.updateConfig(config, restartIfRunning: true)
            updateLogStoragePolicies(config)
            keepAlive.sync(mode: config.keepAliveMode, enabled: config.keepAliveEnabled && (server.isRunning || server.isStarting))
            syncTunnelRuntime()
        }
    }

    @Published private(set) var cloudflareTunnelToken: String = ""

    let store = SessionStore.shared
    let quotaStore = ModelQuotaStore()
    let updateChecker = AppUpdateChecker()
    let logger = DiagnosticLogger.shared
    let rawCaptures = RawTrafficStore.shared
    let invocations: InvocationStore
    let sharedKeys: SharedKeyStore
    let replayStore = RequestReplayStore()
    let pool: WebViewSignerPool
    let upstream: MakerSuiteClient
    let server: LocalHTTPServer
    let tunnel: CloudflareTunnelClient
    let keepAlive: BackgroundKeepAlive

    /// 当前 Key 的请求与响应保存开关（不含全局开关）。
    func captureSavingEnabled(forKeyID keyID: String?) -> Bool {
        if let keyID, let key = sharedKeys.key(withID: keyID) { return key.saveCaptures }
        return config.ownerSaveCaptures
    }

    private let tunnelSnapshot = TunnelRuntimeSnapshot()
    private var activeTunnelToken: String?
    private var activeTunnelConnections: Int = 0

    enum LocationKeepAliveAction {
        case selectMode
        case enable
        case reauthorize
    }

    enum LocationAlert {
        case disclosure(LocationKeepAliveAction)
        case privacyHelp
        case permission(servicesDisabled: Bool)

        var title: String {
            switch self {
            case .disclosure, .privacyHelp: return "定位隐私说明"
            case .permission: return "需要定位权限"
            }
        }
    }

    @Published var locationAlert: LocationAlert?
    @Published private var locationAuthorizationAction: LocationKeepAliveAction?
    private var locationAuthorizationTask: Task<Void, Never>?
    private var cancellables = Set<AnyCancellable>()

    init() {
        var initialConfig = SessionStore.shared.loadOrCreateConfig()
        AppTheme.applyCustomTheme(initialConfig.customTheme)
        let savedTunnelToken = SessionStore.shared.loadCloudflareTunnelToken()
        let cleanedTunnelToken = CloudflareTunnelToken.extractRawToken(from: savedTunnelToken) ?? ""
        let hasValidTunnelToken = !cleanedTunnelToken.isEmpty && (try? CloudflareTunnelToken.parse(cleanedTunnelToken)) != nil
        let hasValidAPIKey = !LocalAPIKey.normalized(initialConfig.localAPIKey).isEmpty
        if initialConfig.cloudflareTunnelEnabled && (!hasValidTunnelToken || !hasValidAPIKey) {
            initialConfig.cloudflareTunnelEnabled = false
            SessionStore.shared.saveConfig(initialConfig)
        }
        let backgroundKeepAlive = BackgroundKeepAlive()

        self.config = initialConfig
        self.cloudflareTunnelToken = cleanedTunnelToken
        let sharedKeyStore = SharedKeyStore(initial: SessionStore.shared.loadSharedKeys())
        self.sharedKeys = sharedKeyStore
        let signerPool = WebViewSignerPool(config: initialConfig)
        let upstreamClient = MakerSuiteClient(pool: signerPool, config: initialConfig)
        let recordDirectory = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first?
            .appendingPathComponent("GGGateway", isDirectory: true)
            .appendingPathComponent("Invocations", isDirectory: true)
        let invocations = InvocationStore(
            directory: recordDirectory,
            retain: initialConfig.retainInvocationHistory,
            maxStorageMB: initialConfig.invocationMaxStorageMB,
            retentionDays: initialConfig.invocationRetentionDays
        )
        let httpServer = LocalHTTPServer(
            config: initialConfig,
            pool: signerPool,
            upstream: upstreamClient,
            invocations: invocations,
            sharedKeys: sharedKeyStore,
            replayStore: replayStore
        )
        let snapshot = self.tunnelSnapshot
        snapshot.update(port: nil, apiKey: LocalAPIKey.normalized(initialConfig.localAPIKey))
        let tunnelClient = CloudflareTunnelClient(
            localPortProvider: { snapshot.currentPort() },
            apiKeyProvider: { snapshot.currentAPIKey() },
            sharedAPIKeysProvider: { sharedKeyStore.currentKeys },
            tunnelOriginToken: httpServer.tunnelOriginToken
        )

        self.invocations = invocations
        self.pool = signerPool
        self.upstream = upstreamClient
        self.server = httpServer
        self.tunnel = tunnelClient
        self.keepAlive = backgroundKeepAlive

        updateLogStoragePolicies(initialConfig)
        if let legacyFailureFile = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first?
            .appendingPathComponent("GGGateway/last_auth_failure_diag.json") {
            try? FileManager.default.removeItem(at: legacyFailureFile)
        }

        backgroundKeepAlive.location.onAuthorizationResolved = { [weak self] granted in
            self?.finishLocationAuthorization(granted: granted)
        }

        Publishers.CombineLatest(httpServer.$isStarting, httpServer.$isRunning)
            .map { starting, running in starting || running }
            .removeDuplicates()
            .sink { [weak self] serviceActive in
                guard let self else { return }
                self.keepAlive.sync(mode: self.config.keepAliveMode, enabled: serviceActive && self.config.keepAliveEnabled)
            }
            .store(in: &cancellables)
        Publishers.CombineLatest(httpServer.$isRunning, httpServer.$boundPort)
            .removeDuplicates { $0.0 == $1.0 && $0.1 == $1.1 }
            .sink { [weak self] running, port in
                self?.syncTunnelRuntime(serverRunning: running, boundPort: port)
            }
            .store(in: &cancellables)
        httpServer.$isRunning.removeDuplicates().dropFirst().sink { [weak self] _ in
            self?.objectWillChange.send()
        }.store(in: &cancellables)
        NotificationCenter.default.publisher(for: UIApplication.protectedDataDidBecomeAvailableNotification)
            .receive(on: DispatchQueue.main)
            .sink { [weak self] _ in self?.pool.recoverAccountStorageIfNeeded() }
            .store(in: &cancellables)

        logger.info("App", "GG Gateway 本地服务已初始化")
    }

    func setKeepAliveEnabledByUser(_ enabled: Bool) {
        if enabled && config.keepAliveMode == .location {
            guard !config.keepAliveEnabled else { return }
            beginLocationKeepAliveChange(.enable)
            return
        }

        cancelLocationKeepAliveChange()
        if config.keepAliveEnabled != enabled {
            config.keepAliveEnabled = enabled
        }
    }

    func setKeepAliveModeByUser(_ mode: KeepAliveMode) {
        guard mode != config.keepAliveMode else { return }
        if mode == .location {
            beginLocationKeepAliveChange(.selectMode)
            return
        }

        cancelLocationKeepAliveChange()
        config.keepAliveMode = mode
    }

    func acceptLocationDisclosure(_ action: LocationKeepAliveAction) {
        guard locationAuthorizationAction == nil else { return }

        config.hasAcceptedLocationKeepAliveDisclosure = true
        requestLocationAuthorization(for: action, afterDisclosure: true)
    }

    var canShowLocationPrivacyHelp: Bool { locationAlert == nil && locationAuthorizationAction == nil }

    func showLocationPrivacyHelp() {
        guard canShowLocationPrivacyHelp else { return }
        locationAlert = .privacyHelp
    }

    func requestLocationKeepAliveAuthorization() {
        beginLocationKeepAliveChange(.reauthorize)
    }

    private func beginLocationKeepAliveChange(_ action: LocationKeepAliveAction) {
        guard locationAlert == nil, locationAuthorizationAction == nil else { return }
        if config.hasAcceptedLocationKeepAliveDisclosure {
            requestLocationAuthorization(for: action)
        } else {
            locationAlert = .disclosure(action)
        }
    }

    private func requestLocationAuthorization(for action: LocationKeepAliveAction, afterDisclosure: Bool = false) {
        locationAuthorizationAction = action
        if afterDisclosure {
            // Leave time for the disclosure alert to dismiss before presenting a permission prompt.
            locationAuthorizationTask = Task { [weak self] in
                do { try await Task.sleep(for: .milliseconds(400)) }
                catch { return }
                guard let self, !Task.isCancelled else { return }
                locationAuthorizationTask = nil
                keepAlive.location.requestAuthorization()
            }
        } else {
            keepAlive.location.requestAuthorization()
        }
    }

    private func finishLocationAuthorization(granted: Bool) {
        let action = locationAuthorizationAction
        locationAuthorizationAction = nil
        guard let action else { return }
        if granted {
            switch action {
            case .selectMode: config.keepAliveMode = .location
            case .enable: config.keepAliveEnabled = true
            case .reauthorize:
                keepAlive.sync(mode: config.keepAliveMode, enabled: config.keepAliveEnabled && (server.isRunning || server.isStarting))
            }
        } else if keepAlive.location.needsSystemSettingsUpgrade {
            locationAlert = .permission(servicesDisabled: keepAlive.location.locationServicesDisabled)
        }
    }

    private func cancelLocationKeepAliveChange() {
        if locationAlert != nil {
            locationAlert = nil
        }
        locationAuthorizationTask?.cancel()
        locationAuthorizationTask = nil
        if locationAuthorizationAction != nil {
            locationAuthorizationAction = nil
            keepAlive.location.cancelAuthorizationRequest()
        }
    }

    func toggleService() {
        if server.isRunning || server.isStarting {
            activeTunnelToken = nil
            Task { await tunnel.stop() }
            server.stop()
            return
        }
        server.start()
    }

    enum TunnelTokenStorageError: LocalizedError {
        case saveFailed
        case clearFailed

        var errorDescription: String? {
            switch self {
            case .saveFailed: return "无法保存 Tunnel Token，请检查系统钥匙串或设备存储空间。"
            case .clearFailed: return "无法清除 Tunnel Token，请重试。"
            }
        }
    }

    var hasValidCloudflareTunnelToken: Bool {
        !cloudflareTunnelToken.isEmpty && (try? CloudflareTunnelToken.parse(cloudflareTunnelToken)) != nil
    }

    func saveCloudflareTunnelToken(_ rawInput: String) throws {
        let trimmed = rawInput.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty {
            guard store.saveCloudflareTunnelToken("") else {
                throw TunnelTokenStorageError.clearFailed
            }
            cloudflareTunnelToken = ""
            if config.cloudflareTunnelEnabled {
                config.cloudflareTunnelEnabled = false
            } else {
                syncTunnelRuntime()
            }
            return
        }
        let parsed = try CloudflareTunnelToken.parse(trimmed)
        guard store.saveCloudflareTunnelToken(parsed.rawToken) else {
            throw TunnelTokenStorageError.saveFailed
        }
        cloudflareTunnelToken = parsed.rawToken
        syncTunnelRuntime()
    }

    func retryCloudflareTunnel() {
        guard server.isRunning, config.cloudflareTunnelEnabled, hasValidCloudflareTunnelToken else { return }
        let apiKey = LocalAPIKey.normalized(config.localAPIKey)
        guard !apiKey.isEmpty else { return }
        let desiredConnections = min(
            ProxyConfig.cloudflareTunnelConnectionsRange.upperBound,
            max(ProxyConfig.cloudflareTunnelConnectionsRange.lowerBound, config.cloudflareTunnelConnections)
        )
        tunnelSnapshot.update(port: server.boundPort, apiKey: apiKey)
        activeTunnelToken = cloudflareTunnelToken
        activeTunnelConnections = desiredConnections
        do {
            try tunnel.start(rawToken: cloudflareTunnelToken, connectionCount: desiredConnections)
        } catch {
            logger.warn("Tunnel", "重启 Cloudflare 隧道失败：\(error.localizedDescription)")
        }
    }

    private func syncTunnelRuntime(serverRunning: Bool? = nil, boundPort: UInt16? = nil) {
        let isRunning = serverRunning ?? server.isRunning
        let port = boundPort ?? server.boundPort
        let apiKey = LocalAPIKey.normalized(config.localAPIKey)
        tunnelSnapshot.update(port: isRunning ? port : nil, apiKey: apiKey)

        let desiredToken: String? = (isRunning && config.cloudflareTunnelEnabled && !apiKey.isEmpty && hasValidCloudflareTunnelToken)
            ? cloudflareTunnelToken
            : nil
        let desiredConnections = desiredToken == nil
            ? 0
            : min(
                ProxyConfig.cloudflareTunnelConnectionsRange.upperBound,
                max(ProxyConfig.cloudflareTunnelConnectionsRange.lowerBound, config.cloudflareTunnelConnections)
            )
        guard desiredToken != activeTunnelToken || desiredConnections != activeTunnelConnections else { return }
        activeTunnelToken = desiredToken
        activeTunnelConnections = desiredConnections
        if let token = desiredToken {
            do {
                try tunnel.start(rawToken: token, connectionCount: desiredConnections)
            } catch {
                logger.warn("Tunnel", "启动 Cloudflare 隧道失败：\(error.localizedDescription)")
            }
        } else {
            Task { await tunnel.stop() }
        }
    }

    func handleDidBecomeActive() {
        pool.recoverAccountStorageIfNeeded()
        pool.pruneExpiredCooldowns()
        logger.archive.pruneExpired()
        rawCaptures.pruneExpired()
        invocations.refresh()
        keepAlive.handleDidBecomeActive()
        Task { await updateChecker.check() }
    }

    func handleDidEnterBackground() {
        logger.archive.flush()
        invocations.refresh()
    }

    private func updateLogStoragePolicies(_ config: ProxyConfig) {
        invocations.updatePolicy(
            retain: config.retainInvocationHistory,
            maxStorageMB: config.invocationMaxStorageMB,
            retentionDays: config.invocationRetentionDays
        )
        logger.archive.updatePolicy(
            isEnabled: config.retainRuntimeLogs,
            maxStorageMB: config.runtimeLogMaxStorageMB,
            retentionDays: config.runtimeLogRetentionDays
        )
        rawCaptures.updatePolicy(
            maxStorageMB: config.rawCaptureMaxStorageMB,
            retentionHours: config.rawCaptureRetentionHours
        )
    }

    func refreshAccount(id accountID: UUID, reloadPage: Bool = true) async {
        guard server.isRunning, pool.regionPauseMessage == nil, pool.profile(for: accountID) != nil, !pool.isEditingCredentials(for: accountID) else { return }
        do {
            let signer = pool.signer(for: accountID)
            try await signer.bootstrapSigner(forceReset: reloadPage, reloadPage: reloadPage)
            await server.refreshModelCatalog(for: accountID)
        } catch {
            let name = pool.profile(for: accountID)?.label ?? "账号"
            logger.error("Session", "[\(name)] 刷新会话失败：\(error.localizedDescription)")
        }
    }

    func setModelAlias(canonical rawCanonical: String, alias rawAlias: String?) -> String? {
        let canonical = PlaygroundModelCatalog.canonicalUpstreamModel(rawCanonical)
        guard !canonical.isEmpty else { return "模型名称不能为空。" }
        let normalized = rawAlias.map(ModelAliases.normalize).flatMap { $0.isEmpty ? nil : $0 }
        var updated = config.modelAliases
        if let normalized {
            let entries = server.modelCatalog.entries.isEmpty ? server.quotaCatalogSnapshot.entries : server.modelCatalog.entries
            if let error = ModelAliases.validate(
                alias: normalized,
                canonical: canonical,
                entries: entries,
                existingAliases: updated
            ) {
                return error
            }
            updated[canonical] = normalized
        } else {
            updated.removeValue(forKey: canonical)
        }
        config.modelAliases = ModelAliases.cleanedAliases(updated)
        return nil
    }

    func refreshAfterCredentialUpdate(id accountID: UUID) {
        guard pool.regionPauseMessage == nil, pool.profile(for: accountID) != nil else { return }
        if server.isRunning {
            Task { await refreshAccount(id: accountID, reloadPage: false) }
        } else {
            Task { _ = await upstream.fetchBenefitTier(for: accountID, allowWhenStopped: true) }
        }
    }
}
