import CryptoKit
import Foundation

enum MakerSuiteWireEncoder {
    enum RequestSlot {
        static let model = 0
        static let contents = 1
        static let safety = 2
        static let config = 3
        static let proof = 4
        static let system = 5
        static let tools = 6
        static let requestFlag = 10
        static let checkpoint = 16
    }

    enum ConfigSlot {
        static let stop = 1
        static let maxTokens = 3
        static let temperature = 4
        static let topP = 5
        static let topK = 6
        static let responseMimeType = 7
        static let responseSchema = 8
        static let presencePenalty = 9
        static let frequencyPenalty = 10
        static let imageOutput = 14
        static let thinking = 16
        static let mediaResolution = 17
        static let continueOutput = 45
    }

    enum PartSlot {
        static let legacyThought = 0
        static let text = 1
        static let inlineData = 2
        static let legacyFunctionCall = 3
        static let legacyFunctionResponse = 4
        static let fileData = 5
        static let executableCode = 8
        static let codeResult = 9
        static let functionCall = 10
        static let functionResponse = 11
        static let thought = 12
        static let thoughtSignature = 14
    }

    enum SchemaSlot {
        static let type = 0
        static let format = 1
        static let description = 2
        static let nullable = 3
        static let enumValues = 4
        static let items = 5
        static let properties = 6
        static let required = 7
        static let minProperties = 8
        static let maxProperties = 9
        static let minimum = 10
        static let maximum = 11
        static let minLength = 12
        static let maxLength = 13
        static let pattern = 14
        static let example = 15
        static let anyOf = 17
        static let maxItems = 20
        static let minItems = 21
        static let propertyOrdering = 22
    }

    enum EncodeError: LocalizedError {
        case invalidRequest(String)

        var errorDescription: String? {
            switch self {
            case .invalidRequest(let message): return message
            }
        }
    }

    private static let thinkingLevelCodes: [String: Int64] = [
        "LOW": 1, "MEDIUM": 2, "HIGH": 3, "MINIMAL": 4, "XHIGH": 6
    ]
    private static let harmCategories = ["HARASSMENT", "HATE_SPEECH", "SEXUALLY_EXPLICIT", "DANGEROUS_CONTENT"]
    private static let harmThresholds = ["BLOCK_LOW_AND_ABOVE", "BLOCK_MEDIUM_AND_ABOVE", "BLOCK_ONLY_HIGH", "BLOCK_NONE", "OFF"]
    private static let schemaTypes = ["", "STRING", "NUMBER", "INTEGER", "BOOLEAN", "ARRAY", "OBJECT", "NULL"]

    /// Encodes a Gemini-shaped request into the positional MakerSuite GenerateContent array,
    /// leaving slot 4 (`RequestSlot.proof`) as `.null` for the signer to fill.
    static func encodeRequest(_ geminiBody: JSONValue, upstreamModel: String) throws -> [JSONValue] {
        guard case .object(let root) = geminiBody else {
            throw EncodeError.invalidRequest("Gemini request body must be a JSON object")
        }
        let trimmed = upstreamModel.trimmingCharacters(in: .whitespacesAndNewlines)
        let qualified = (!trimmed.isEmpty && !trimmed.hasPrefix("models/")) ? "models/\(trimmed)" : trimmed
        let contents = try (root["contents"]?.arrayValue ?? []).compactMap(encodeTurn)
        let safety = (root["safetySettings"]?.arrayValue ?? []).compactMap(encodeSafety)
        let config = try root["generationConfig"].flatMap(encodeConfig)
        let system = try root["systemInstruction"].flatMap(encodeTurn)
        let tools = try encodeTools(root["tools"]?.arrayValue ?? [], toolConfig: root["toolConfig"])

        return positionalArray([
            (RequestSlot.model, .string(qualified)),
            (RequestSlot.contents, .array(contents)),
            (RequestSlot.safety, safety.isEmpty ? nil : .array(safety)),
            (RequestSlot.config, config),
            (RequestSlot.system, system),
            (RequestSlot.tools, tools.isEmpty ? nil : .array(tools)),
            (RequestSlot.requestFlag, .int(1))
        ])
    }

    /// Computes the SHA-256 content digest bound into WAA request signatures.
    static func contentDigest(for wire: [JSONValue]) -> String {
        guard wire.count > RequestSlot.contents, let turns = wire[RequestSlot.contents].arrayValue else {
            return sha256Hex("")
        }
        var fragments: [String] = []
        for turn in turns {
            guard let parts = turn[0]?.arrayValue else { continue }
            for part in parts {
                fragments.append(digestFragment(for: part))
            }
        }
        return sha256Hex(fragments.joined(separator: " "))
    }

