import Foundation

enum ModelAliases {
    static let maxLength = 80
    private static let forbidden: Set<Character> = ["/", "\\", ":", "?", "#", "%"]

    static func normalize(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return String(trimmed.unicodeScalars.filter { scalar in
            !CharacterSet.controlCharacters.contains(scalar)
        })
    }

    static func validateName(_ raw: String) -> String? {
        let alias = normalize(raw)
        if alias.isEmpty { return "模型名称不能为空。" }
        if alias.count > maxLength { return "模型名称不能超过 \(maxLength) 个字符。" }
        if alias.contains(where: { $0.isWhitespace || forbidden.contains($0) }) {
            return "模型名称不能包含空格或 / \\ : ? # % 等字符。"
        }
        return nil
    }

    static func validate(
        alias rawAlias: String,
        canonical rawCanonical: String,
        entries: [PlaygroundCatalogEntry],
        existingAliases: [String: String]
    ) -> String? {
        if let err = validateName(rawAlias) { return err }
        let canonical = PlaygroundModelCatalog.canonicalUpstreamModel(rawCanonical)
        guard !canonical.isEmpty else { return "模型不存在。" }
        let alias = normalize(rawAlias)
        var editedAliases = existingAliases
        editedAliases.removeValue(forKey: canonical)
        if reservedIDs(entries: entries, editedAliases: editedAliases).contains(alias) {
            return "该名称与已有模型或其他别名冲突；恢复原名请使用「恢复默认」。"
        }
        return nil
    }

    static func cleanedAliases(_ raw: [String: String]) -> [String: String] {
        var result: [String: String] = [:]
        for (key, value) in raw {
            let canonical = PlaygroundModelCatalog.canonicalUpstreamModel(key)
            let alias = normalize(value)
            if !canonical.isEmpty, !alias.isEmpty {
                result[canonical] = alias
            }
        }
        return result
    }

    private static func reservedIDs(
        entries: [PlaygroundCatalogEntry],
        editedAliases: [String: String]
    ) -> Set<String> {
        var result = Set<String>()
        let suffixes = PlaygroundModelCatalog.thinkingSuffixes.map(\.suffix)

        func addVariants(name: String, publicBase: String) {
            for base in [publicBase, name] {
                result.insert(base)
                for suffix in suffixes {
                    result.insert(base + suffix)
                }
            }
        }

        for entry in entries {
            let model = entry.model
            let publicBase = editedAliases[model.upstreamModel] ?? model.id
            addVariants(name: model.upstreamModel, publicBase: publicBase)
            for item in model.supportedThinkingSuffixes {
                result.insert(publicBase + item.suffix)
            }
        }
        for spec in PlaygroundModelCatalog.baseModels {
            let name = spec.upstreamModel
            let publicBase = editedAliases[name] ?? "pg-\(name)"
            addVariants(name: name, publicBase: publicBase)
            for level in PlaygroundModelCatalog.fallbackThinkingLevels(for: name) {
                result.insert(publicBase + "-\(level.lowercased())")
            }
        }
        return result
    }
}
