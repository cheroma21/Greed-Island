import XCTest
@testable import GreedIsland

final class NakamaClientTests: XCTestCase {
    private let config = ServerConfig(baseURL: URL(string: "http://game.test:7350")!, serverKey: "k")

    override func setUp() {
        super.setUp()
        StubURLProtocol.reset()
    }

    private func json(_ object: Any) -> Data { try! JSONSerialization.data(withJSONObject: object) }

    func testDeviceLoginStoresSession() async throws {
        let token = makeJWT(["uid": "u1", "exp": Date().timeIntervalSince1970 + 3600])
        StubURLProtocol.handler = { _ in (200, self.json(["token": token, "refresh_token": "r1"])) }
        let store = InMemorySessionStore()
        let client = NakamaClient(config: config, urlSession: StubURLProtocol.session(), store: store)

        try await client.authenticateDevice(id: "dev-1")

        let request = try XCTUnwrap(StubURLProtocol.requests.first)
        XCTAssertEqual(request.url?.absoluteString, "http://game.test:7350/v2/account/authenticate/device?create=true")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Basic " + Data("k:".utf8).base64EncodedString())
        XCTAssertEqual(store.load(), NakamaSession(token: token, refreshToken: "r1"))
        let signedIn = await client.isSignedIn
        XCTAssertTrue(signedIn)
    }

    func testRPCSendsBearerTokenAndUnwrappedPayload() async throws {
        let token = makeJWT(["uid": "u1", "exp": Date().timeIntervalSince1970 + 3600])
        let store = InMemorySessionStore(NakamaSession(token: token, refreshToken: nil))
        StubURLProtocol.handler = { _ in (200, self.json(["phoneVerified": true])) }
        let client = NakamaClient(config: config, urlSession: StubURLProtocol.session(), store: store)

        struct Response: Decodable { let phoneVerified: Bool }
        let response = try await client.rpc("phone_confirm", payload: ["code": "000000"], as: Response.self)

        XCTAssertTrue(response.phoneVerified)
        let request = try XCTUnwrap(StubURLProtocol.requests.first)
        XCTAssertEqual(request.url?.absoluteString, "http://game.test:7350/v2/rpc/phone_confirm?unwrap")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer \(token)")
        XCTAssertEqual(request.httpBody, try JSONEncoder().encode(["code": "000000"]))
    }

    func testServerErrorsCarryTheMessage() async {
        let token = makeJWT(["exp": Date().timeIntervalSince1970 + 3600])
        StubURLProtocol.handler = { _ in (400, self.json(["code": 9, "message": "phone verification required"])) }
        let client = NakamaClient(
            config: config,
            urlSession: StubURLProtocol.session(),
            store: InMemorySessionStore(NakamaSession(token: token, refreshToken: nil))
        )
        do {
            _ = try await client.rpc("location_report", payload: EmptyPayload(), as: EmptyPayload.self)
            XCTFail("expected an error")
        } catch {
            XCTAssertEqual(error as? NakamaError, .server(status: 400, code: 9, message: "phone verification required"))
        }
    }

    func testUnauthorizedClearsSession() async {
        let token = makeJWT(["exp": Date().timeIntervalSince1970 + 3600])
        let store = InMemorySessionStore(NakamaSession(token: token, refreshToken: nil))
        StubURLProtocol.handler = { _ in (401, self.json(["code": 16, "message": "Auth token invalid"])) }
        let client = NakamaClient(config: config, urlSession: StubURLProtocol.session(), store: store)
        _ = try? await client.rpc("account_get", payload: EmptyPayload(), as: EmptyPayload.self)
        XCTAssertNil(store.load())
    }

    func testExpiredSessionIsRefreshedFirst() async throws {
        let expired = makeJWT(["exp": Date().timeIntervalSince1970 - 10])
        let fresh = makeJWT(["exp": Date().timeIntervalSince1970 + 3600])
        let store = InMemorySessionStore(NakamaSession(token: expired, refreshToken: "r1"))
        StubURLProtocol.handler = { request in
            if request.url?.path == "/v2/account/session/refresh" {
                return (200, self.json(["token": fresh, "refresh_token": "r2"]))
            }
            return (200, self.json([:]))
        }
        let client = NakamaClient(config: config, urlSession: StubURLProtocol.session(), store: store)
        _ = try await client.rpc("account_get", payload: EmptyPayload(), as: EmptyPayload.self)

        XCTAssertEqual(StubURLProtocol.requests.map(\.url?.path), ["/v2/account/session/refresh", "/v2/rpc/account_get"])
        XCTAssertEqual(StubURLProtocol.requests.last?.value(forHTTPHeaderField: "Authorization"), "Bearer \(fresh)")
        XCTAssertEqual(store.load(), NakamaSession(token: fresh, refreshToken: "r2"))
    }

    func testAttestedRPCWrapsTheExactSignedBody() async throws {
        let token = makeJWT(["exp": Date().timeIntervalSince1970 + 3600])
        StubURLProtocol.handler = { _ in (200, self.json(["accepted": 1, "speedLocked": false])) }
        let client = NakamaClient(
            config: config,
            urlSession: StubURLProtocol.session(),
            store: InMemorySessionStore(NakamaSession(token: token, refreshToken: nil))
        )
        _ = try await client.attestedRPC(
            "location_report",
            payload: ["samples": [Int]()],
            signer: FixedSigner(),
            as: LocationReportResponse.self
        )
        let sent = try XCTUnwrap(StubURLProtocol.requests.first?.httpBody)
        let envelope = try XCTUnwrap(JSONSerialization.jsonObject(with: sent) as? [String: Any])
        let body = try XCTUnwrap(envelope["body"] as? String)
        XCTAssertEqual(envelope["keyId"] as? String, "key-1")
        XCTAssertEqual(envelope["assertion"] as? String, "sig-of-\(body.utf8.count)-bytes")
        let inner = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(body.utf8)) as? [String: Any])
        XCTAssertNotNil(inner["ts"])
        XCTAssertNotNil(inner["nonce"])
        XCTAssertNotNil(inner["samples"])
    }
}
