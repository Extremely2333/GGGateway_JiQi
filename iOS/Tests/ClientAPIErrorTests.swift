import XCTest
@testable import GGGateway

final class ClientAPIErrorTests: XCTestCase {
    func testEarlyFailuresUseTheProtocolOfTheRequestedEndpoint() {
        for (path, expected) in [
            ("/v1/models", APIProtocolKind.openAI),
            ("/v1/chat/completions", .openAI),
            ("/v1beta/models", .gemini),
            ("/v1/models/example:streamGenerateContent", .gemini)
        ] {
            XCTAssertEqual(ClientAPIError.inferredProtocolKind(path: path), expected)
        }

        let gemini = ClientAPIError.response(kind: .gemini, status: 401, message: "Invalid API key")
        XCTAssertEqual(gemini["error"]?["code"], .int(401))
        XCTAssertEqual(gemini["error"]?["status"], .string("UNAUTHENTICATED"))
        let openAI = ClientAPIError.response(kind: .openAI, status: 401, message: "Invalid API key")
        XCTAssertEqual(openAI["error"]?["type"], .string("authentication_error"))
        XCTAssertEqual(openAI["error"]?["code"], .null)
    }

    func testTemporaryServiceErrorsAndTimeoutsUseProtocolStatusNames() {
        for status in [503, 504] {
            let openAI = ClientAPIError.response(kind: .openAI, status: status, message: "Unavailable")
            XCTAssertEqual(openAI["error"]?["type"], .string("api_error"))
        }
        for (http, rpcStatus) in [(500, "INTERNAL"), (503, "UNAVAILABLE"), (504, "DEADLINE_EXCEEDED")] {
            let gemini = ClientAPIError.response(kind: .gemini, status: http, message: "Error")
            XCTAssertEqual(gemini["error"]?["status"], .string(rpcStatus))
        }
    }

    func testEachProtocolReportsMissingModelsInItsOwnFormat() {
        let message = "Unknown model: example"
        let openAI = ClientAPIError.response(kind: .openAI, status: 404, message: message, code: "model_not_found")
        XCTAssertEqual(openAI["error"]?["type"], .string("invalid_request_error"))
        XCTAssertEqual(openAI["error"]?["code"], .string("model_not_found"))

        let gemini = ClientAPIError.response(kind: .gemini, status: 404, message: message)
        XCTAssertEqual(gemini["error"]?["code"], .int(404))
        XCTAssertEqual(gemini["error"]?["status"], .string("NOT_FOUND"))
    }

    func testBadRequestsKeepTheOriginalMessageAndTheGeminiStatus() {
        let message = "Invalid thought signature"
        let badRequest = ClientAPIError.response(kind: .gemini, status: 400, message: message)
        XCTAssertEqual(badRequest["error"]?["code"], .int(400))
        XCTAssertEqual(badRequest["error"]?["status"], .string("INVALID_ARGUMENT"))
        XCTAssertEqual(badRequest["error"]?["message"], .string(message))

        let region = MakerSuiteHTTPError(statusCode: 400, rawBody: #"[, [9, "Region not supported."]]"#)
        let precondition = ClientAPIError.response(kind: .gemini, status: region.statusCode, message: region.message, upstreamStatus: region.rpcStatus)
        XCTAssertEqual(precondition["error"]?["status"], .string("FAILED_PRECONDITION"))
        XCTAssertEqual(MakerSuiteRetryAction(failure: region, hasOutput: false, authRefreshUsed: false, retriesRemaining: 3),
                       .pauseRegion("Region not supported."))
    }

    func testRequestErrorsStopBeforeTryingOtherAccounts() {
        for body in [
            #"[, [3, "Invalid argument"]]"#,
            #"{"error":{"status":"INVALID_ARGUMENT","message":"An invalid value"}}"#,
            "Request contains an invalid argument."
        ] {
            let error = MakerSuiteHTTPError(statusCode: 400, rawBody: body)
            XCTAssertEqual(error.kind, .invalidArgument)
            XCTAssertEqual(MakerSuiteRetryAction(failure: error, hasOutput: false, authRefreshUsed: false, retriesRemaining: 3),
                           .rejectRequest)
        }

        for (http, rpc, status, message) in [
            (400, 9, "FAILED_PRECONDITION", "Account cannot access this feature"),
            (404, 5, "NOT_FOUND", "Model not found")
        ] {
            let error = MakerSuiteHTTPError(statusCode: http, rawBody: "[null,[\(rpc),\"\(message)\"]]")
            XCTAssertEqual(error.message, message)
            XCTAssertEqual(error.rpcStatus, status)
            XCTAssertEqual(MakerSuiteRetryAction(failure: error, hasOutput: false, authRefreshUsed: false, retriesRemaining: 3),
                           .rejectRequest)
            XCTAssertEqual(MakerSuiteRetryAction(failure: error, hasOutput: true, authRefreshUsed: false, retriesRemaining: 3),
                           .stopAfterOutput)
        }
    }
}
