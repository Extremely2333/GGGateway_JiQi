import Foundation
import XCTest
@testable import GGGateway

final class AppReleaseSourceTests: XCTestCase {
    func testSelectsHighestPublishedIOSVersionWithAnUploadedIPA() throws {
        let body = """
        [
          {"tag_name":"android-v2.0.0","draft":false,"prerelease":false,"assets":[{"name":"GGGateway-Android-v2.0.0.apk","state":"uploaded","size":3}]},
          {"tag_name":"ios-v0.12.0","draft":false,"prerelease":false,"assets":[]},
          {"tag_name":"ios-v0.13.0","draft":true,"prerelease":false,"assets":[{"name":"GGGateway-iOS-v0.13.0.ipa","state":"uploaded","size":3}]},
          {"tag_name":"ios-v0.14.0","draft":false,"prerelease":true,"assets":[{"name":"GGGateway-iOS-v0.14.0.ipa","state":"uploaded","size":3}]},
          {"tag_name":"ios-v0.11.0","draft":false,"prerelease":false,"assets":[{"name":"GGGateway-iOS-v0.11.0.ipa","state":"starter","size":0}]},
          {"tag_name":"ios-v0.10.0","draft":false,"prerelease":false,"assets":[{"name":"GGGateway-iOS-v0.10.0.ipa","state":"uploaded","size":3}]},
          {"tag_name":"ios-v0.9.9","draft":false,"prerelease":false,"assets":[{"name":"GGGateway-iOS-v0.9.9.ipa","state":"uploaded","size":3}]}
        ]
        """
        let installed = try XCTUnwrap(AppReleaseVersion("0.9.0"))
        XCTAssertEqual(try AppReleaseSource.newestVersion(in: Data(body.utf8), minimum: installed).text, "0.10.0")
        XCTAssertNil(AppReleaseSource(repository: "example/GGGateway", installedVersion: "0.9.0-dev"))
        XCTAssertEqual(
            AppReleaseSource.repositoryURL(for: "example/GGGateway")?.absoluteString,
            "https://github.com/example/GGGateway"
        )
    }

    @MainActor
    func testSessionIgnoreRepromptsOnNewerVersionOrAppRestart() async throws {
        let suiteName = "AppReleaseSourceTests.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suiteName))
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let source = try XCTUnwrap(AppReleaseSource(repository: "example/GGGateway", installedVersion: "0.1.0"))
        var clock: TimeInterval = 1_000
        var remoteVersion = try XCTUnwrap(AppReleaseVersion("0.2.0"))

        let checker = AppUpdateChecker(
            source: source,
            defaults: defaults,
            now: { clock },
            fetchLatest: { _ in remoteVersion }
        )

        await checker.check()
        XCTAssertEqual(checker.activePrompt?.version, "0.2.0")

        // Ignore for this app session: resuming within or after 24h with same 0.2.0 must not re-prompt.
        checker.ignoreForSession(version: "0.2.0")
        XCTAssertNil(checker.activePrompt)

        clock += 60
        await checker.check()
        XCTAssertNil(checker.activePrompt)

        clock += 25 * 3600
        await checker.check()
        XCTAssertNil(checker.activePrompt)

        // Detecting an even newer version in the same session prompts again.
        remoteVersion = try XCTUnwrap(AppReleaseVersion("0.2.1"))
        clock += 25 * 3600
        await checker.check()
        XCTAssertEqual(checker.activePrompt?.version, "0.2.1")
        checker.ignoreForSession(version: "0.2.1")
        XCTAssertNil(checker.activePrompt)

        // Restarting the app (new AppUpdateChecker instance) re-prompts even inside the 24h check window.
        clock += 120
        let restarted = AppUpdateChecker(
            source: source,
            defaults: defaults,
            now: { clock },
            fetchLatest: { _ in
                XCTFail("Should use cached version within 24h cooldown")
                return remoteVersion
            }
        )
        await restarted.check()
        XCTAssertEqual(restarted.activePrompt?.version, "0.2.1")
    }

