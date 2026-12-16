import AVFoundation
import AVKit
import Combine
import Darwin
import SwiftUI
import UIKit

@MainActor
final class BackgroundKeepAlive: NSObject, ObservableObject {
    let location = BackgroundLocationKeepAlive()

    @Published private(set) var mode: KeepAliveMode?
    @Published private(set) var lastError: String?
    @Published private(set) var videoLayer: AVPlayerLayer?
    @Published private(set) var canStartPictureInPicture = false
    @Published private(set) var isStarting = false
    @Published private(set) var isWaitingForForeground = false
    @Published private var isNonLocationRunning = false

    private let logger = DiagnosticLogger.shared
    private var desiredMode: KeepAliveMode?
    private var mediaServicesAvailable = true
    private var audioInterrupted = false
    private var retriedUnexpectedAudioStop = false
    private var recoveryTask: Task<Void, Never>?
    private var audio: AVAudioPlayer?
    private var video: AVQueuePlayer?
    private var videoLooper: AVPlayerLooper?
    private var pictureController: AVPictureInPictureController?
    private var pictureObservation: NSKeyValueObservation?
    private var videoObservation: NSKeyValueObservation?
    private var pictureState: PictureState = .inline
    private var releasePictureAfterStop = false
    private var ownsAudioSession = false
    private var subscriptions = Set<AnyCancellable>()

    private enum PictureState {
        case inline, starting, active, stopping
    }

    override init() {
        super.init()
        location.objectWillChange.sink { [weak self] in self?.objectWillChange.send() }
            .store(in: &subscriptions)
        location.onAvailabilityChecked = { [weak self] in
            guard let self, self.desiredMode == .location else { return }
            if self.location.isAuthorized {
                self.startIfNeeded()
            } else {
                self.mode = nil
                self.isWaitingForForeground = false
            }
        }
        NotificationCenter.default.publisher(for: AVAudioSession.interruptionNotification)
            .receive(on: DispatchQueue.main)
            .sink { [weak self] notification in
                self?.handleAudioInterruption(notification)
            }
            .store(in: &subscriptions)
        NotificationCenter.default.publisher(for: AVAudioSession.routeChangeNotification)
            .receive(on: DispatchQueue.main)
            .sink { [weak self] in self?.handleRouteChange($0) }
            .store(in: &subscriptions)
        NotificationCenter.default.publisher(for: AVAudioSession.mediaServicesWereLostNotification)
            .receive(on: DispatchQueue.main)
            .sink { [weak self] _ in self?.mediaServicesWereLost() }
            .store(in: &subscriptions)
        NotificationCenter.default.publisher(for: AVAudioSession.mediaServicesWereResetNotification)
            .receive(on: DispatchQueue.main)
            .sink { [weak self] _ in self?.mediaServicesWereReset() }
            .store(in: &subscriptions)
        observeAudioResumption()
    }

    var isRunning: Bool {
        switch mode {
        case .location: return location.isRunning
        case .silentAudio: return isNonLocationRunning && audio?.isPlaying == true
        default: return isNonLocationRunning
        }
    }

    func sync(mode requestedMode: KeepAliveMode, enabled: Bool) {
        let next = enabled ? requestedMode : nil
        if next != desiredMode {
            desiredMode = next
            if next == nil || next == .location { audioInterrupted = false }
            resetMode()
            retriedUnexpectedAudioStop = false
            lastError = nil
        }
        startIfNeeded()
    }

    private var isInBackground: Bool { UIApplication.shared.applicationState == .background }
    private var pictureControllerID: ObjectIdentifier? { pictureController.map(ObjectIdentifier.init) }

