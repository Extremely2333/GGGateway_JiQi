import Foundation

enum DiagnosticRedaction {
    private static let sensitiveHeaders = "authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-goog-api-key|x-gg-tunnel-origin"
    private static let sensitiveCookies = "SID(?:CC|TS|RTS)?|HSID|SSID|LSID|APISID|SAPISID|__Secure-(?:[13]P)?(?:APISID|SID(?:CC|TS|RTS)?)"
    private static let patterns = [
        #"(?i)("(?:\#(sensitiveHeaders))"[ \t]*:[ \t]*")(?:[^"\\\r\n]|\\[^\r\n])*(?=")"#,
        #"(?im)(?<![\w-])((?:\#(sensitiveHeaders))[ \t]*:[ \t]*)[^\r\n]+"#,
        #"(?i)(?<![\w-])((?:\#(sensitiveCookies))[ \t]*=[ \t]*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^;\s"',\]\}]+)"#,
        #"(?i)("name"\s*:\s*"(?:\#(sensitiveCookies))"[^\{\}]{0,256}?"value"\s*:\s*")(?:[^"\\\r\n]|\\[^\r\n])*(?=")"#,
        #"(?i)("name"\s*:\s*"(?:\#(sensitiveCookies))"[^\{\}]{0,256}?"value"\s*:\s*")(?![^"\r\n]*")[^"\r\n]+"#,
        #"(?i)(?<![\w-])((?:Bearer|SAPISID(?:[13]P)?HASH)[ \t]+)(?:<[^<>\s]+>|[A-Za-z0-9._~+/=-]+)"#,
        #"(?i)([?&](?:amp;)?key=)[^&#\s"'<>\\\]\}]+"#,
        #"(?i)((?:--token|service\s+install)[ \t]+)(?:eyJ[A-Za-z0-9+/_-]{16,}={0,2})"#,
        #"()(?<![A-Za-z0-9+/_-])eyJ(?:h|0|z)Ijoi[A-Za-z0-9+/_-]{24,}={0,2}(?![A-Za-z0-9+/_-])"#
    ].map { try! NSRegularExpression(pattern: $0) }
    private static let reverseJSONCookiePattern = try! NSRegularExpression(
        pattern: #"(?i)("value"\s*:\s*")(?:[^"\\\r\n]|\\[^\r\n])*("[^\{\}]{0,256}?"name"\s*:\s*"(?:\#(sensitiveCookies))")"#
    )
    private static let cookieLikePattern = try! NSRegularExpression(
        pattern: #"(?i)(?:(?<![\w-])(?:\#(sensitiveCookies))\s*=|"name"\s*:\s*"(?:\#(sensitiveCookies))"|(?:^|\s)cookie\s*:\s*[^;\r\n]+=|"domain"\s*:\s*"[^"]*google\.com"|"expirationDate"\s*:|"httpOnly"\s*:\s*(?:true|false)|"sameSite"\s*:\s*"|(?:^|\s)\.?google\.com\s+(?:TRUE|FALSE)\s+/)"#
    )

    static func sanitize(_ input: String) -> String {
        let redacted = patterns.reduce(input) { text, pattern in
            pattern.stringByReplacingMatches(in: text, range: NSRange(text.startIndex..., in: text), withTemplate: "$1<redacted>")
        }
        return reverseJSONCookiePattern.stringByReplacingMatches(
            in: redacted, range: NSRange(redacted.startIndex..., in: redacted), withTemplate: "$1<redacted>$2"
        )
    }

    static func looksLikeCookie(_ input: String) -> Bool {
        let range = NSRange(input.startIndex..., in: input)
        return cookieLikePattern.firstMatch(in: input, range: range) != nil
    }

    static func sanitizeAccountLabel(_ input: String) -> String {
        let collapsed = input
            .components(separatedBy: .whitespacesAndNewlines)
            .filter { !$0.isEmpty }
            .joined(separator: " ")
        return String(collapsed.prefix(80))
    }
}
