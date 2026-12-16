import Foundation
import Security

final class SessionStore: @unchecked Sendable {
    static let shared = SessionStore()

    enum AccountStorageError: LocalizedError {
        case keychain(OSStatus)
        case invalidKeychainData
        case unavailable

        var errorDescription: String? { "暂时无法读取已保存的账号，请重试。" }
    }

    private let configDefaultsKey = "com.gggateway.app.proxyConfig.v1"
    private let roundRobinDefaultsKey = "com.gggateway.app.roundRobinCursor"
    private let keychainService = "com.gggateway.app.session"
    private let poolAccountKey = "primary-pool-v2"
    private let tunnelTokenAccountKey = "cloudflare-tunnel-token-v1"

    private let poolQueue = DispatchQueue(label: "com.gggateway.app.account-store", qos: .userInitiated)
    private var poolReadFailed = false
    private var lastKeychainWriteFailure: OSStatus?

    private var encoder: JSONEncoder {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        encoder.dateEncodingStrategy = .iso8601
        return encoder
    }

    private var decoder: JSONDecoder {
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        return decoder
    }

    private init() {}

    func loadConfig() -> ProxyConfig {
        storedConfig() ?? .default
    }

    func loadOrCreateConfig() -> ProxyConfig {
        if let config = storedConfig() { return config }
        var config = ProxyConfig.default
        config.localAPIKey = LocalAPIKey.generate()
        saveConfig(config)
        return config
    }

    private func storedConfig() -> ProxyConfig? {
        guard let data = UserDefaults.standard.data(forKey: configDefaultsKey) else { return nil }
        do {
            return try decoder.decode(ProxyConfig.self, from: data)
        } catch {
            DiagnosticLogger.shared.warn("设置", "读取已保存的设置失败（\(String(describing: type(of: error)))）。")
            return nil
        }
    }

    func saveConfig(_ config: ProxyConfig) {
        if let data = try? encoder.encode(config) {
            UserDefaults.standard.set(data, forKey: configDefaultsKey)
        }
    }

    func loadRoundRobinCursor() -> Int {
        UserDefaults.standard.object(forKey: roundRobinDefaultsKey) as? Int ?? 0
    }

    func saveRoundRobinCursor(_ cursor: Int) {
        UserDefaults.standard.set(cursor, forKey: roundRobinDefaultsKey)
    }

    // MARK: - Multi-Account Pool Persistence

    func loadAccountPool(recoverCorruptData: Bool = false) -> AccountPoolState? {
        poolQueue.sync {
            do {
                let pool = try readAccountPool(recoverCorruptData: recoverCorruptData)
                poolReadFailed = false
                return pool
            } catch {
                poolReadFailed = true
                let reason: String
                if case AccountStorageError.keychain(let status) = error {
                    reason = "OSStatus \(status)"
                } else {
                    reason = String(describing: type(of: error))
                }
                DiagnosticLogger.shared.warn("Session", "读取账号数据失败（\(reason)）。")
                return nil
            }
        }
    }

    private func readAccountPool(recoverCorruptData: Bool) throws -> AccountPoolState {
        var corruptData: [Data] = []
        let decoder = self.decoder
        func decodePool(_ data: Data?) throws -> AccountPoolState? {
            guard let data else { return nil }
            do {
                return try decoder.decode(AccountPoolState.self, from: data)
            } catch {
                guard recoverCorruptData else { throw error }
                corruptData.append(data)
                return nil
            }
        }

        let fallbackData = try protectedPoolURL.flatMap { try readFallback(at: $0) }
        let fallbackPool = try decodePool(fallbackData)
        let pool = try fallbackPool ?? decodePool(readKeychain(account: poolAccountKey)) ?? AccountPoolState()
        guard fallbackPool != nil || !corruptData.isEmpty else {
            return pool
        }

        // Preserve any unreadable source before replacing it during an explicit import or login.
        for data in corruptData {
            guard let directory = protectedPoolURL?.deletingLastPathComponent() else {
                throw AccountStorageError.unavailable
            }
            let url = directory.appendingPathComponent("unreadable-\(UUID().uuidString).json")
            try writeProtectedFile(data, to: url)
        }
        if !persistPool(pool) {
            DiagnosticLogger.shared.warn("Session", "读取账号数据后回写失败，已保留原有存储。")
            if !corruptData.isEmpty { throw AccountStorageError.unavailable }
        }
        return pool
    }

    func saveAccountPool(_ pool: AccountPoolState) {
        poolQueue.async {
            if self.poolReadFailed || !self.persistPool(pool) {
                DiagnosticLogger.shared.warn("Session", "账号数据保存失败，请检查设备存储。")
            }
        }
    }