    private static func digestFragment(for part: JSONValue) -> String {
        if let text = part[PartSlot.text]?.stringValue {
            return text
        }
        if case .array(let inline)? = part[PartSlot.inlineData] {
            return inline.count > 1 ? (inline[1].stringValue ?? "") : ""
        }
        if case .array(let file)? = part[PartSlot.fileData] {
            return file.first?.stringValue ?? ""
        }
        return ""
    }

    static func sha256Hex(_ text: String) -> String {
        SHA256.hash(data: Data(text.utf8)).map { String(format: "%02x", $0) }.joined()
    }

    // MARK: - Positional Builder

    private static func positional(_ entries: [(Int, JSONValue?)]) -> JSONValue {
        .array(positionalArray(entries))
    }

    private static func positionalArray(_ entries: [(Int, JSONValue?)]) -> [JSONValue] {
        let last = entries.compactMap { index, value -> Int? in
            guard let value, !value.isNull else { return nil }
            return index
        }.max() ?? -1
        guard last >= 0 else { return [] }
        var slots = Array(repeating: JSONValue.null, count: last + 1)
        for (index, value) in entries {
            if let value, !value.isNull, index <= last {
                slots[index] = value
            }
        }
        return slots
    }

    // MARK: - Turns & Parts

    private static func encodeTurn(_ raw: JSONValue) throws -> JSONValue? {
        guard case .object(let obj) = raw, let rawParts = obj["parts"]?.arrayValue, !rawParts.isEmpty else {
            return nil
        }
        let parts = try rawParts.compactMap(encodePart)
        guard !parts.isEmpty else { return nil }
        let role = (obj["role"]?.stringValue ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        return .array([.array(parts), .string(role.isEmpty ? "user" : role)])
    }

    private static func encodePart(_ raw: JSONValue) throws -> JSONValue? {
        guard case .object(let fields) = raw else { return nil }
        let signature = fields["thoughtSignature"]?.stringValue.flatMap { $0.isEmpty ? nil : JSONValue.string($0) }

        if let inline = fields["inlineData"]?.objectValue {
            return positional([(PartSlot.inlineData, encodeBlob(inline)), (PartSlot.thoughtSignature, signature)])
        }
        if let file = fields["fileData"]?.objectValue {
            let mime = file["mimeType"]?.stringValue ?? file["mime_type"]?.stringValue ?? ""
            let uri = file["fileUri"]?.stringValue ?? file["file_uri"]?.stringValue ?? ""
            return positional([(PartSlot.fileData, .array([.string(mime), .string(uri)])), (PartSlot.thoughtSignature, signature)])
        }
        if let call = fields["functionCall"]?.objectValue {
            let name = call["name"]?.stringValue ?? ""
            let id = call["id"]?.stringValue.flatMap { $0.isEmpty ? nil : JSONValue.string($0) }
            let encoded = positional([(0, .string(name)), (1, try encodeStruct(call["args"])), (2, id)])
            return positional([(PartSlot.functionCall, encoded), (PartSlot.thoughtSignature, signature)])
        }
        if let response = fields["functionResponse"]?.objectValue {
            let name = response["name"]?.stringValue ?? ""
            let id = response["id"]?.stringValue.flatMap { $0.isEmpty ? nil : JSONValue.string($0) }
            let mediaParts = (response["parts"]?.arrayValue ?? []).compactMap { entry -> JSONValue? in
                entry["inlineData"]?.objectValue.map { .array([encodeBlob($0)]) }
            }
            let encoded = positional([
                (0, .string(name)),
                (1, try encodeStruct(response["response"])),
                (2, id),
                (7, mediaParts.isEmpty ? nil : .array(mediaParts))
            ])
            return positional([(PartSlot.functionResponse, encoded), (PartSlot.thoughtSignature, signature)])
        }
        if let code = fields["executableCode"]?.objectValue {
            let lang: Int64 = (code["language"]?.stringValue ?? "").trimmingCharacters(in: .whitespacesAndNewlines).uppercased() == "PYTHON" ? 1 : 0
            let src = code["code"]?.stringValue ?? ""
            return positional([(PartSlot.executableCode, .array([.int(lang), .string(src)])), (PartSlot.thoughtSignature, signature)])
        }
        if let result = fields["codeExecutionResult"]?.objectValue {
            let outcome: Int64
            switch (result["outcome"]?.stringValue ?? "").trimmingCharacters(in: .whitespacesAndNewlines).uppercased() {
            case "OUTCOME_FAILED": outcome = 2
            case "OUTCOME_DEADLINE_EXCEEDED": outcome = 3
            default: outcome = 1
            }
            let output = result["output"]?.stringValue ?? ""
            return positional([(PartSlot.codeResult, .array([.int(outcome), .string(output)])), (PartSlot.thoughtSignature, signature)])
        }

        let thought = fields["thought"]?.boolValue == true
        let text = fields["text"]?.stringValue
        if text == nil && signature == nil && !thought { return nil }
        return positional([
            (PartSlot.text, .string(text ?? "")),
            (PartSlot.thought, thought ? .int(1) : nil),
            (PartSlot.thoughtSignature, signature)
        ])
    }

    private static func encodeBlob(_ inline: [String: JSONValue]) -> JSONValue {
        let mime = inline["mimeType"]?.stringValue ?? inline["mime_type"]?.stringValue ?? ""
        let data = inline["data"]?.stringValue ?? ""
        return .array([.string(mime), .string(data)])
    }

    private static func encodeStruct(_ value: JSONValue?, depth: Int = 0) throws -> JSONValue {
        guard case .object(let map)? = value else { return .array([.array([])]) }
        let entries = try map.keys.sorted().map { key -> JSONValue in
            .array([.string(key), try encodeScalar(map[key] ?? .null, depth: depth + 1)])
        }
        return .array([.array(entries)])
    }

    private static func encodeScalar(_ value: JSONValue, depth: Int = 0) throws -> JSONValue {
        guard depth < 64 else {
            throw EncodeError.invalidRequest("Tool data is nested too deeply")
        }
        switch value {
        case .null: return .array([.int(0)])
        case .int, .double: return positional([(1, value)])
        case .string: return positional([(2, value)])
        case .bool: return positional([(3, value)])
        case .object: return positional([(4, try encodeStruct(value, depth: depth))])
        case .array(let items):
            let encoded = try items.map { try encodeScalar($0, depth: depth + 1) }
            return positional([(5, .array([.array(encoded)]))])
        }
    }

    // MARK: - Safety & Generation Config

    private static func encodeSafety(_ raw: JSONValue) -> JSONValue? {
        guard case .object(let obj) = raw,
              let rawCat = obj["category"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines).uppercased(),
              let rawThr = obj["threshold"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines).uppercased() else {
            return nil
        }
        let catKey = rawCat.hasPrefix("HARM_CATEGORY_") ? String(rawCat.dropFirst("HARM_CATEGORY_".count)) : rawCat
        guard let catIndex = harmCategories.firstIndex(of: catKey),
              let thrIndex = harmThresholds.firstIndex(of: rawThr) else {
            return nil
        }
        return positional([(2, .int(Int64(catIndex + 7))), (3, .int(Int64(thrIndex + 1)))])
    }

    private static func encodeConfig(_ raw: JSONValue) throws -> JSONValue? {
        guard case .object(let config) = raw, !config.isEmpty else { return nil }
        let stops = (config["stopSequences"]?.arrayValue ?? []).compactMap { $0.stringValue.flatMap { $0.isEmpty ? nil : JSONValue.string($0) } }
        let schemaObj = config["responseSchema"]?.objectValue ?? config["responseJsonSchema"]?.objectValue
        let modalities = Set((config["responseModalities"]?.arrayValue ?? []).compactMap {
            $0.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        })
        let imageOutput: JSONValue? = modalities.contains("IMAGE")
            ? positional([(0, .int(1)), (1, modalities.contains("TEXT") ? .int(1) : nil)])
            : nil
        let encoded = positionalArray([
            (ConfigSlot.stop, stops.isEmpty ? nil : .array(stops)),
            (ConfigSlot.maxTokens, config["maxOutputTokens"].flatMap(numeric)),
            (ConfigSlot.temperature, config["temperature"].flatMap(numeric)),
            (ConfigSlot.topP, config["topP"].flatMap(numeric)),
            (ConfigSlot.topK, config["topK"].flatMap(numeric)),
            (ConfigSlot.responseMimeType, config["responseMimeType"]?.stringValue.flatMap { $0.isEmpty ? nil : .string($0) }),
            (ConfigSlot.responseSchema, try schemaObj.flatMap { $0.isEmpty ? nil : try encodeSchema($0) }),
            (ConfigSlot.presencePenalty, config["presencePenalty"].flatMap(numeric)),
            (ConfigSlot.frequencyPenalty, config["frequencyPenalty"].flatMap(numeric)),
            (ConfigSlot.imageOutput, imageOutput),
            (ConfigSlot.thinking, encodeThinking(config)),
            (ConfigSlot.mediaResolution, encodeMediaResolution(config["mediaResolution"]))
        ])
        return encoded.isEmpty ? nil : .array(encoded)
    }

    private static func encodeMediaResolution(_ value: JSONValue?) -> JSONValue? {
        guard let value else { return nil }
        if let num = numeric(value) { return num }
        switch value.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines).uppercased() {
        case "MEDIA_RESOLUTION_UNSPECIFIED": return .int(0)
        case "MEDIA_RESOLUTION_LOW": return .int(1)
        case "MEDIA_RESOLUTION_MEDIUM": return .int(2)
        case "MEDIA_RESOLUTION_HIGH": return .int(3)
        default: return nil
        }
    }