    private func startIfNeeded(allowBackgroundAudioRecovery: Bool = false) {
        guard let desiredMode, !releasePictureAfterStop else { return }
        if desiredMode == .location {
            if !location.isRunning && isInBackground {
                isWaitingForForeground = true
                return
            }
            isWaitingForForeground = false
            location.syncRunningState(enabled: true)
            mode = location.isRunning ? .location : nil
            return
        }

        guard mediaServicesAvailable, !audioInterrupted else { return }
        switch desiredMode {
        case .silentAudio where isRunning, .pictureInPicture where pictureController != nil:
            isWaitingForForeground = false
            return
        default:
            break
        }
        if isInBackground && !(desiredMode == .silentAudio && allowBackgroundAudioRecovery) {
            isWaitingForForeground = true
            return
        }
        isWaitingForForeground = false
        if desiredMode == .silentAudio {
            startSilentAudio(resuming: mode == .silentAudio || lastError != nil)
        } else {
            preparePictureInPicture()
        }
    }

    private func resetMode(forceReleasePicture: Bool = false) {
        recoveryTask?.cancel()
        recoveryTask = nil
        location.stop()
        pictureObservation = nil
        videoObservation = nil
        canStartPictureInPicture = false
        audio?.stop()
        audio = nil
        mode = nil
        isNonLocationRunning = false
        isStarting = false
        isWaitingForForeground = false

        if !forceReleasePicture, let controller = pictureController, pictureState != .inline || controller.isPictureInPictureActive {
            releasePictureAfterStop = true
            controller.canStartPictureInPictureAutomaticallyFromInline = false
            stopPictureIfActive(controller)
        } else {
            releasePictureResources()
        }
    }

    private func stopPictureIfActive(_ controller: AVPictureInPictureController) {
        guard pictureState != .stopping, controller.isPictureInPictureActive else { return }
        pictureState = .stopping
        controller.stopPictureInPicture()
    }

    private func releasePictureResources() {
        releasePictureAfterStop = false
        pictureState = .inline
        pictureController?.delegate = nil
        pictureController = nil
        video?.pause()
        videoLooper?.disableLooping()
        videoLooper = nil
        video = nil
        videoLayer = nil
        deactivatePlayback()
    }

    func handleDidBecomeActive() {
        location.handleDidBecomeActive()
        audioInterrupted = false
        retriedUnexpectedAudioStop = false
        if desiredMode != .location { startIfNeeded() }
        if mode == .pictureInPicture { resumeVideoIfNeeded() }
    }

    func startPictureInPicture() {
        guard let controller = pictureController, pictureState == .inline, !releasePictureAfterStop,
              !controller.isPictureInPictureActive,
              mediaServicesAvailable, !audioInterrupted else { return }
        lastError = nil
        resumeVideoIfNeeded()
        guard pictureController === controller else { return }
        guard controller.isPictureInPicturePossible else {
            report("视频仍在准备，请稍后再开启画中画。")
            return
        }
        pictureState = .starting
        isStarting = true
        controller.startPictureInPicture()
    }

