import Foundation
import SwiftUI

@main
struct GGGatewayApp: App {
    private let isTestHost: Bool = {
        let environment = ProcessInfo.processInfo.environment
        return environment["XCTestBundlePath"] != nil || environment["XCTestConfigurationFilePath"] != nil
    }()

    var body: some Scene {
        WindowGroup {
            if isTestHost {
                Color.clear
            } else {
                ApplicationRoot()
            }
        }
    }
}

private struct ApplicationRoot: View {
    @StateObject private var container = AppContainer()
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        RootView()
            .environmentObject(container)
            .environmentObject(container.quotaStore)
            .environmentObject(container.updateChecker)
            .environmentObject(container.server)
            .environmentObject(container.tunnel)
            .environmentObject(container.pool)
            .environmentObject(container.keepAlive)
            .environmentObject(container.logger)
            .environmentObject(container.rawCaptures)
            .environmentObject(container.invocations)
            .environmentObject(container.sharedKeys)
            .environmentObject(container.replayStore)
            .onChange(of: scenePhase, initial: true) { _, newPhase in
                if newPhase == .active {
                    container.handleDidBecomeActive()
                } else if newPhase == .background {
                    container.handleDidEnterBackground()
                }
            }
    }
}
