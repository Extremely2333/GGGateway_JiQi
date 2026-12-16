import Foundation

struct RawCaptureUpstreamRound: Codable, Equatable, Sendable {
    let number: Int
    let wireBody: String
    let rawResponse: String
}

final class UpstreamCaptureCollector: @unchecked Sendable {
    private let lock = NSLock()
    private let maxRawBytes: Int
    private let maxFieldBytes: Int
    private let historyBudget: Int
    private let maxStoredRounds: Int
    private var firstRounds: [RawCaptureUpstreamRound] = []
    private var firstRoundsResponseBytes = 0
    private var firstRoundsRequestBytes = 0
    private var latestCompletedRound: RawCaptureUpstreamRound?
    private var roundNumber = 1
    private var wireBody = ""
    private var upstreamData = Data()
    private var responseWasTruncated = false

    init(maxRawBytes: Int = CaptureText.fieldByteLimit, maxStoredRounds: Int = 16, maxTotalResponseBytes: Int = 4 * 1024 * 1024) {
        let total = max(0, maxTotalResponseBytes)
        // Reserve response space for the active round, the latest completed round, and the saved prefix.
        let fieldBudget = min(CaptureText.fieldByteLimit, total / 3)
        let noticeBytes = CaptureText.truncationNotice.utf8.count
        self.maxRawBytes = min(max(0, maxRawBytes), fieldBudget)
        self.maxFieldBytes = fieldBudget >= noticeBytes ? min(fieldBudget, self.maxRawBytes + noticeBytes) : self.maxRawBytes
        self.historyBudget = total - 2 * self.maxFieldBytes
        self.maxStoredRounds = max(2, maxStoredRounds)
    }

    func setWireBody(_ text: String) {
        lock.lock()
        defer { lock.unlock() }
        wireBody = text
    }

    func beginAttempt() {
        lock.lock()
        defer { lock.unlock() }
        resetAttempt()
    }

    func appendUpstreamData(_ data: Data) {
        lock.lock()
        defer { lock.unlock() }
        let remaining = maxRawBytes - upstreamData.count
        upstreamData.append(data.prefix(remaining))
        if data.count > remaining { responseWasTruncated = true }
    }

    func finishRound() {
        lock.lock()
        defer { lock.unlock() }
        let round = currentRound()
        let responseBytes = round.rawResponse.utf8.count
        if latestCompletedRound == nil, firstRounds.count < maxStoredRounds - 1,
           responseBytes <= historyBudget - firstRoundsResponseBytes {
            let requestBytes = round.wireBody.utf8.count
            firstRoundsResponseBytes += responseBytes
            // Keep the initial request intact. Repeated continuation payloads share the remaining history budget.
            if firstRounds.isEmpty || requestBytes <= historyBudget - firstRoundsResponseBytes - firstRoundsRequestBytes {
                firstRounds.append(round)
                firstRoundsRequestBytes += requestBytes
            } else {
                firstRounds.append(RawCaptureUpstreamRound(number: round.number, wireBody: "", rawResponse: round.rawResponse))
            }
        } else {
            latestCompletedRound = round
        }
        roundNumber += 1
        resetAttempt()
    }

    func snapshot() -> (wireBody: String, upstreamRawResponse: String, upstreamRounds: [RawCaptureUpstreamRound]?) {
        lock.lock()
        defer { lock.unlock() }
        let current = currentRound()
        guard roundNumber > 1 else { return (current.wireBody, current.rawResponse, nil) }
        let hasCurrent = !current.wireBody.isEmpty || !current.rawResponse.isEmpty
        var rounds = firstRounds
        if hasCurrent {
            rounds.append(current)
        } else if let latestCompletedRound {
            rounds.append(latestCompletedRound)
        }
        let latest = rounds.last ?? current
        return (latest.wireBody, latest.rawResponse, rounds)
    }

    private func currentRound() -> RawCaptureUpstreamRound {
        let response = renderField(CaptureText.decodePrefix(upstreamData), truncated: responseWasTruncated)
        return RawCaptureUpstreamRound(number: roundNumber, wireBody: wireBody, rawResponse: response)
    }

    private func renderField(_ text: String, truncated: Bool = false) -> String {
        guard truncated || text.utf8.count > maxRawBytes else { return text }
        return CaptureText.limited(text, to: maxFieldBytes, truncated: true)
    }

    private func resetAttempt() {
        wireBody = ""
        upstreamData.removeAll(keepingCapacity: true)
        responseWasTruncated = false
    }

}

enum CaptureText {
    static let fieldByteLimit = 512 * 1024
    static let truncationNotice = "\n\n[内容过长，已截断]"

    static func limited(_ text: String, to limit: Int, truncated: Bool = false) -> String {
        guard truncated || text.utf8.count > limit else { return text }
        let notice = limit >= truncationNotice.utf8.count ? truncationNotice : ""
        let original = text.hasSuffix(truncationNotice) ? text.dropLast(truncationNotice.count) : text[...]
        return decodePrefix(original.utf8.prefix(limit - notice.utf8.count)) + notice
    }

    static func decodePrefix<Bytes: BidirectionalCollection>(_ bytes: Bytes) -> String where Bytes.Element == UInt8 {
        guard !bytes.isEmpty else { return "" }
        var start = bytes.index(before: bytes.endIndex)
        var length = 1
        while start != bytes.startIndex, length < 4, bytes[start] & 0xC0 == 0x80 {
            bytes.formIndex(before: &start)
            length += 1
        }

        let width: Int
        switch bytes[start] {
        case 0xC2...0xDF: width = 2
        case 0xE0...0xEF: width = 3
        case 0xF0...0xF4: width = 4
        default: width = 1
        }
        let end = length < width ? start : bytes.endIndex
        return String(decoding: bytes[..<end], as: UTF8.self)
    }
}
