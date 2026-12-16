import SwiftUI

struct CaptureCodeText: View {
    let text: String
    var style: Font.TextStyle = .caption

    @Environment(\.colorScheme) private var colorScheme
    @State private var styled: StyledText?

    private struct StyledText: Sendable {
        let source: String
        let text: AttributedString
    }

    private var displayText: AttributedString {
        if let styled, styled.source == text { return styled.text }
        return AttributedString(text)
    }

    var body: some View {
        Text(displayText)
            .font(.system(style, design: .monospaced))
            .foregroundStyle(AppTheme.textPrimary)
            .textSelection(.enabled)
            .frame(maxWidth: .infinity, alignment: .leading)
            .task(id: "\(text)|\(colorScheme)") {
                let source = text
                let job = Task.detached(priority: .userInitiated) { Self.highlight(source) }
                let result = await withTaskCancellationHandler { await job.value } onCancel: { job.cancel() }
                guard !Task.isCancelled else { return }
                styled = StyledText(source: source, text: result)
            }
    }

    private nonisolated static func highlight(_ text: String) -> AttributedString {
        var output = AttributedString()
        for run in CaptureSyntax.runs(in: text) {
            if Task.isCancelled { break }
            var part = AttributedString(run.text)
            switch run.kind {
            case .key: part.foregroundColor = AppTheme.captureSyntaxKey
            case .string: part.foregroundColor = AppTheme.captureSyntaxString
            case .scalar: part.foregroundColor = AppTheme.captureSyntaxScalar
            case .marker: part.foregroundColor = AppTheme.textMuted
            case nil: part.foregroundColor = AppTheme.textPrimary
            }
            output.append(part)
        }
        return output
    }
}
