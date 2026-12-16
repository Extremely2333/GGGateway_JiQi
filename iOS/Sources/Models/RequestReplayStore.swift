import Combine
import Foundation

struct ArmedReplayInfo: Equatable, Sendable {
    let captureID: String
    let protocolKind: APIProtocolKind
    let delivery: RequestRecord.Delivery
    let model: String
}

/// Holds one saved response that should answer the next matching inference call.
///
/// Replays are deliberately consumed only by a call with the same protocol and delivery mode,
/// so an OpenAI SSE response is never handed to a Gemini JSON client.
final class RequestReplayStore: ObservableObject, @unchecked Sendable {
    private struct ArmedReplay: Sendable {
        let info: ArmedReplayInfo
        let response: String
    }

    @MainActor @Published private(set) var armed: ArmedReplayInfo?

    private let lock = NSLock()
    private var current: ArmedReplay?

    @discardableResult
    func arm(captureID: String, store: RawTrafficStore = .shared) async -> String? {
        guard let capture = await store.loadEntry(id: captureID) else {
            return "找不到保存的请求与响应。"
        }
        return arm(entry: capture)
    }

    @discardableResult
    func arm(entry capture: RawCaptureEntry) -> String? {
        if capture.category != .chat || capture.method != "POST" {
            return "只有对话请求可以补发。"
        }
        if capture.httpStatus != 200 || !(capture.errorMessage?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true) {
            return "只能补发完整成功的请求。"
        }
        let protocolKind: APIProtocolKind
        switch capture.protocolKind {
        case APIProtocolKind.openAI.rawValue:
            protocolKind = .openAI
        case APIProtocolKind.gemini.rawValue:
            protocolKind = .gemini
        default:
            return "这条记录不是受支持的对话协议。"
        }
        let response = capture.clientRawResponse
        if response.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return "这条记录没有可补发的响应内容。"
        }
        if response.hasSuffix(CaptureText.truncationNotice) {
            return "这条响应在保存时已被截断，无法完整补发。"
        }

        guard let delivery = Self.inferDelivery(protocolKind: protocolKind, stream: capture.stream, response: response) else {
            return "无法识别这条响应的传输格式。"
        }

        switch delivery {
        case .sync:
            if !response.trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix("{") {
                return "响应内容不是完整的 JSON。"
            }
        case .jsonStream:
            let trimmed = response.trimmingCharacters(in: .whitespacesAndNewlines)
            if !(trimmed.hasPrefix("[") && trimmed.hasSuffix("]")) {
                return "响应内容不是完整的 JSON 流。"
            }
        case .sse:
            if protocolKind == .openAI {
                let trimmedEnd = response.trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmedEnd.hasSuffix("data: [DONE]") {
                    return "这条流式响应没有正常结束。"
                }
            }
        }

        let info = ArmedReplayInfo(
            captureID: capture.id,
            protocolKind: protocolKind,
            delivery: delivery,
            model: capture.model
        )
        lock.withLock {
            current = ArmedReplay(info: info, response: response)
        }
        publish(info)
        return nil
    }

    func cancel() {
        lock.withLock {
            current = nil
        }
        publish(nil)
    }

    func cancel(captureID: String) {
        let changed: Bool = lock.withLock {
            guard current?.info.captureID == captureID else { return false }
            current = nil
            return true
        }
        if changed {
            publish(nil)
        }
    }

    func consume(protocolKind: APIProtocolKind, delivery: RequestRecord.Delivery) -> String? {
        let result: String? = lock.withLock {
            guard let replay = current,
                  replay.info.protocolKind == protocolKind,
                  replay.info.delivery == delivery else {
                return nil
            }
            current = nil
            return replay.response
        }
        if result != nil {
            publish(nil)
        }
        return result
    }

    private func publish(_ info: ArmedReplayInfo?) {
        Task { @MainActor [weak self] in
            self?.armed = info
        }
    }

    private static func inferDelivery(
        protocolKind: APIProtocolKind,
        stream: Bool,
        response: String
    ) -> RequestRecord.Delivery? {
        if !stream { return .sync }
        if protocolKind == .openAI { return .sse }
        if protocolKind == .gemini {
            let trimmedStart = response.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmedStart.hasPrefix("[") ? .jsonStream : .sse
        }
        return nil
    }
}
