import Foundation

struct CapturedResponse {
    enum Mode: Hashable { case merged, fragments, raw }

    let merged: String
    let fragments: [String]
    let hasTruncatedFragments: Bool
    let raw: String
    let rawRounds: [RawCaptureUpstreamRound]
    let modes: [Mode]

    init(merged: String, chunks: [String], raw: String, rounds: [RawCaptureUpstreamRound] = []) {
        self.merged = merged
        self.raw = raw
        let fragments = chunks.filter { !$0.isEmpty && $0 != CaptureText.truncationNotice }
        self.fragments = fragments
        hasTruncatedFragments = chunks.contains(CaptureText.truncationNotice)
        let rawRounds = rounds.filter { !$0.rawResponse.isEmpty }
        self.rawRounds = rawRounds

        let firstRaw = rawRounds.first?.rawResponse ?? raw
        var modes: [Mode] = []
        if !merged.isEmpty, merged != CaptureText.truncationNotice, merged != firstRaw || rawRounds.count > 1 {
            modes.append(.merged)
        }
        if fragments.count > 1 { modes.append(.fragments) }
        if !firstRaw.isEmpty { modes.append(.raw) }
        if modes.isEmpty {
            if !merged.isEmpty { modes.append(.merged) }
            else if !fragments.isEmpty || hasTruncatedFragments { modes.append(.fragments) }
        }
        self.modes = modes
    }

    func mode(preferred: Mode) -> Mode? {
        if modes.contains(preferred) { return preferred }
        return modes.contains(.raw) ? .raw : modes.first
    }

    func text(for mode: Mode, round: Int) -> String {
        switch mode {
        case .merged:
            return merged
        case .fragments:
            let text = fragments.enumerated().map { "# 分片 \($0.offset + 1)\n\($0.element)" }.joined(separator: "\n\n")
            return hasTruncatedFragments ? text + CaptureText.truncationNotice : text
        case .raw:
            return rawRounds.first(where: { $0.number == round })?.rawResponse ?? rawRounds.first?.rawResponse ?? raw
        }
    }
}

enum CaptureSyntax {
    enum Kind: Equatable { case key, string, scalar, marker }

    struct Run {
        let text: String
        let kind: Kind?
    }

    private static let expression = try? NSRegularExpression(
        pattern: #"(?m)(^--- [^\r\n]* ---|^(?:data|event|id|retry):)|("(?:[^"\\\r\n]|\\[^\r\n])*+(?:"|(?=$)))([ \t\r\n]*:)?|(?<![\w.])(?:-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?|true|false|null)(?![\w.])"#
    )

    static func runs(in text: String) -> [Run] {
        guard let expression else { return [Run(text: text, kind: nil)] }
        let source = text as NSString
        var runs: [Run] = []
        var offset = 0
        var matches = 0
        expression.enumerateMatches(in: text, range: NSRange(location: 0, length: source.length)) { match, _, stop in
            guard let match, !Task.isCancelled, matches < 4_096 else {
                stop.pointee = true
                return
            }
            let range: NSRange
            let kind: Kind
            if match.range(at: 1).location != NSNotFound {
                range = match.range(at: 1)
                kind = .marker
            } else if match.range(at: 2).location != NSNotFound {
                range = match.range(at: 2)
                kind = match.range(at: 3).location == NSNotFound ? .string : .key
            } else {
                range = match.range
                kind = .scalar
            }
            if range.location > offset {
                runs.append(Run(text: source.substring(with: NSRange(location: offset, length: range.location - offset)), kind: nil))
            }
            runs.append(Run(text: source.substring(with: range), kind: kind))
            offset = NSMaxRange(range)
            matches += 1
        }
        if offset < source.length { runs.append(Run(text: source.substring(from: offset), kind: nil)) }
        return runs
    }
}
