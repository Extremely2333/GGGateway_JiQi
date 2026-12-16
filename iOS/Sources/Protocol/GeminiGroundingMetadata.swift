struct GeminiGroundingMetadata: Sendable {
    private enum SourceIndex: Equatable, Sendable {
        case source(Int)
        case wire(Int)
    }

    private struct Reference: Equatable, Sendable {
        var index: SourceIndex
        let confidence: Double?
    }

    private struct Support: Equatable, Sendable {
        let segment: JSONValue?
        var references: [Reference]
    }

    private var entryPoint: JSONValue?
    private var sources: [JSONValue] = []
    // Keep the wire slots even when a source cannot be displayed or has already been emitted.
    private var wireSourceIndices: [Int?] = []
    private var supports: [Support] = []
    private var emittedSupports: [JSONValue] = []
    private var queries: [JSONValue] = []

    var sourceReferences: [String] {
        sources.compactMap { $0["web"]?["uri"]?.stringValue }
    }

    var estimatedByteCount: Int {
        var total = wireSourceIndices.count * 16
        if let entryPoint { total += MakerSuiteChunkMerger.estimatedJSONBytes(entryPoint, limit: 1_048_576) }
        for source in sources { total += MakerSuiteChunkMerger.estimatedJSONBytes(source, limit: 1_048_576) }
        for query in queries { total += MakerSuiteChunkMerger.estimatedJSONBytes(query, limit: 1_048_576) }
        for support in supports {
            if let segment = support.segment {
                total += MakerSuiteChunkMerger.estimatedJSONBytes(segment, limit: 1_048_576)
            }
            total += support.references.count * 16 + 16
        }
        return max(16, total)
    }

    init() {}

    init?(wire: JSONValue) {
        guard case .array = wire else { return nil }

        if let entry = wire[0] {
            var fields: [String: JSONValue] = [:]
            for (index, key) in ["renderedContent", "sdkBlob"].enumerated() {
                if let value = entry[index]?.stringValue { fields[key] = .string(value) }
            }
            if !fields.isEmpty { entryPoint = .object(fields) }
        }

        for source in wire[1]?.arrayValue ?? [] {
            guard let web = source[0], let uri = web[0]?.stringValue, !uri.isEmpty else {
                wireSourceIndices.append(nil)
                continue
            }
            var value: [String: JSONValue] = ["uri": .string(uri)]
            if let title = web[1]?.stringValue { value["title"] = .string(title) }
            wireSourceIndices.append(sources.count)
            sources.append(.object(["web": .object(value)]))
        }

        for support in wire[2]?.arrayValue ?? [] {
            let indices = support[1]?.arrayValue ?? []
            let scores = support[2]?.arrayValue ?? []
            // A self-contained frame can use its own source table. Detached supports use the stream's wire slots.
            let localIndices = !sources.isEmpty && !indices.contains { ($0.intValue ?? -1) >= wireSourceIndices.count }
            var references: [Reference] = []
            for (slot, index) in indices.enumerated() {
                guard let index = index.intValue, index >= 0 else { continue }
                let confidence = scores.indices.contains(slot) ? scores[slot].doubleValue : nil
                if localIndices {
                    guard let source = wireSourceIndices[index] else { continue }
                    references.append(Reference(index: .source(source), confidence: confidence))
                } else {
                    references.append(Reference(index: .wire(index), confidence: confidence))
                }
            }
            guard !references.isEmpty else { continue }

            var segment: JSONValue?
            if let rawSegment = support[0], case .array = rawSegment {
                var fields: [String: JSONValue] = [:]
                for (index, key) in ["partIndex", "startIndex", "endIndex"].enumerated() {
                    if let coordinate = rawSegment[index]?.int64Value { fields[key] = .int(coordinate) }
                }
                if let text = rawSegment[3]?.stringValue { fields["text"] = .string(text) }
                segment = .object(fields)
            }
            supports.append(Support(segment: segment, references: references))
        }

        queries = (wire[4]?.arrayValue ?? []).compactMap { $0.stringValue.map(JSONValue.string) }
        if isEmpty && wireSourceIndices.isEmpty { return nil }
    }

    private var isEmpty: Bool {
        entryPoint == nil && sources.isEmpty && supports.isEmpty && queries.isEmpty
    }

    mutating func merge(_ next: GeminiGroundingMetadata) {
        if let entryPoint = next.entryPoint { self.entryPoint = entryPoint }
        for query in next.queries where !queries.contains(query) { queries.append(query) }

        var sourceIndices: [Int] = []
        for source in next.sources {
            if let index = sources.firstIndex(of: source) {
                sourceIndices.append(index)
            } else {
                sourceIndices.append(sources.count)
                sources.append(source)
            }
        }
        wireSourceIndices.append(contentsOf: next.wireSourceIndices.map { $0.map { sourceIndices[$0] } })

        for var support in next.supports {
            for index in support.references.indices {
                if case .source(let slot) = support.references[index].index {
                    support.references[index].index = .source(sourceIndices[slot])
                }
            }
            if !supports.contains(support) { supports.append(support) }
        }
    }

    mutating func streamDelta(merging next: GeminiGroundingMetadata) -> JSONValue? {
        let firstNewSource = sources.count
        let firstNewQuery = queries.count
        merge(next)
        var ready: [JSONValue] = []
        var pending: [Support] = []
        for var support in supports {
            if let value = renderSupport(support), !emittedSupports.contains(value) {
                emittedSupports.append(value)
                ready.append(value)
            }
            support.references.removeAll { reference in
                switch reference.index {
                case .source: return true
                case .wire(let slot): return slot < wireSourceIndices.count
                }
            }
            if !support.references.isEmpty { pending.append(support) }
        }
        supports = pending
        return Self.payload(
            entryPoint: next.entryPoint, sources: Array(sources.dropFirst(firstNewSource)), supports: ready,
            queries: Array(queries.dropFirst(firstNewQuery))
        )
    }

    func toJSONValue(keepingWireIndices: Bool = false) -> JSONValue? {
        var resolved: [JSONValue] = []
        for support in supports {
            if let value = renderSupport(support, keepingWireIndices: keepingWireIndices), !resolved.contains(value) {
                resolved.append(value)
            }
        }
        return Self.payload(entryPoint: entryPoint, sources: sources, supports: resolved, queries: queries)
    }

    private func sourceIndex(for index: SourceIndex, keepingWireIndices: Bool = false) -> Int? {
        switch index {
        case .source(let slot): return slot
        case .wire(let slot):
            if keepingWireIndices { return slot }
            return wireSourceIndices.indices.contains(slot) ? wireSourceIndices[slot] : nil
        }
    }

    private func renderSupport(_ support: Support, keepingWireIndices: Bool = false) -> JSONValue? {
        var indices: [JSONValue] = []
        var scores: [JSONValue] = []
        for reference in support.references {
            guard let index = sourceIndex(for: reference.index, keepingWireIndices: keepingWireIndices) else { continue }
            indices.append(.int(Int64(index)))
            if let confidence = reference.confidence { scores.append(.double(confidence)) }
        }
        guard !indices.isEmpty else { return nil }
        var fields = ["groundingChunkIndices": JSONValue.array(indices)]
        fields["segment"] = support.segment
        if scores.count == indices.count { fields["confidenceScores"] = .array(scores) }
        return .object(fields)
    }

    private static func payload(
        entryPoint: JSONValue?, sources: [JSONValue], supports: [JSONValue], queries: [JSONValue]
    ) -> JSONValue? {
        var value: [String: JSONValue] = [:]
        if let entryPoint { value["searchEntryPoint"] = entryPoint }
        if !sources.isEmpty { value["groundingChunks"] = .array(sources) }
        if !supports.isEmpty { value["groundingSupports"] = .array(supports) }
        if !queries.isEmpty { value["webSearchQueries"] = .array(queries) }
        return value.isEmpty ? nil : .object(value)
    }
}
