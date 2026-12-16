import XCTest
@testable import GGGateway

final class GeminiToolSchemaCleanerTests: XCTestCase {
    func testCyclesStopAtTheCurrentBranchAndSiblingsStillResolve() {
        let reference: JSONValue = .object(["$ref": .string("#/$defs/parent")])
        let child: JSONValue = .object(["$ref": .string("#/$defs/child")])
        let schema: JSONValue = .object([
            "$defs": .object([
                "parent": .object(["properties": .object(["child": child, "other": child])]),
                "child": .object(["properties": .object(["back": reference, "self": child])])
            ]),
            "properties": .object(["a": reference, "b": reference])
        ])
        let cleaned = GeminiToolSchemaCleaner.clean(schema)
        for name in ["a", "b"] {
            let parent = cleaned["properties"]?[name]?["properties"]
            for branch in ["child", "other"] {
                let properties = parent?[branch]?["properties"]
                XCTAssertEqual(properties?["back"], .object([:]))
                XCTAssertEqual(properties?["self"], .object([:]))
            }
        }
    }

    func testRepeatedAcyclicReferencesHaveAnExpansionBudget() throws {
        var definitions: [String: JSONValue] = ["n0": .object(["type": .string("string")])]
        for index in 1...18 {
            let child = JSONValue.object(["$ref": .string("#/$defs/n\(index - 1)")])
            definitions["n\(index)"] = .object(["properties": .object(["left": child, "right": child])])
        }
        let cleaned = GeminiToolSchemaCleaner.clean(.object([
            "$defs": .object(definitions),
            "$ref": .string("#/$defs/n18")
        ]))
        XCTAssertEqual(cleaned["type"], .string("OBJECT"))
        XCTAssertLessThan(try cleaned.encodedData().count, 128 * 1024)
    }

    func testRequiredNamesAreFilteredWithinUnionBranchesAndNestedSchemas() throws {
        let schema = try JSONValue.parse("""
            {"allOf":[{"anyOf":[
              {"properties":{"args":{"properties":{"mime_type":{"type":"string"}},
                "required":["mime_type","missing"]}},"required":["args","missing"]},
              {"type":"array","items":{"properties":{"top_k":{"type":"integer"}},
                "required":["top_k","missing"]},"required":["missing"]}
            ]}]}
            """)
        let cleaned = GeminiToolSchemaCleaner.clean(schema)
        let alternatives = try XCTUnwrap(cleaned["anyOf"]?.arrayValue)
        XCTAssertEqual(alternatives.count, 2)
        XCTAssertEqual(alternatives.first?["required"], .array([.string("args")]))
        XCTAssertEqual(alternatives.first?["properties"]?["args"]?["required"], .array([.string("mime_type")]))
        XCTAssertNil(alternatives.last?["required"])
        XCTAssertEqual(alternatives.last?["items"]?["required"], .array([.string("top_k")]))
    }

    func testAllOfMergedPropertiesUseTheExpansionBudgetOnce() {
        let field: JSONValue = .object(["type": .string("string")])
        let properties = Dictionary(uniqueKeysWithValues: (0..<2_500).map { ("field\($0)", field) })
        let schema: JSONValue = .object([
            "allOf": .array([.object(["properties": .object(properties)])]),
            "properties": .object(["local": field])
        ])
        XCTAssertEqual(GeminiToolSchemaCleaner.clean(schema)["properties"]?.objectValue?.count, 2_501)
    }

    func testNullableVariantsAndAllOfPropertiesSurviveWireEncoding() throws {
        let schema = try JSONValue.parse("""
            {
              "allOf": [
                {"properties":{"first":{"anyOf":[{"type":"string"},{"type":"null"}]}},"required":["first","second"]},
                {"properties":{"second":{"type":["string","null"]},"values":{"type":"array","items":{}},
                 "mode":{"enum":["one","two"]}},"required":["mode"]}
              ]
            }
            """)
        let cleaned = GeminiToolSchemaCleaner.clean(schema)
        XCTAssertEqual(cleaned["required"], .array([.string("first"), .string("second"), .string("mode")]))
        let properties = cleaned["properties"]
        XCTAssertEqual(properties?["first"]?["nullable"], .bool(true))
        XCTAssertEqual(properties?["second"]?["nullable"], .bool(true))
        let body: JSONValue = .object([
            "contents": .array([.object(["role": .string("user"), "parts": .array([.object(["text": .string("Hi")])])])]),
            "tools": .array([.object(["functionDeclarations": .array([.object([
                "name": .string("test"), "parameters": cleaned
            ])])])])
        ])
        let wire = JSONValue.array(try MakerSuiteWireEncoder.encodeRequest(body, upstreamModel: "gemini-4-neon"))
        let encoded = try XCTUnwrap(wire[MakerSuiteWireEncoder.RequestSlot.tools]?[0]?[1]?[0]?[2])
        let fields = try XCTUnwrap(encoded[MakerSuiteWireEncoder.SchemaSlot.properties]?.arrayValue)
        let values = fields.first { $0[0] == .string("values") }?[1]
        XCTAssertEqual(values?[MakerSuiteWireEncoder.SchemaSlot.items]?[0], .int(0))
        let mode = fields.first { $0[0] == .string("mode") }?[1]
        XCTAssertEqual(mode?[0], .int(1))
        XCTAssertEqual(fields.first { $0[0] == .string("first") }?[1]?[MakerSuiteWireEncoder.SchemaSlot.nullable], .bool(true))
    }

}