    private func persistPool(_ pool: AccountPoolState) -> Bool {
        guard let data = try? encoder.encode(pool) else { return false }
        let hasFallback = protectedPoolURL.map {
            FileManager.default.fileExists(atPath: $0.path)
        } ?? false

        // While a fallback exists it is authoritative, so update it before touching Keychain.
        if hasFallback && !writeProtectedFallback(data) { return false }
        let status = writeKeychain(data, account: poolAccountKey)
        if status == errSecSuccess {
            lastKeychainWriteFailure = nil
            removeFallback(at: protectedPoolURL)
            return true
        }

        guard hasFallback || writeProtectedFallback(data) else {
            DiagnosticLogger.shared.warn("Session", "Keychain 写入失败（OSStatus \(status)），受保护的回退文件也未能写入。")
            return false
        }
        if lastKeychainWriteFailure != status {
            lastKeychainWriteFailure = status
            DiagnosticLogger.shared.warn("Session", "Keychain 写入失败（OSStatus \(status)），账号数据已写入受保护的回退文件。")
        }
        deleteKeychain(account: poolAccountKey)
        return true
    }

    func clearAllAccountPools() {
        poolQueue.sync {
            deleteKeychain(account: poolAccountKey)
            removeFallback(at: protectedPoolURL?.deletingLastPathComponent())
            UserDefaults.standard.removeObject(forKey: roundRobinDefaultsKey)
            poolReadFailed = false
        }
    }

    // MARK: - Cloudflare Tunnel Token Persistence (Keychain + Protected Fallback)

    private var protectedTunnelTokenURL: URL? {
        storageDirectory?.appendingPathComponent("Tunnel", isDirectory: true)
            .appendingPathComponent("token.dat")
    }

    func loadCloudflareTunnelToken() -> String {
        poolQueue.sync {
            if let fallbackURL = protectedTunnelTokenURL,
               let data = try? readFallback(at: fallbackURL),
               let text = String(data: data, encoding: .utf8) {
                return text.trimmingCharacters(in: .whitespacesAndNewlines)
            }
            if let data = try? readKeychain(account: tunnelTokenAccountKey),
               let text = String(data: data, encoding: .utf8) {
                return text.trimmingCharacters(in: .whitespacesAndNewlines)
            }
            return ""
        }
    }

    @discardableResult
    func saveCloudflareTunnelToken(_ rawToken: String) -> Bool {
        let cleaned = rawToken.trimmingCharacters(in: .whitespacesAndNewlines)
        return poolQueue.sync {
            if cleaned.isEmpty {
                let kcStatus = deleteKeychain(account: tunnelTokenAccountKey)
                let kcCleared = kcStatus == errSecSuccess || kcStatus == errSecItemNotFound
                let fallbackCleared = removeFallback(at: protectedTunnelTokenURL)
                if !kcCleared || !fallbackCleared {
                    DiagnosticLogger.shared.warn("Tunnel", "清除 Cloudflare Tunnel Token 失败（OSStatus \(kcStatus)）。")
                    return false
                }
                return true
            }
            let data = Data(cleaned.utf8)
            let hasFallback = protectedTunnelTokenURL.map {
                FileManager.default.fileExists(atPath: $0.path)
            } ?? false
            if hasFallback, let url = protectedTunnelTokenURL {
                guard (try? writeProtectedFile(data, to: url)) != nil else { return false }
            }
            let status = writeKeychain(data, account: tunnelTokenAccountKey)
            if status == errSecSuccess {
                // Both Keychain (and any pre-existing fallback updated above) now hold the new token,
                // so startup will read the saved token even if removing the fallback file fails.
                if !removeFallback(at: protectedTunnelTokenURL) {
                    DiagnosticLogger.shared.warn("Tunnel", "已保存 Cloudflare Tunnel Token，但移除旧回退文件失败。")
                }
                return true
            }
            if let url = protectedTunnelTokenURL, (try? writeProtectedFile(data, to: url)) != nil {
                let delStatus = deleteKeychain(account: tunnelTokenAccountKey)
                if delStatus != errSecSuccess && delStatus != errSecItemNotFound {
                    DiagnosticLogger.shared.warn("Tunnel", "清理旧 Keychain Tunnel Token 失败（OSStatus \(delStatus)）。")
                }
                return true
            }
            DiagnosticLogger.shared.warn("Tunnel", "保存 Cloudflare Tunnel Token 失败（OSStatus \(status)）。")
            return false
        }
    }

    // MARK: - Shared API Keys Persistence (Keychain + Protected Fallback)

