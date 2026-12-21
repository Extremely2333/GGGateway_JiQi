package com.gggateway.gateway

object ModelAliases {
    const val MAX_LENGTH = 80
    private val forbidden = setOf('/', '\\', ':', '?', '#', '%')

    fun normalize(raw: String): String = raw.trim().filterNot(Char::isISOControl)

    fun validateName(raw: String): String? {
        val alias = normalize(raw)
        if (alias.isEmpty()) return "模型名称不能为空。"
        if (alias.length > MAX_LENGTH) return "模型名称不能超过 $MAX_LENGTH 个字符。"
        if (alias.any { it.isWhitespace() || it in forbidden }) {
            return "模型名称不能包含空格或 / \\ : ? # % 等字符。"
        }
        return null
    }

    fun validate(alias: String, canonical: String, catalog: Catalog): String? {
        validateName(alias)?.let { return it }
        if (normalize(alias) in reservedIds(catalog)) {
            return "该名称与已有模型或其他别名冲突；恢复原名请使用「恢复默认」。"
        }
        if (Catalog.canonicalUpstreamModel(canonical).isEmpty()) return "模型不存在。"
        return null
    }

    private fun reservedIds(catalog: Catalog): Set<String> {
        val result = linkedSetOf<String>()
        val editedAliases = catalog.aliases

        fun addVariants(name: String, publicBase: String) {
            for (base in listOf(publicBase, name)) {
                result += base
                for (suffix in Catalog.thinkingSuffixes) result += base + suffix
            }
        }

        for (entry in catalog.entries) {
            val model = entry.model
            val publicBase = editedAliases[model.name] ?: model.id
            addVariants(model.name, publicBase)
            for ((suffix, _) in model.supportedThinkingVariants()) result += publicBase + suffix
        }
        for (name in Catalog.defaultUpstreamModels) {
            val publicBase = editedAliases[name] ?: "pg-$name"
            addVariants(name, publicBase)
            for ((suffix, _) in Catalog.fallbackThinkingLevels(name).map { level -> "-${level.lowercase()}" to level }) {
                result += publicBase + suffix
            }
        }
        return result
    }
}
