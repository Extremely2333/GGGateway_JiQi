struct ClientConnection {
    static let protocols: [APIProtocolKind] = [.openAI, .gemini]
    let port: UInt16
    let key: String
    init(port: UInt16, key: String) {
        self.port = port
        self.key = LocalAPIKey.normalized(key)
    }

    var baseURL: String { "http://127.0.0.1:\(port)" }

    var maskedKey: String {
        guard !key.isEmpty else { return "未设置" }
        let prefix = key.hasPrefix("gemini-") ? "gemini-" : ""
        guard key.count - prefix.count > 12 else { return prefix + "••••••••" }
        return prefix + "••••••" + key.suffix(4)
    }

}
