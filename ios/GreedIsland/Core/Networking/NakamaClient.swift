import Foundation

enum NakamaError: Error, Equatable, LocalizedError {
    case notSignedIn
    /// The server rejected the request. `code` is the gRPC status Nakama reports.
    case server(status: Int, code: Int?, message: String)
    case invalidResponse

    var errorDescription: String? {
        switch self {
        case .notSignedIn: return "Please sign in again."
        case let .server(_, _, message): return message
        case .invalidResponse: return "The server sent an unexpected response."
        }
    }

    var isUnauthenticated: Bool {
        if case let .server(status, _, _) = self { return status == 401 }
        return self == .notSignedIn
    }
}

struct EmptyPayload: Codable, Sendable {}

/// Minimal Nakama REST client: authentication, session refresh, and RPC calls.
/// The app talks to the server only through RPCs; the server decides every outcome.
actor NakamaClient {
    static let defaultTimeout: TimeInterval = 15

    let config: ServerConfig
    private let urlSession: URLSession
    private let store: SessionStoring
    private(set) var session: NakamaSession?

    init(config: ServerConfig, urlSession: URLSession = .shared, store: SessionStoring = KeychainSessionStore()) {
        self.config = config
        self.urlSession = urlSession
        self.store = store
        self.session = store.load()
    }

    var isSignedIn: Bool { session != nil }

    // MARK: Authentication

    func authenticateApple(identityToken: String) async throws {
        try await authenticate(path: "/v2/account/authenticate/apple", body: ["token": identityToken])
    }

    /// Dev-only login (Simulator and tests). The server refuses it unless ALLOW_DEV_AUTH is on.
    func authenticateDevice(id: String) async throws {
        try await authenticate(path: "/v2/account/authenticate/device", body: ["id": id])
    }

    func signOut() {
        setSession(nil)
    }

    private struct AuthResponse: Decodable {
        let token: String
        let refresh_token: String?
    }

    private func authenticate(path: String, body: [String: String]) async throws {
        var request = makeRequest(path: path, query: [URLQueryItem(name: "create", value: "true")])
        request.setValue(basicAuth, forHTTPHeaderField: "Authorization")
        request.httpBody = try JSONEncoder().encode(body)
        let data = try await send(request)
        let auth = try decode(AuthResponse.self, from: data)
        setSession(NakamaSession(token: auth.token, refreshToken: auth.refresh_token))
    }

    private func refreshIfNeeded() async throws -> NakamaSession {
        guard let current = session else { throw NakamaError.notSignedIn }
        guard current.isExpired() else { return current }
        guard let refresh = current.refreshToken else {
            setSession(nil)
            throw NakamaError.notSignedIn
        }
        var request = makeRequest(path: "/v2/account/session/refresh")
        request.setValue(basicAuth, forHTTPHeaderField: "Authorization")
        request.httpBody = try JSONEncoder().encode(["token": refresh])
        do {
            let auth = try decode(AuthResponse.self, from: try await send(request))
            let renewed = NakamaSession(token: auth.token, refreshToken: auth.refresh_token ?? refresh)
            setSession(renewed)
            return renewed
        } catch let error as NakamaError where error.isUnauthenticated {
            setSession(nil)
            throw NakamaError.notSignedIn
        }
    }

    // MARK: RPC

    func rpc<Response: Decodable>(_ id: String, payload: some Encodable, as _: Response.Type = Response.self) async throws -> Response {
        try decode(Response.self, from: try await rpcData(id, body: try JSONEncoder().encode(payload)))
    }

    /// Sends `body` as the raw RPC payload and returns the raw response payload.
    func rpcData(_ id: String, body: Data, timeout: TimeInterval = defaultTimeout) async throws -> Data {
        let current = try await refreshIfNeeded()
        var request = makeRequest(path: "/v2/rpc/\(id)", query: [URLQueryItem(name: "unwrap", value: nil)])
        request.timeoutInterval = timeout
        request.setValue("Bearer \(current.token)", forHTTPHeaderField: "Authorization")
        request.httpBody = body
        do {
            return try await send(request)
        } catch let error as NakamaError where error.isUnauthenticated {
            setSession(nil)
            throw error
        }
    }

    /// Calls one of Nakama's own REST endpoints (friends, blocks) with the session token.
    func restData(_ method: String, path: String, query: [URLQueryItem] = []) async throws -> Data {
        let current = try await refreshIfNeeded()
        var request = makeRequest(path: path, query: query)
        request.httpMethod = method
        request.setValue("Bearer \(current.token)", forHTTPHeaderField: "Authorization")
        do {
            return try await send(request)
        } catch let error as NakamaError where error.isUnauthenticated {
            setSession(nil)
            throw error
        }
    }

    func rest<Response: Decodable>(_ method: String, path: String, query: [URLQueryItem] = [], as _: Response.Type = Response.self) async throws -> Response {
        try decode(Response.self, from: try await restData(method, path: path, query: query))
    }

    // MARK: Plumbing

    private var basicAuth: String {
        "Basic " + Data("\(config.serverKey):".utf8).base64EncodedString()
    }

    private func makeRequest(path: String, query: [URLQueryItem] = []) -> URLRequest {
        var components = URLComponents(url: config.baseURL.appending(path: path), resolvingAgainstBaseURL: false)!
        if !query.isEmpty { components.queryItems = query }
        var request = URLRequest(url: components.url!)
        request.httpMethod = "POST"
        request.timeoutInterval = Self.defaultTimeout
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        return request
    }

    private struct ErrorBody: Decodable {
        let code: Int?
        let message: String?
    }

    private func send(_ request: URLRequest) async throws -> Data {
        let (data, response) = try await urlSession.data(for: request)
        guard let http = response as? HTTPURLResponse else { throw NakamaError.invalidResponse }
        guard (200..<300).contains(http.statusCode) else {
            let body = try? JSONDecoder().decode(ErrorBody.self, from: data)
            throw NakamaError.server(
                status: http.statusCode,
                code: body?.code,
                message: body?.message ?? HTTPURLResponse.localizedString(forStatusCode: http.statusCode)
            )
        }
        return data
    }

    private func decode<T: Decodable>(_: T.Type, from data: Data) throws -> T {
        do {
            return try JSONDecoder().decode(T.self, from: data)
        } catch {
            throw NakamaError.invalidResponse
        }
    }

    private func setSession(_ newValue: NakamaSession?) {
        session = newValue
        store.save(newValue)
    }
}
