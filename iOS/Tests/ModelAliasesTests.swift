import XCTest
@testable import GGGateway

final class ModelAliasesTests: XCTestCase {
    func testValidateNameRejectsInvalidInputs() {
        XCTAssertNotNil(ModelAliases.validateName(""))
        XCTAssertNotNil(ModelAliases.validateName("   "))
        XCTAssertNotNil(ModelAliases.validateName("bad name"))
        XCTAssertNotNil(ModelAliases.validateName("bad/name"))
        XCTAssertNotNil(ModelAliases.validateName("bad:name"))
        XCTAssertNotNil(ModelAliases.validateName("bad?name"))
        XCTAssertNotNil(ModelAliases.validateName(String(repeating: "a", count: ModelAliases.maxLength + 1)))
        XCTAssertNil(ModelAliases.validateName("my-gemini-fast"))
    }

    func testValidateDetectsConflictsWithExistingModelsAndAliases() {
        let flash = PlaygroundCatalogModel(upstreamModel: "gemini-3-flash-preview", displayName: "Flash")
        let pro = PlaygroundCatalogModel(upstreamModel: "gemini-3.1-pro-preview", displayName: "Pro")
        let entries = [PlaygroundCatalogEntry(model: flash), PlaygroundCatalogEntry(model: pro)]

        XCTAssertNotNil(ModelAliases.validate(
            alias: "pg-gemini-3.1-pro-preview",
            canonical: "gemini-3-flash-preview",
            entries: entries,
            existingAliases: [:]
        ))
        XCTAssertNotNil(ModelAliases.validate(
            alias: "my-pro-high",
            canonical: "gemini-3-flash-preview",
            entries: entries,
            existingAliases: ["gemini-3.1-pro-preview": "my-pro"]
        ))
        XCTAssertNil(ModelAliases.validate(
            alias: "my-flash",
            canonical: "gemini-3-flash-preview",
            entries: entries,
            existingAliases: ["gemini-3.1-pro-preview": "my-pro"]
        ))
    }

    func testResolveSupportsCustomAliasAndThinkingSuffix() {
        let flash = PlaygroundCatalogModel(
            upstreamModel: "gemini-3-flash-preview",
            displayName: "Flash",
            thinkingLevels: ["MINIMAL", "LOW", "MEDIUM", "HIGH"]
        )
        let entries = [PlaygroundCatalogEntry(model: flash)]
        let aliases = ["gemini-3-flash-preview": "fast-chat"]

        let base = PlaygroundModelCatalog.resolve("fast-chat", discoveredEntries: entries, aliases: aliases)
        XCTAssertEqual(base?.upstreamModel, "gemini-3-flash-preview")
        XCTAssertEqual(base?.displayModel, "fast-chat")
        XCTAssertNil(base?.thinkingLevel)

        let high = PlaygroundModelCatalog.resolve("fast-chat-high", discoveredEntries: entries, aliases: aliases)
        XCTAssertEqual(high?.upstreamModel, "gemini-3-flash-preview")
        XCTAssertEqual(high?.displayModel, "fast-chat-high")
        XCTAssertEqual(high?.thinkingLevel, "HIGH")

        let unsupported = PlaygroundModelCatalog.resolve("fast-chat-xhigh", discoveredEntries: entries, aliases: aliases)
        XCTAssertNil(unsupported)
    }

    func testListResponseUsesAliasesInOpenAIAndGeminiFormats() throws {
        let m1 = PlaygroundCatalogModel(upstreamModel: "gemini-3-flash-preview", displayName: "Flash")
        let m2 = PlaygroundCatalogModel(upstreamModel: "gemini-3.1-pro-preview", displayName: "Pro")
        let aliases = ["gemini-3-flash-preview": "my-flash"]

        let openAI = try PlaygroundCatalogModel.listResponse([m1, m2], kind: .openAI, query: [:], aliases: aliases)
        XCTAssertEqual(openAI["data"]?[0]?["id"]?.stringValue, "my-flash")
        XCTAssertEqual(openAI["data"]?[1]?["id"]?.stringValue, "pg-gemini-3.1-pro-preview")

        let geminiPage1 = try PlaygroundCatalogModel.listResponse([m1, m2], kind: .gemini, query: ["pageSize": "1"], aliases: aliases)
        XCTAssertEqual(geminiPage1["models"]?[0]?["name"]?.stringValue, "models/my-flash")
        XCTAssertEqual(geminiPage1["nextPageToken"]?.stringValue, "my-flash")

        let geminiPage2 = try PlaygroundCatalogModel.listResponse([m1, m2], kind: .gemini, query: ["pageToken": "my-flash"], aliases: aliases)
        XCTAssertEqual(geminiPage2["models"]?[0]?["name"]?.stringValue, "models/pg-gemini-3.1-pro-preview")
    }
}