    private var sharedKeysAccountKey: String { "shared-api-keys-v1" }

    private var protectedSharedKeysURL: URL? {
        storageDirectory?.appendingPathComponent("Credentials", isDirectory: true)
            .appendingPathComponent("shared-keys.json")
    }

    func loadSharedKeys() -> [SharedAPIKey] {
        poolQueue.sync {
            if let fallbackURL = protectedSharedKeysURL,
               let data = try? readFallback(at: fallbackURL),
               let keys = try? decoder.decode([SharedAPIKey].self, from: data) {
                return keys.map { $0.normalized() }
            }
            if let data = try? readKeychain(account: sharedKeysAccountKey),
               let keys = try? decoder.decode([SharedAPIKey].self, from: data) {
                return keys.map { $0.normalized() }
            }
            return []
        }
    }

    func saveSharedKeys(_ keys: [SharedAPIKey]) {
        let normalized = keys.map { $0.normalized() }
        poolQueue.async {
            if normalized.isEmpty {
                _ = self.deleteKeychain(account: self.sharedKeysAccountKey)
                _ = self.removeFallback(at: self.protectedSharedKeysURL)
                return
            }
            guard let data = try? self.encoder.encode(normalized) else { return }
            let hasFallback = self.protectedSharedKeysURL.map {
                FileManager.default.fileExists(atPath: $0.path)
            } ?? false
            if hasFallback, let url = self.protectedSharedKeysURL {
                _ = try? self.writeProtectedFile(data, to: url)
            }
            let status = self.writeKeychain(data, account: self.sharedKeysAccountKey)
            if status == errSecSuccess {
                _ = self.removeFallback(at: self.protectedSharedKeysURL)
                return
            }
            if let url = self.protectedSharedKeysURL, (try? self.writeProtectedFile(data, to: url)) != nil {
                _ = self.deleteKeychain(account: self.sharedKeysAccountKey)
            } else {
                DiagnosticLogger.shared.warn("Key", "保存分享 Key 失败（OSStatus \(status)）。")
            }
        }
    }

    // MARK: - Keychain + Fallback

    private var storageDirectory: URL? {
        FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)
            .first?.appendingPathComponent("GGGateway", isDirectory: true)
    }

    private var protectedPoolURL: URL? {
        storageDirectory?.appendingPathComponent("Credentials", isDirectory: true)
            .appendingPathComponent("pool.json")
    }

    private func writeProtectedFallback(_ data: Data) -> Bool {
        guard let url = protectedPoolURL else { return false }
        do {
            try writeProtectedFile(data, to: url)
            return true
        } catch {
            return false
        }
    }

    private func writeProtectedFile(_ data: Data, to url: URL) throws {
        let directory = url.deletingLastPathComponent()
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        try excludeFromBackup(directory)
        try data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        try? excludeFromBackup(url)
    }

    private func readFallback(at url: URL) throws -> Data? {
        do {
            return try Data(contentsOf: url)
        } catch let error as CocoaError where error.code == .fileReadNoSuchFile || error.code == .fileNoSuchFile {
            return nil
        }
    }

    private func excludeFromBackup(_ url: URL) throws {
        var url = url
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try url.setResourceValues(values)
    }

    @discardableResult
    private func removeFallback(at url: URL?) -> Bool {
        guard let url else { return true }
        guard FileManager.default.fileExists(atPath: url.path) else { return true }
        do {
            try FileManager.default.removeItem(at: url)
            return true
        } catch let error as CocoaError where error.code == .fileNoSuchFile {
            return true
        } catch {
            return false
        }
    }

    private func readKeychain(account: String) throws -> Data? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: keychainService,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne
        ]
        var result: AnyObject?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess else { throw AccountStorageError.keychain(status) }
        guard let data = result as? Data else { throw AccountStorageError.invalidKeychainData }
        return data
    }

    private func writeKeychain(_ data: Data, account: String) -> OSStatus {
        let baseQuery: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: keychainService,
            kSecAttrAccount as String: account
        ]
        let attributes: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        ]
        let status = SecItemUpdate(baseQuery as CFDictionary, attributes as CFDictionary)
        if status == errSecItemNotFound {
            var addQuery = baseQuery
            addQuery[kSecValueData as String] = data
            addQuery[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            return SecItemAdd(addQuery as CFDictionary, nil)
        }
        return status
    }

    @discardableResult
    private func deleteKeychain(account: String) -> OSStatus {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: keychainService,
            kSecAttrAccount as String: account
        ]
        return SecItemDelete(query as CFDictionary)
    }
}