    private static func encodeThinking(_ config: [String: JSONValue]) -> JSONValue? {
        guard let thinking = config["thinkingConfig"]?.objectValue ?? config["thinking_config"]?.objectValue else {
            return nil
        }
        let include = thinking["includeThoughts"]?.boolValue ?? thinking["include_thoughts"]?.boolValue
        let levelText = (thinking["thinkingLevel"]?.stringValue ?? thinking["thinking_level"]?.stringValue ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .uppercased()
        let level = thinkingLevelCodes[levelText]
        let budget = (thinking["thinkingBudget"]?.protoIntValue ?? thinking["thinking_budget"]?.protoIntValue).map(Int64.init)
        let mode: JSONValue? = include.map { flag in
            .int((flag && (level != nil || budget != 0)) ? 1 : 0)
        }
        let slots = positionalArray([
            (0, mode),
            (1, (level == nil && (budget ?? -2) >= -1) ? budget.map(JSONValue.int) : nil),
            (3, level.map(JSONValue.int))
        ])
        return slots.isEmpty ? nil : .array(slots)
    }

    // MARK: - Tools & Schema

    private static func encodeTools(_ rawTools: [JSONValue], toolConfig: JSONValue?) throws -> [JSONValue] {
        var encoded: [JSONValue] = []
        var functions: [JSONValue] = []
        let empty = JSONValue.array([])

        for item in rawTools {
            guard case .object(let entry) = item else { continue }
            if entry["codeExecution"] != nil { encoded.append(positional([(0, empty)])) }
            if entry["googleSearch"] != nil { encoded.append(positional([(3, positional([(1, .array([empty]))]))])) }
            if entry["googleMaps"] != nil { encoded.append(positional([(10, empty)])) }
            if entry["urlContext"] != nil { encoded.append(positional([(7, empty)])) }
            let declarations = entry["functionDeclarations"]?.arrayValue ?? entry["function_declarations"]?.arrayValue ?? []
            for decl in declarations {
                guard case .object(let fields) = decl,
                      let name = fields["name"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines),
                      !name.isEmpty else { continue }
                let params = fields["parameters"]?.objectValue
                    ?? fields["parametersJsonSchema"]?.objectValue
                    ?? fields["parameters_json_schema"]?.objectValue
                functions.append(positional([
                    (0, .string(name)),
                    (1, fields["description"]?.stringValue.flatMap { $0.isEmpty ? nil : .string($0) }),
                    (2, try params.flatMap { $0.isEmpty ? nil : try encodeSchema($0) })
                ]))
            }
        }

        let callConfig = toolConfig?["functionCallingConfig"]?.objectValue ?? toolConfig?["function_calling_config"]?.objectValue
        let mode = (callConfig?["mode"]?.stringValue ?? "").trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        if mode != "NONE", !functions.isEmpty {
            let allowedList = callConfig?["allowedFunctionNames"]?.arrayValue ?? callConfig?["allowed_function_names"]?.arrayValue ?? []
            let allowed = Set(allowedList.compactMap { $0.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines) })
            let kept = allowed.isEmpty ? functions : functions.filter { ($0[0]?.stringValue).map(allowed.contains) ?? false }
            if !kept.isEmpty {
                encoded.append(positional([(1, .array(kept))]))
            }
        }
        return encoded
    }

