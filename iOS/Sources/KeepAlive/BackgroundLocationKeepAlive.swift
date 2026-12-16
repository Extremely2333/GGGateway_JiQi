import Combine
import CoreLocation
import Foundation
import UIKit

@MainActor
final class BackgroundLocationKeepAlive: NSObject, ObservableObject {
    @Published private(set) var authorizationStatus: CLAuthorizationStatus = .notDetermined
    @Published private(set) var isRunning = false
    @Published private(set) var isAwaitingAuthorization = false
    @Published private(set) var locationServicesDisabled = false
    @Published private(set) var lastError: String?

    var onAuthorizationResolved: ((Bool) -> Void)?
    var onAvailabilityChecked: (() -> Void)?

    private let manager = CLLocationManager()
    private let logger = DiagnosticLogger.shared
    private var requestID: UUID?
    private var requestedSystemPrompt = false
    private var checkTask: Task<Void, Never>?
    private var promptDeadline: Task<Void, Never>?

    override init() {
        super.init()
        manager.delegate = self
        manager.desiredAccuracy = kCLLocationAccuracyThreeKilometers
        manager.distanceFilter = 250
        manager.pausesLocationUpdatesAutomatically = false
        manager.activityType = .other
        authorizationStatus = manager.authorizationStatus
    }

    var isAuthorized: Bool {
        !locationServicesDisabled && (authorizationStatus == .authorizedWhenInUse || authorizationStatus == .authorizedAlways)
    }

    var authorizationDescription: String {
        if locationServicesDisabled { return "定位服务已关闭" }
        switch authorizationStatus {
        case .authorizedAlways, .authorizedWhenInUse:
            return "已授权"
        case .denied, .restricted:
            return "未允许（请在系统设置开启）"
        case .notDetermined:
            return "未授权"
        @unknown default:
            return "未知状态"
        }
    }

    var needsSystemSettingsUpgrade: Bool {
        locationServicesDisabled || authorizationStatus == .denied || authorizationStatus == .restricted
    }

    func syncRunningState(enabled: Bool) {
        if enabled && isAuthorized {
            startLocationUpdates()
        } else {
            stop()
        }
    }

    func requestAuthorization() {
        guard requestID == nil else { return }
        let id = UUID()
        requestID = id
        isAwaitingAuthorization = true
        lastError = nil
        checkTask?.cancel()
        checkTask = Task { [weak self] in
            let enabled = await Self.servicesAreEnabled()
            guard let self, !Task.isCancelled, requestID == id else { return }
            updateAuthorization(servicesEnabled: enabled)
            defer { onAvailabilityChecked?() }
            if !enabled || needsSystemSettingsUpgrade {
                authorizationDenied()
            } else if isAuthorized {
                completeAuthorization(granted: true)
            } else if authorizationStatus == .notDetermined {
                requestedSystemPrompt = true
                logger.info("KeepAlive", "等待定位权限授权")
                manager.requestWhenInUseAuthorization()
                promptDeadline = Task { [weak self] in
                    do { try await Task.sleep(for: .seconds(45)) } catch { return }
                    guard let self, requestID == id, UIApplication.shared.applicationState == .active else { return }
                    refreshAuthorization(resolvingPrompt: true)
                }
            } else {
                completeAuthorization(granted: false)
            }
        }
    }

    func handleDidBecomeActive() {
        // The system can dismiss a permission prompt without changing the authorization status.
        if requestedSystemPrompt || requestID == nil {
            refreshAuthorization(resolvingPrompt: requestedSystemPrompt)
        }
    }

    func cancelAuthorizationRequest() {
        requestID = nil
        requestedSystemPrompt = false
        isAwaitingAuthorization = false
        checkTask?.cancel()
        checkTask = nil
        promptDeadline?.cancel()
        promptDeadline = nil
    }

    func stop() {
        if lastError != nil { lastError = nil }
        guard isRunning else { return }
        manager.stopUpdatingLocation()
        manager.allowsBackgroundLocationUpdates = false
        manager.showsBackgroundLocationIndicator = false
        isRunning = false
        logger.info("KeepAlive", "定位服务保活已停止")
    }

    private nonisolated static func servicesAreEnabled() async -> Bool {
        CLLocationManager.locationServicesEnabled()
    }

    private func refreshAuthorization(resolvingPrompt: Bool = false) {
        checkTask?.cancel()
        let id = requestID
        checkTask = Task { [weak self] in
            let enabled = await Self.servicesAreEnabled()
            guard let self, !Task.isCancelled, requestID == id else { return }
            updateAuthorization(servicesEnabled: enabled)
            if !enabled || needsSystemSettingsUpgrade {
                authorizationDenied()
            } else if id != nil, isAuthorized || resolvingPrompt {
                completeAuthorization(granted: isAuthorized)
            } else if !isAuthorized && isRunning {
                authorizationDenied()
            }
            onAvailabilityChecked?()
        }
    }

    private func updateAuthorization(servicesEnabled: Bool) {
        if locationServicesDisabled == servicesEnabled { locationServicesDisabled = !servicesEnabled }
        let status = manager.authorizationStatus
        if authorizationStatus != status {
            authorizationStatus = status
            logger.info("KeepAlive", "定位权限状态更新：\(authorizationDescription)")
        }
    }

    private func completeAuthorization(granted: Bool) {
        let wasPending = requestID != nil
        cancelAuthorizationRequest()
        if wasPending { onAuthorizationResolved?(granted) }
    }

    private func authorizationDenied() {
        let wasPending = requestID != nil
        let wasRunning = isRunning
        if wasPending || wasRunning {
            stop()
            let message = locationServicesDisabled ? "系统定位服务已关闭。" : "没有可用的定位权限。"
            lastError = message
            logger.warn("KeepAlive", message)
        }
        completeAuthorization(granted: false)
    }

    private func startLocationUpdates() {
        guard !isRunning else { return }
        manager.allowsBackgroundLocationUpdates = true
        manager.showsBackgroundLocationIndicator = true
        manager.startUpdatingLocation()
        isRunning = true
        lastError = nil
        logger.info("KeepAlive", "定位服务保活已启动")
    }
}

extension BackgroundLocationKeepAlive: CLLocationManagerDelegate {
    nonisolated func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        Task { @MainActor [weak self] in
            guard let self else { return }
            let status = self.manager.authorizationStatus
            guard self.authorizationStatus != status else { return }
            if status == .denied || status == .restricted {
                self.authorizationStatus = status
                self.stopAfterDenial()
            } else {
                self.refreshAuthorization(resolvingPrompt: self.requestedSystemPrompt)
            }
        }
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        Task { @MainActor in
            if self.isRunning { self.lastError = nil }
        }
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
        Task { @MainActor in
            let code = (error as? CLError)?.code
            if code == .locationUnknown { return }
            if code == .denied {
                self.stopAfterDenial()
            } else if self.isRunning {
                self.lastError = error.localizedDescription
                self.logger.warn("KeepAlive", "定位保活回调异常：\(error.localizedDescription)")
            }
        }
    }

    private func stopAfterDenial() {
        if isRunning {
            stop()
            lastError = "定位服务已停止，请检查系统定位权限。"
            logger.warn("KeepAlive", lastError ?? "")
        }
        refreshAuthorization(resolvingPrompt: true)
    }
}
