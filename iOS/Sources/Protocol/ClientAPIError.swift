enum ClientAPIError {
    static func inferredProtocolKind(path: String) -> APIProtocolKind {
        if path.hasPrefix("/v1beta/") || (path.hasPrefix("/v1/models/") && path.contains(":")) { return .gemini }
        if path.hasPrefix("/v1/chat/") { return .openAI }
        return .openAI
    }

    static func response(
        kind: APIProtocolKind, status: Int, message: String,
        code: String? = nil, upstreamStatus: String? = nil
    ) -> JSONValue {
        let type: String
        switch status {
        case 400: type = "invalid_request_error"
        case 401, 403: type = "authentication_error"
        case 404: type = kind == .debug ? "not_found" : "invalid_request_error"
        case 429: type = "rate_limit_error"
        default: type = "api_error"
        }

        switch kind {
        case .gemini:
            return .object(["error": .object([
                "code": .int(Int64(status)), "message": .string(message),
                "status": .string(upstreamStatus ?? geminiStatus(for: status))
            ])])
        case .openAI, .debug:
            return .object(["error": .object([
                "message": .string(message), "type": .string(type),
                "param": .null, "code": code.map(JSONValue.string) ?? .null
            ])])
        }
    }

    private static func geminiStatus(for status: Int) -> String {
        switch status {
        case 400: return "INVALID_ARGUMENT"
        case 401: return "UNAUTHENTICATED"
        case 403: return "PERMISSION_DENIED"
        case 404: return "NOT_FOUND"
        case 429: return "RESOURCE_EXHAUSTED"
        case 500: return "INTERNAL"
        case 502, 503: return "UNAVAILABLE"
        case 504: return "DEADLINE_EXCEEDED"
        default: return "UNKNOWN"
        }
    }
}
