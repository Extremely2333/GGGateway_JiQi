import Foundation

enum PlaygroundHookScript {
    private final class BundleToken {}

    static let scriptMessageHandlerName = "ggSignerBridge"
    static let bootstrapModel = "gemini-3.8-flash"
    static let bootstrapTimeout: Duration = .seconds(32)

    private static let fallbackAPIKey = "AIzaSyDdP816MREB3SkjZO04QXbjsigfcI0GWOs"

    static let defaultAPIKey: String = {
        if let text = loadSharedResource(named: "playground-site-key", extension: "txt")?
            .trimmingCharacters(in: .whitespacesAndNewlines),
           !text.isEmpty {
            return text
        }
        return fallbackAPIKey
    }()

    /// Injected at `.atDocumentStart` in `WKContentWorld.page` when running in `.fullPage` mode.
    /// Loaded from the cross-platform `shared/scripts/playground-hook.js` app bundle resource.
    static let source: String = {
        guard let script = loadSharedResource(named: "playground-hook", extension: "js"),
              !script.isEmpty else {
            DiagnosticLogger.shared.error("Session", "缺少共享资源 playground-hook.js")
            return ""
        }
        return script
    }()

    static func temporaryChatURL(authUserIndex: String = "0") -> URL? {
        let rawIndex = authUserIndex.trimmingCharacters(in: .whitespacesAndNewlines)
        let index = rawIndex.utf8.allSatisfy { (48...57).contains($0) } ? UInt(rawIndex) ?? 0 : 0
        var url = URLComponents()
        url.scheme = "https"
        url.host = "aistudio.google.com"
        url.path = index == 0 ? "/prompts/new_chat" : "/u/\(index)/prompts/new_chat"
        url.queryItems = [URLQueryItem(name: "temporary", value: "true"), URLQueryItem(name: "model", value: bootstrapModel)]
        return url.url
    }

    static func authUserIndex(in url: URL) -> UInt? {
        guard url.scheme == "https", url.host == "aistudio.google.com" else { return nil }
        let segments = url.pathComponents.dropFirst()
        if segments.first == "prompts" { return 0 }
        guard segments.count >= 3, segments.first == "u", segments.dropFirst(2).first == "prompts" else { return nil }
        return segments.dropFirst().first.flatMap(UInt.init)
    }

    static func loadSharedResource(named name: String, extension ext: String) -> String? {
        let bundles = [Bundle.main, Bundle(for: BundleToken.self)]
        for bundle in bundles {
            if let url = bundle.url(forResource: name, withExtension: ext),
               let content = try? String(contentsOf: url, encoding: .utf8) {
                return content
            }
        }
        return nil
    }
}