    private func configurePlayback() throws {
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.playback, mode: .default, options: .mixWithOthers)
        try session.setActive(true)
        ownsAudioSession = true
    }

    private func deactivatePlayback() {
        guard ownsAudioSession else { return }
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        ownsAudioSession = false
    }

    private func startSilentAudio(resuming: Bool = false) {
        do {
            try configurePlayback()
            if audio?.play() != true {
                audio?.stop()
                audio = nil
                guard let url = Bundle.main.url(forResource: "KeepAliveAudio", withExtension: "wav") else {
                    throw PlaybackError.missingMedia
                }
                let player = try AVAudioPlayer(contentsOf: url)
                player.numberOfLoops = -1
                player.delegate = self
                guard player.prepareToPlay(), player.play() else { throw PlaybackError.cannotPlay }
                audio = player
            }
            mode = .silentAudio
            isNonLocationRunning = audio?.isPlaying == true
            guard isNonLocationRunning else { throw PlaybackError.cannotPlay }
            lastError = nil
            logger.info("KeepAlive", resuming ? "无声音频保活已恢复" : "无声音频保活已启动")
        } catch {
            resetMode()
            isWaitingForForeground = isInBackground
            report(error.localizedDescription)
        }
    }

    private func preparePictureInPicture() {
        guard AVPictureInPictureController.isPictureInPictureSupported() else {
            report("此设备不支持画中画。")
            return
        }
        do {
            guard let url = Bundle.main.url(forResource: "KeepAliveVideo", withExtension: "mp4") else {
                throw PlaybackError.missingMedia
            }
            try configurePlayback()
            let player = AVQueuePlayer()
            player.isMuted = true
            let looper = AVPlayerLooper(player: player, templateItem: AVPlayerItem(url: url))
            let layer = AVPlayerLayer(player: player)
            guard let controller = AVPictureInPictureController(playerLayer: layer) else {
                throw PlaybackError.cannotPlay
            }
            controller.delegate = self
            controller.requiresLinearPlayback = true
            controller.canStartPictureInPictureAutomaticallyFromInline = true
            mode = .pictureInPicture
            pictureController = controller
            video = player
            videoLooper = looper
            videoLayer = layer
            pictureObservation = controller.observe(\.isPictureInPicturePossible, options: [.initial, .new]) { [weak self] observed, _ in
                let controllerID = ObjectIdentifier(observed)
                Task { @MainActor in
                    guard let self, let controller = self.pictureController,
                          ObjectIdentifier(controller) == controllerID, !self.releasePictureAfterStop else { return }
                    self.canStartPictureInPicture = controller.isPictureInPicturePossible
                }
            }
            videoObservation = player.observe(\.timeControlStatus, options: [.new]) { [weak self] observed, _ in
                let playerID = ObjectIdentifier(observed)
                Task { @MainActor in
                    guard let self, let video = self.video, ObjectIdentifier(video) == playerID else { return }
                    self.updatePictureInPictureRunningState()
                }
            }
            player.play()
            lastError = nil
        } catch {
            resetMode()
            report(error.localizedDescription)
        }
    }

    private func resumeVideoIfNeeded() {
        guard desiredMode == .pictureInPicture, !releasePictureAfterStop, pictureState != .stopping,
              mediaServicesAvailable, !audioInterrupted, let video else { return }
        guard !isInBackground || pictureController?.isPictureInPictureActive == true else { return }
        pictureController?.canStartPictureInPictureAutomaticallyFromInline = true
        guard video.timeControlStatus == .paused || !ownsAudioSession else { return }
        do {
            if !ownsAudioSession { try configurePlayback() }
            video.play()
            lastError = nil
        } catch {
            resetMode()
            isWaitingForForeground = isInBackground
            report(error.localizedDescription)
        }
    }

    private func updatePictureInPictureRunningState() {
        let running = !releasePictureAfterStop && pictureState != .stopping
            && pictureController?.isPictureInPictureActive == true
            && pictureController?.isPictureInPictureSuspended != true
            && video?.timeControlStatus == .playing && !audioInterrupted && mediaServicesAvailable
        if isNonLocationRunning != running { isNonLocationRunning = running }
    }

    private func handleAudioInterruption(_ notification: Notification) {
        guard let rawType = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: rawType) else { return }
        if type == .began {
            guard desiredMode == .silentAudio || desiredMode == .pictureInPicture else { return }
            audioInterrupted = true
            recoveryTask?.cancel()
            ownsAudioSession = false
            audio?.pause()
            video?.pause()
            isNonLocationRunning = false
            report("系统中断了保活媒体播放。")
        } else if type == .ended {
            audioInterrupted = false
            retriedUnexpectedAudioStop = false
            schedulePlaybackRecovery()
        }
    }

    private func handleRouteChange(_ notification: Notification) {
        guard let raw = notification.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt,
              let reason = AVAudioSession.RouteChangeReason(rawValue: raw),
              reason == .oldDeviceUnavailable || reason == .newDeviceAvailable || reason == .noSuitableRouteForCategory else { return }
        if reason == .oldDeviceUnavailable, desiredMode == .silentAudio, let audio {
            audio.pause()
            isNonLocationRunning = false
            report("音频输出设备已断开，正在恢复无声音频。")
        }
        retriedUnexpectedAudioStop = false
        schedulePlaybackRecovery()
    }

    private func schedulePlaybackRecovery() {
        guard desiredMode == .silentAudio || desiredMode == .pictureInPicture else { return }
        recoveryTask?.cancel()
        recoveryTask = Task { [weak self] in
            do { try await Task.sleep(for: .milliseconds(250)) } catch { return }
            guard let self else { return }
            recoveryTask = nil
            if desiredMode == .silentAudio, audio?.isPlaying != true, isNonLocationRunning {
                isNonLocationRunning = false
                report("无声音频播放已中断。")
            }
            updateMediaAfterRecovery()
        }
    }

    private func updateMediaAfterRecovery() {
        startIfNeeded(allowBackgroundAudioRecovery: true)
        if desiredMode == .pictureInPicture {
            resumeVideoIfNeeded()
            updatePictureInPictureRunningState()
        }
    }

    private func mediaServicesWereLost() {
        mediaServicesAvailable = false
        ownsAudioSession = false
        let wantsMedia = desiredMode == .silentAudio || desiredMode == .pictureInPicture
        guard wantsMedia || releasePictureAfterStop else { return }
        resetMode(forceReleasePicture: true)
        if wantsMedia {
            report("系统媒体服务已中断，等待恢复。")
        } else {
            startIfNeeded()
        }
    }

    private func mediaServicesWereReset() {
        mediaServicesAvailable = true
        audioInterrupted = false
        retriedUnexpectedAudioStop = false
        let wantsMedia = desiredMode == .silentAudio || desiredMode == .pictureInPicture
        guard wantsMedia || releasePictureAfterStop else { return }
        ownsAudioSession = false
        resetMode(forceReleasePicture: true)
        if wantsMedia {
            schedulePlaybackRecovery()
        } else {
            startIfNeeded()
        }
    }

    private func observeAudioResumption() {
        guard #available(iOS 27.0, *), let handle = dlopen(nil, RTLD_LAZY) else { return }
        defer { dlclose(handle) }
        // Resolve the public notification at runtime so Xcode 26 builds can also observe it.
        guard let symbol = dlsym(handle, "AVAudioSessionResumptionRecommendationNotification"),
              let value = symbol.load(as: UnsafeRawPointer?.self) else { return }
        let name = Notification.Name(Unmanaged<NSString>.fromOpaque(value).takeUnretainedValue() as String)
        NotificationCenter.default.publisher(for: name)
            .receive(on: DispatchQueue.main)
            .sink { [weak self] _ in
                self?.audioInterrupted = false
                self?.schedulePlaybackRecovery()
            }
            .store(in: &subscriptions)
    }

    private func audioPlaybackEnded(_ playerID: ObjectIdentifier, message: String) {
        guard let audio, ObjectIdentifier(audio) == playerID else { return }
        resetMode()
        report(message)
        if !retriedUnexpectedAudioStop {
            retriedUnexpectedAudioStop = true
            schedulePlaybackRecovery()
        }
    }

    private func report(_ message: String) {
        lastError = message
        logger.warn("KeepAlive", message)
    }

    private enum PlaybackError: LocalizedError {
        case missingMedia, cannotPlay

        var errorDescription: String? {
            switch self {
            case .missingMedia: return "找不到保活媒体。"
            case .cannotPlay: return "无法启动保活媒体播放。"
            }
        }
    }
}

