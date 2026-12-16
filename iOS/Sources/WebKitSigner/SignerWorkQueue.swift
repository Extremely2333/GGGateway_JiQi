import Foundation

@MainActor
final class SignerWorkQueue {
    private var tail: Task<Void, Never>?
    private var pending = 0
    var onIdle: (() -> Void)?

    var hasWork: Bool { pending > 0 }

    func submit<Value: Sendable>(_ operation: @escaping @MainActor () async throws -> Value) -> Task<Value, Error> {
        let previous = tail
        pending += 1
        let job = Task {
            defer {
                pending -= 1
                if pending == 0 {
                    tail = nil
                    onIdle?()
                }
            }
            await previous?.value
            try Task.checkCancellation()
            return try await operation()
        }
        tail = Task { _ = await job.result }
        return job
    }

    func run<Value: Sendable>(_ operation: @escaping @MainActor () async throws -> Value) async throws -> Value {
        try Task.checkCancellation()
        let job = submit(operation)
        let waiter = PendingCallback<Value>()
        Task { waiter.resolve(await job.result) }
        return try await waiter.value(onCancel: { job.cancel() })
    }
}

@MainActor
final class SignerRefresh {
    private(set) var value: UUID?
    private var pending: Task<Void, Error>?
    private var pendingID: UUID?
    private var waiters: [UUID: PendingCallback<Void>] = [:]

    init(value: UUID?) {
        self.value = value
    }

    func run(
        after signedRevision: UUID?,
        on queue: SignerWorkQueue,
        _ operation: @escaping @MainActor () async throws -> Void
    ) async throws {
        try Task.checkCancellation()
        guard needsRefresh(after: signedRevision) else { return }

        if pending == nil {
            let generation = UUID()
            let job = queue.submit { [self] in
                if needsRefresh(after: signedRevision) { try await operation() }
            }
            pending = job
            pendingID = generation
            Task { [weak self] in
                let result = await job.result
                guard let self, self.pendingID == generation else { return }
                self.finish(with: result)
            }
        }

        let id = UUID()
        let waiter = PendingCallback<Void>()
        waiters[id] = waiter
        defer {
            if waiters.removeValue(forKey: id) != nil && waiters.isEmpty { cancel() }
        }
        try await waiter.value()
    }

    private func finish(with result: Result<Void, Error>) {
        pending = nil
        pendingID = nil
        let waiting = waiters.values
        waiters.removeAll()
        for waiter in waiting { waiter.resolve(result) }
    }

    private func needsRefresh(after signedRevision: UUID?) -> Bool {
        value == nil || value == signedRevision
    }

    func didRefresh() -> UUID {
        let revision = UUID()
        value = revision
        return revision
    }

    func cancel() {
        pending?.cancel()
        finish(with: .failure(CancellationError()))
    }
}