    @MainActor
    func testSkipVersionRequiresStrictlyNewerReleaseAndRespectsAutoCheckToggle() async throws {
        let suiteName = "AppReleaseSourceTests.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suiteName))
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let source = try XCTUnwrap(AppReleaseSource(repository: "example/GGGateway", installedVersion: "0.1.0"))
        var clock: TimeInterval = 5_000
        var remoteVersion = try XCTUnwrap(AppReleaseVersion("0.2.0"))

        let checker = AppUpdateChecker(
            source: source,
            defaults: defaults,
            now: { clock },
            fetchLatest: { _ in remoteVersion }
        )

        await checker.check()
        XCTAssertEqual(checker.activePrompt?.version, "0.2.0")

        checker.skip(version: "0.2.0")
        XCTAssertNil(checker.activePrompt)
        XCTAssertEqual(
            checker.status,
            .available(
                version: "0.2.0",
                url: try XCTUnwrap(URL(string: "https://github.com/example/GGGateway/releases/tag/ios-v0.2.0")),
                isSkipped: true
            )
        )

        // Neither restart nor manual check re-prompts while version <= 0.2.0.
        clock += 300
        let restarted = AppUpdateChecker(
            source: source,
            defaults: defaults,
            now: { clock },
            fetchLatest: { _ in remoteVersion }
        )
        await restarted.check()
        XCTAssertNil(restarted.activePrompt)
        await restarted.check(manual: true)
        XCTAssertNil(restarted.activePrompt)

        // Disabling auto-check suppresses automatic checks even when 0.3.0 is out, until manually checked.
        restarted.autoCheckEnabled = false
        remoteVersion = try XCTUnwrap(AppReleaseVersion("0.3.0"))
        clock += 25 * 3600
        await restarted.check()
        XCTAssertNil(restarted.activePrompt)

        await restarted.check(manual: true)
        XCTAssertEqual(restarted.activePrompt?.version, "0.3.0")
    }

    @MainActor
    func testManualFailurePreservesAvailableLinkAndResetDropsInFlightCheck() async throws {
        let suiteName = "AppReleaseSourceTests.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suiteName))
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let source = try XCTUnwrap(AppReleaseSource(repository: "example/GGGateway", installedVersion: "0.1.0"))
        var shouldFail = false
        let v020 = try XCTUnwrap(AppReleaseVersion("0.2.0"))

        let checker = AppUpdateChecker(
            source: source,
            defaults: defaults,
            now: { 10_000 },
            fetchLatest: { _ in
                if shouldFail { throw URLError(.cannotConnectToHost) }
                return v020
            }
        )

        await checker.check()
        checker.ignoreForSession(version: "0.2.0")
        shouldFail = true
        await checker.check(manual: true)
        XCTAssertEqual(
            checker.status,
            .available(
                version: "0.2.0",
                url: try XCTUnwrap(URL(string: "https://github.com/example/GGGateway/releases/tag/ios-v0.2.0")),
                isSkipped: false,
                checkFailed: true
            )
        )

        // Resetting while a check is suspended must discard the stale result.
        let (fetchStarted, fetchStartedContinuation) = AsyncStream<CheckedContinuation<AppReleaseVersion, Error>>.makeStream()
        let racing = AppUpdateChecker(
            source: source,
            defaults: defaults,
            now: { 99_000 },
            fetchLatest: { _ in
                try await withCheckedThrowingContinuation { continuation in
                    fetchStartedContinuation.yield(continuation)
                }
            }
        )
        let task = Task { await racing.check(manual: true) }
        var iterator = fetchStarted.makeAsyncIterator()
        let nextContinuation = await iterator.next()
        let resumeFetch = try XCTUnwrap(nextContinuation)
        XCTAssertEqual(racing.status, .checking)

        racing.resetPreferences()
        XCTAssertEqual(racing.status, .idle)

        resumeFetch.resume(returning: v020)
        await task.value
        XCTAssertEqual(racing.status, .idle)
        XCTAssertNil(racing.activePrompt)
    }
}