extension BackgroundKeepAlive: AVAudioPlayerDelegate {
    nonisolated func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
        let playerID = ObjectIdentifier(player)
        Task { @MainActor [weak self] in
            self?.audioPlaybackEnded(playerID, message: flag ? "无声音频循环已停止。" : "无声音频播放失败。")
        }
    }

    nonisolated func audioPlayerDecodeErrorDidOccur(_ player: AVAudioPlayer, error: Error?) {
        let playerID = ObjectIdentifier(player)
        let message = error?.localizedDescription ?? "无声音频解码失败。"
        Task { @MainActor [weak self] in
            self?.audioPlaybackEnded(playerID, message: message)
        }
    }
}

extension BackgroundKeepAlive: AVPictureInPictureControllerDelegate {
    nonisolated func pictureInPictureControllerWillStartPictureInPicture(_ controller: AVPictureInPictureController) {
        let id = ObjectIdentifier(controller)
        DispatchQueue.main.async { [weak self] in
            guard let self, self.pictureControllerID == id, !self.releasePictureAfterStop,
                  self.pictureState == .inline || self.pictureState == .starting else { return }
            self.pictureState = .starting
            self.lastError = nil
            self.isStarting = true
        }
    }

    nonisolated func pictureInPictureControllerDidStartPictureInPicture(_ controller: AVPictureInPictureController) {
        let id = ObjectIdentifier(controller)
        DispatchQueue.main.async { [weak self] in
            guard let self, let controller = self.pictureController, ObjectIdentifier(controller) == id else { return }
            if self.pictureState != .stopping { self.pictureState = .active }
            if self.releasePictureAfterStop {
                self.stopPictureIfActive(controller)
                return
            }
            self.isStarting = false
            self.updatePictureInPictureRunningState()
            self.logger.info("KeepAlive", "画中画保活已启动")
        }
    }

