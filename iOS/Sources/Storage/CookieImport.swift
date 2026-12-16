import Foundation

enum CookieImport {
    enum ImportError: LocalizedError {
        case emptyInput
        case noCookiesParsed
        case missingSAPISID

        var errorDescription: String? {
            switch self {
            case .emptyInput:
                return "请输入 Cookie 字符串或 JSON。"
            case .noCookiesParsed:
                return "未能从输入内容中解析出有效的 Cookie。"
            case .missingSAPISID:
                return "未检测到有效的 Google 登录 Cookie，请重新导出。"
            }
        }
    }

    static func parse(_ input: String) throws -> [AuthCookieRecord] {
        let text = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { throw ImportError.emptyInput }

        let cookies: [AuthCookieRecord]
        if let json = try? JSONSerialization.jsonObject(with: Data(text.utf8)) {
            if let rows = json as? [Any] {
                cookies = parseRows(rows)
            } else if let object = json as? [String: Any] {
                if let rows = object["cookies"] as? [Any] {
                    cookies = parseRows(rows)
                } else if let header = object["cookie"] as? String ?? object["cookies"] as? String {
                    cookies = parseHeader(header)
                } else {
                    cookies = object.compactMap { key, value in
                        let name = key.trimmingCharacters(in: .whitespacesAndNewlines)
                        guard !name.isEmpty, let value = value as? String else { return nil }
                        return AuthCookieRecord(name: name, value: value)
                    }
                }
            } else {
                cookies = []
            }
        } else {
            cookies = parseHeader(text)
        }

        let now = Date()
        let usableCookies = cookies.filter { $0.isUsable(at: now) }
        guard !usableCookies.isEmpty else { throw ImportError.noCookiesParsed }
        var session = StoredSession()
        session.cookies = usableCookies
        guard session.hasSAPISID else { throw ImportError.missingSAPISID }
        return usableCookies
    }

    private static func parseRows(_ rows: [Any]) -> [AuthCookieRecord] {
        rows.compactMap { row in
            guard let item = row as? [String: Any],
                  let name = (item["name"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !name.isEmpty, let value = item["value"] as? String else { return nil }

            let domain = (item["domain"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
            let path = (item["path"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
            let expiry = (item["expirationDate"] as? Double) ?? (item["expires"] as? Double)
            return AuthCookieRecord(
                name: name,
                value: value,
                domain: domain.flatMap { $0.isEmpty ? nil : $0 } ?? ".google.com",
                path: path.flatMap { $0.isEmpty ? nil : $0 } ?? "/",
                expiresAt: expiry.flatMap { $0 == -1 ? nil : $0 },
                isSecure: item["secure"] as? Bool ?? true,
                isHTTPOnly: item["httpOnly"] as? Bool ?? false
            )
        }
    }

    private static func parseHeader(_ raw: String) -> [AuthCookieRecord] {
        var text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if text.lowercased().hasPrefix("cookie:") {
            text = String(text.dropFirst("cookie:".count)).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        var out: [AuthCookieRecord] = []
        for segment in text.split(separator: ";") {
            let trimmed = segment.trimmingCharacters(in: .whitespacesAndNewlines)
            guard let eq = trimmed.firstIndex(of: "=") else { continue }
            let name = String(trimmed[..<eq]).trimmingCharacters(in: .whitespacesAndNewlines)
            let value = String(trimmed[trimmed.index(after: eq)...]).trimmingCharacters(in: .whitespacesAndNewlines)
            guard !name.isEmpty else { continue }
            out.append(AuthCookieRecord(name: name, value: value, domain: ".google.com", path: "/"))
        }
        return out
    }
}
