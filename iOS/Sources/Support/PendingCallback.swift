import Foundation

/// A callback may arrive after cancellation or timeout. Only the first result resumes the waiter.
final class PendingCallback<Value: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var result: Result<Value, Error>?
    private var waiter: CheckedContinuation<Value, Error>?

    @discardableResult
    func resolve(_ result: Result<Value, Error>) -> Bool {
        lock.lock()
        guard self.result == nil else {
            lock.unlock()
            return false
        }
        self.result = result
        let waiter = self.waiter
        self.waiter = nil
        lock.unlock()
        waiter?.resume(with: result)
        return true
    }

    func value(
        deadline: ContinuousClock.Instant? = nil,
        timeoutError: Error? = nil,
        onCancel: @escaping @Sendable () -> Void = {}
    ) async throws -> Value {
        let timer: Task<Void, Never>? = if let deadline, let timeoutError {
            Task.detached {
                do { try await ContinuousClock().sleep(until: deadline) } catch { return }
                if self.resolve(.failure(timeoutError)) { onCancel() }
            }
        } else {
            nil
        }
        defer { timer?.cancel() }
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                lock.lock()
                if let result {
                    lock.unlock()
                    continuation.resume(with: result)
                } else {
                    waiter = continuation
                    lock.unlock()
                }
            }
        } onCancel: {
            if self.resolve(.failure(CancellationError())) { onCancel() }
        }
    }
}