    nonisolated func pictureInPictureControllerWillStopPictureInPicture(_ controller: AVPictureInPictureController) {
        let id = ObjectIdentifier(controller)
        DispatchQueue.main.async { [weak self] in
            guard let self, self.pictureControllerID == id else { return }
            self.pictureState = .stopping
            self.isStarting = false
            self.isNonLocationRunning = false
        }
    }

    nonisolated func pictureInPictureControllerDidStopPictureInPicture(_ controller: AVPictureInPictureController) {
        let id = ObjectIdentifier(controller)
        DispatchQueue.main.async { [weak self] in
            guard let self, self.pictureControllerID == id else { return }
            self.isStarting = false
            self.isNonLocationRunning = false
            self.logger.info("KeepAlive", "画中画保活已停止")
            self.pictureState = .inline
            if self.releasePictureAfterStop {
                self.releasePictureResources()
                self.startIfNeeded()
            } else {
                self.resumeVideoIfNeeded()
            }
        }
    }

    nonisolated func pictureInPictureController(_ controller: AVPictureInPictureController, failedToStartPictureInPictureWithError error: Error) {
        let id = ObjectIdentifier(controller)
        DispatchQueue.main.async { [weak self] in
            guard let self, self.pictureControllerID == id else { return }
            self.pictureState = .inline
            self.isStarting = false
            self.isNonLocationRunning = false
            if self.releasePictureAfterStop {
                self.releasePictureResources()
                self.startIfNeeded()
                return
            }
            self.report(error.localizedDescription)
            self.resumeVideoIfNeeded()
        }
    }

    nonisolated func pictureInPictureController(
        _ controller: AVPictureInPictureController,
        restoreUserInterfaceForPictureInPictureStopWithCompletionHandler completionHandler: @escaping @Sendable (Bool) -> Void
    ) {
        let id = ObjectIdentifier(controller)
        DispatchQueue.main.async { [weak self] in
            guard let self, self.pictureControllerID == id, !self.releasePictureAfterStop else {
                completionHandler(false)
                return
            }
            // The inline layer remains hosted at the root across tab switches and PiP transitions.
            completionHandler(self.videoLayer?.superlayer != nil)
        }
    }
}

struct KeepAliveVideoPreview: UIViewRepresentable {
    let videoLayer: AVPlayerLayer

    func makeUIView(context: Context) -> HostView { HostView() }

    func updateUIView(_ view: HostView, context: Context) {
        guard view.videoLayer !== videoLayer else { return }
        view.videoLayer?.removeFromSuperlayer()
        view.videoLayer = videoLayer
        view.layer.addSublayer(videoLayer)
        view.setNeedsLayout()
    }

    static func dismantleUIView(_ view: HostView, coordinator: Void) {
        if let videoLayer = view.videoLayer, videoLayer.superlayer === view.layer {
            videoLayer.removeFromSuperlayer()
        }
        view.videoLayer = nil
    }

    final class HostView: UIView {
        var videoLayer: AVPlayerLayer?

        override func layoutSubviews() {
            super.layoutSubviews()
            videoLayer?.frame = bounds
        }
    }
}