    private static func encodeSchema(_ schema: [String: JSONValue]) throws -> JSONValue {
        let typeCode = resolveSchemaType(schema)
        let enums = (schema["enum"]?.arrayValue ?? []).map { JSONValue.string($0.stringifiedScalar) }
        let items: JSONValue?
        if let itemSchema = schema["items"]?.objectValue {
            items = try encodeSchema(itemSchema)
        } else if typeCode == 5 {
            items = .array([.int(0)])
        } else {
            items = nil
        }

        let order = schema["propertyOrdering"]?.arrayValue ?? schema["property_ordering"]?.arrayValue
        let properties: [JSONValue]
        if let props = schema["properties"]?.objectValue, !props.isEmpty {
            var seen = Set<String>()
            var names: [String] = []
            for key in (order ?? []).compactMap(\.stringValue) where props[key] != nil && seen.insert(key).inserted {
                names.append(key)
            }
            names.append(contentsOf: props.keys.filter { !seen.contains($0) }.sorted())
            properties = try names.compactMap { name -> JSONValue? in
                guard let propSchema = props[name]?.objectValue else { return nil }
                return .array([.string(name), try encodeSchema(propSchema)])
            }
        } else {
            properties = []
        }

        let required = (schema["required"]?.arrayValue ?? []).map { JSONValue.string($0.stringifiedScalar) }
        let alternatives = try (schema["anyOf"]?.arrayValue ?? []).compactMap { option -> JSONValue? in
            guard let obj = option.objectValue else { return nil }
            return try encodeSchema(obj)
        }
        let example = try schema["example"].flatMap { $0.isNull ? nil : try encodeScalar($0) }

        return positional([
            (SchemaSlot.type, .int(Int64(typeCode))),
            (SchemaSlot.format, schema["format"]?.stringValue.flatMap { $0.isEmpty ? nil : .string($0) }),
            (SchemaSlot.description, schema["description"]?.stringValue.flatMap { $0.isEmpty ? nil : .string($0) }),
            (SchemaSlot.nullable, schema["nullable"]?.boolValue.map(JSONValue.bool)),
            (SchemaSlot.enumValues, enums.isEmpty ? nil : .array(enums)),
            (SchemaSlot.items, items),
            (SchemaSlot.properties, properties.isEmpty ? nil : .array(properties)),
            (SchemaSlot.required, required.isEmpty ? nil : .array(required)),
            (SchemaSlot.minProperties, schema["minProperties"].flatMap(numeric)),
            (SchemaSlot.maxProperties, schema["maxProperties"].flatMap(numeric)),
            (SchemaSlot.minimum, schema["minimum"].flatMap(numeric)),
            (SchemaSlot.maximum, schema["maximum"].flatMap(numeric)),
            (SchemaSlot.minLength, schema["minLength"].flatMap(numeric)),
            (SchemaSlot.maxLength, schema["maxLength"].flatMap(numeric)),
            (SchemaSlot.pattern, schema["pattern"]?.stringValue.flatMap { $0.isEmpty ? nil : .string($0) }),
            (SchemaSlot.example, example),
            (SchemaSlot.anyOf, alternatives.isEmpty ? nil : .array(alternatives)),
            (SchemaSlot.maxItems, schema["maxItems"].flatMap(numeric)),
            (SchemaSlot.minItems, schema["minItems"].flatMap(numeric)),
            (SchemaSlot.propertyOrdering, order.map(JSONValue.array))
        ])
    }

    private static func resolveSchemaType(_ schema: [String: JSONValue]) -> Int {
        if let name = schema["type"]?.stringValue {
            return schemaTypeIndex(name)
        }
        if let types = schema["type"]?.arrayValue {
            let codes = types.compactMap(\.stringValue).map(schemaTypeIndex)
            if let primary = codes.first(where: { $0 != 0 && $0 != 7 }) { return primary }
            if codes.contains(7) { return 7 }
        }
        if schema["properties"]?.objectValue != nil { return 6 }
        if schema["items"]?.objectValue != nil { return 5 }
        if let enums = schema["enum"]?.arrayValue, !enums.isEmpty {
            if enums.allSatisfy({ $0.boolValue != nil }) { return 4 }
            if enums.allSatisfy({ $0.int64Value != nil }) { return 3 }
            if enums.allSatisfy({ $0.doubleValue != nil }) { return 2 }
            return 1
        }
        return 0
    }

    private static func schemaTypeIndex(_ raw: String) -> Int {
        schemaTypes.firstIndex(of: raw.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()) ?? 0
    }

    private static func numeric(_ value: JSONValue) -> JSONValue? {
        switch value {
        case .int, .double: return value
        default: return nil
        }
    }
}
