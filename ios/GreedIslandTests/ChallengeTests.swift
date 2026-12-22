import XCTest
@testable import GreedIsland

final class ChallengeTests: XCTestCase {
    private let config = ServerConfig(baseURL: URL(string: "http://game.test:7350")!, serverKey: "k")

    /// Sealed with WebCrypto AES-256-GCM in Node, as the admin console does. Placeholder content.
    static let vector: [String: Any] = [
        "ciphertext": "haEDMpjGLiQde8wPneAcqyfpuqRlZIo+++3QOQHEsUay0w==",
        "nonce": "oKGio6Slpqeoqaqr",
        "key": "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=",
        "sha256": "815ed6e2896bf6567e3c9b67d79709c361e6469b1ebb88002eb837b77ac63edc",
        "size": 18,
    ]

    static func session(delivery: String = "web", grader: [String: Any] = ["kind": "answer"]) -> [String: Any] {
        [
            "sessionId": "s1", "challengeId": "c1", "title": "Test Challenge", "intro": "Placeholder.",
            "expiresAt": "2026-12-20T18:00:00.000Z", "attemptsLeft": 3, "steps": ["Test Step"], "stepsDone": 0,
            "grader": grader, "delivery": delivery,
            "bundle": delivery == "web" ? vector : NSNull(),
            "nativeModule": delivery == "web" ? NSNull() : "echo",
            "nativeConfig": delivery == "web" ? NSNull() : ["showMillis": 500],
        ]
    }

    override func setUp() {
        super.setUp()
        StubURLProtocol.reset()
    }

    private func data(_ object: Any) -> Data { try! JSONSerialization.data(withJSONObject: object) }

    private func decode<T: Decodable>(_ type: T.Type, _ object: Any) throws -> T {
        try JSONDecoder().decode(type, from: data(object))
    }

    @MainActor
    private func model() -> ChallengeModel {
        let token = makeJWT(["uid": "u1", "exp": Date().timeIntervalSince1970 + 3600])
        let client = NakamaClient(
            config: config,
            urlSession: StubURLProtocol.session(),
            store: InMemorySessionStore(NakamaSession(token: token, refreshToken: nil))
        )
        return ChallengeModel(client: client, signer: FixedSigner())
    }

    /// The `body` of the attested envelope the app sent.
    private func sentBody(_ request: URLRequest) throws -> [String: Any] {
        let envelope = try XCTUnwrap(JSONSerialization.jsonObject(with: XCTUnwrap(request.httpBody)) as? [String: Any])
        return try XCTUnwrap(JSONSerialization.jsonObject(with: Data(XCTUnwrap(envelope["body"] as? String).utf8)) as? [String: Any])
    }

    // MARK: - Bundles

    func testOpensABundleSealedByWebCrypto() throws {
        let bundle = try decode(EncryptedBundle.self, Self.vector)
        XCTAssertEqual(String(decoding: try BundleOpener.open(bundle), as: UTF8.self), "<p>Test bundle</p>")
    }

    func testRejectsTamperedOrMismatchedBundles() throws {
        var wrongSum = Self.vector
        wrongSum["sha256"] = String(repeating: "0", count: 64)
        XCTAssertThrowsError(try BundleOpener.open(decode(EncryptedBundle.self, wrongSum))) {
            XCTAssertEqual($0 as? BundleError, .checksumMismatch)
        }
        var tampered = Self.vector
        var bytes = Data(base64Encoded: Self.vector["ciphertext"] as! String)!
        bytes[0] ^= 1
        tampered["ciphertext"] = bytes.base64EncodedString()
        XCTAssertThrowsError(try BundleOpener.open(decode(EncryptedBundle.self, tampered))) {
            XCTAssertEqual($0 as? BundleError, .cannotDecrypt)
        }
        var shortKey = Self.vector
        shortKey["key"] = Data(count: 16).base64EncodedString()
        XCTAssertThrowsError(try BundleOpener.open(decode(EncryptedBundle.self, shortKey))) {
            XCTAssertEqual($0 as? BundleError, .malformed)
        }
    }

    // MARK: - Shapes

    func testDecodesSessionsAndChallengesHere() throws {
        let web = try decode(ChallengeSession.self, Self.session())
        XCTAssertEqual(web.nextStep, "Test Step")
        XCTAssertNotNil(web.expiresDate)
        XCTAssertNotNil(web.bundle)

        let native = try decode(ChallengeSession.self, Self.session(
            delivery: "native",
            grader: ["kind": "sequence", "symbols": 4, "sequence": [0, 3, 1, 2]]
        ))
        XCTAssertEqual(native.grader.sequence, [0, 3, 1, 2])
        XCTAssertEqual(native.nativeConfig?.showMillis, 500)
        XCTAssertNil(native.bundle)

        let here = try decode(ChallengesHere.self, ["challenges": [[
            "challengeId": "c1", "title": "Test Challenge", "intro": "", "delivery": "web", "groupMin": 1,
            "steps": 2, "daylightOnly": true, "completed": false, "canStart": false,
            "reason": "Come back in daylight.",
        ]]])
        XCTAssertEqual(here.challenges.first?.reason, "Come back in daylight.")
    }

    // MARK: - Bridge

    func testParsesBridgeMessages() throws {
        XCTAssertEqual(try BridgeRequest.parse(["v": 1, "op": "info"]), .info)
        XCTAssertEqual(try BridgeRequest.parse(["v": 1, "op": "haptic", "args": ["kind": "success"]]), .haptic("success"))
        XCTAssertEqual(
            try BridgeRequest.parse(["v": 1, "op": "submit", "args": ["answer": "test", "sequence": [1, 2]]]),
            .submit(Submission(answer: "test", sequence: [1, 2]))
        )
        XCTAssertThrowsError(try BridgeRequest.parse(["v": 2, "op": "info"])) {
            XCTAssertEqual($0 as? BridgeRequest.ParseError, .unsupportedVersion)
        }
        XCTAssertThrowsError(try BridgeRequest.parse(["v": 1, "op": "steal"])) {
            XCTAssertEqual($0 as? BridgeRequest.ParseError, .unknownOp("steal"))
        }
        XCTAssertThrowsError(try BridgeRequest.parse(["v": 1, "op": "submit", "args": ["answer": 5]]))
        XCTAssertThrowsError(try BridgeRequest.parse("not a message"))
    }

    @MainActor
    func testBridgeInfoNeverIncludesTheBundleOrItsKey() async throws {
        let model = model()
        StubURLProtocol.handler = { _ in (200, self.data(["session": Self.session()])) }
        let resumed = await model.resume()
        XCTAssertTrue(resumed)
        XCTAssertEqual(model.html.map { String(decoding: $0, as: UTF8.self) }, "<p>Test bundle</p>")

        let handler = ChallengeBridgeHandler(model: model, onClose: {}, haptic: { _ in })
        let (reply, error) = await handler.handle(["v": 1, "op": "info"])
        XCTAssertNil(error)
        let info = try XCTUnwrap(reply as? [String: Any])
        XCTAssertEqual(info["title"] as? String, "Test Challenge")
        XCTAssertEqual(info["attemptsLeft"] as? Int, 3)
        XCTAssertNil(info["bundle"])
        XCTAssertFalse(String(describing: info).contains(Self.vector["key"] as! String))
    }

    @MainActor
    func testBridgeSubmitAndCheckInGoToTheServer() async throws {
        let model = model()
        StubURLProtocol.handler = { _ in (200, self.data(["session": Self.session()])) }
        await model.resume()
        StubURLProtocol.reset()

        var closed = false
        var haptics: [String] = []
        let handler = ChallengeBridgeHandler(model: model, onClose: { closed = true }, haptic: { haptics.append($0) })

        StubURLProtocol.handler = { _ in (200, self.data(["stepsDone": 1, "totalSteps": 1, "checkedIn": "Test Step"])) }
        let (checkIn, _) = await handler.handle(["v": 1, "op": "checkIn"])
        XCTAssertEqual((checkIn as? [String: Any])?["checkedIn"] as? String, "Test Step")
        XCTAssertEqual(model.session?.stepsDone, 1)
        XCTAssertNil(model.session?.nextStep)

        StubURLProtocol.handler = { _ in (200, self.data(["outcome": "wrong", "attemptsLeft": 2])) }
        let (wrong, _) = await handler.handle(["v": 1, "op": "submit", "args": ["answer": "nope"]])
        XCTAssertEqual((wrong as? [String: Any])?["outcome"] as? String, "wrong")
        XCTAssertEqual(model.session?.attemptsLeft, 2)
        XCTAssertNil(model.finalResult)

        StubURLProtocol.handler = { _ in (200, self.data([
            "outcome": "passed", "attemptsLeft": 2,
            "rewards": [
                "xp": 25, "level": 2, "levelUp": true, "currency": 4,
                "loot": [["cardId": "x1", "name": "Test Potion", "qty": 1]],
                "keyCard": ["cardId": "k1", "number": 60, "name": "Test Card 060", "tier": "rare"],
                "soldOut": false,
            ],
        ])) }
        let (passed, _) = await handler.handle(["v": 1, "op": "submit", "args": ["answer": "test"]])
        let reply = try XCTUnwrap(passed as? [String: Any])
        XCTAssertEqual(reply["outcome"] as? String, "passed")
        XCTAssertNil(reply["rewards"], "the app shows rewards, not the bundle")
        XCTAssertEqual(model.finalResult?.rewards?.keyCard?.label, "#060")

        let paths = StubURLProtocol.requests.map { $0.url?.path ?? "" }
        XCTAssertEqual(paths, ["/v2/rpc/challenge_checkin", "/v2/rpc/challenge_submit", "/v2/rpc/challenge_submit"])
        let body = try sentBody(StubURLProtocol.requests[2])
        XCTAssertEqual(body["sessionId"] as? String, "s1")
        XCTAssertEqual((body["submission"] as? [String: Any])?["answer"] as? String, "test")

        _ = await handler.handle(["v": 1, "op": "haptic", "args": ["kind": "success"]])
        _ = await handler.handle(["v": 1, "op": "close"])
        XCTAssertEqual(haptics, ["success"])
        XCTAssertTrue(closed)
    }

    @MainActor
    func testBridgeReportsServerErrors() async throws {
        let model = model()
        StubURLProtocol.handler = { _ in (200, self.data(["session": Self.session()])) }
        await model.resume()
        StubURLProtocol.handler = { _ in (400, self.data(["message": "you are not at Test Step yet", "code": 9])) }
        let handler = ChallengeBridgeHandler(model: model, onClose: {}, haptic: { _ in })
        let (reply, error) = await handler.handle(["v": 1, "op": "checkIn"])
        XCTAssertNil(reply)
        XCTAssertEqual(error, "you are not at Test Step yet")
    }

    // MARK: - Partner-hosted challenges

    func testStaffCodeIsAskedForOnlyWhenAPartnerHosts() throws {
        XCTAssertFalse(try decode(GraderBrief.self, ["kind": "steps"]).needsStaffCode)
        XCTAssertTrue(try decode(GraderBrief.self, ["kind": "steps", "staffCode": true]).needsStaffCode)
        XCTAssertTrue(try decode(GraderBrief.self, ["kind": "staff"]).needsStaffCode)
        XCTAssertEqual(StaffCode.clean(" 00a0-0001 "), "000000")
        XCTAssertEqual(StaffCode.clean("٣12"), "12", "only plain digits")
    }

    func testHintsTellThePlayerWhatToDo() throws {
        func hint(_ outcome: String, _ left: Int) throws -> String? {
            try decode(SubmitResult.self, ["outcome": outcome, "attemptsLeft": left]).hint
        }
        XCTAssertEqual(try hint("wrong", 1), "Not quite. 1 attempt left.")
        XCTAssertEqual(try hint("staff_code", 2), "That staff code didn't work. Ask for the current one. 2 attempts left.")
        XCTAssertNil(try hint("passed", 2))
    }

    @MainActor
    func testBundlesCanSendTheStaffCode() async throws {
        let model = model()
        let grader: [String: Any] = ["kind": "answer", "staffCode": true]
        StubURLProtocol.handler = { _ in (200, self.data(["session": Self.session(grader: grader)])) }
        await model.resume()
        let handler = ChallengeBridgeHandler(model: model, onClose: {}, haptic: { _ in })
        let (info, _) = await handler.handle(["v": 1, "op": "info"])
        XCTAssertEqual(((info as? [String: Any])?["grader"] as? [String: Any])?["staffCode"] as? Bool, true)

        StubURLProtocol.reset()
        StubURLProtocol.handler = { _ in (200, self.data(["outcome": "staff_code", "attemptsLeft": 2])) }
        let (reply, _) = await handler.handle(["v": 1, "op": "submit", "args": ["answer": "test", "staffCode": "000000"]])
        XCTAssertEqual((reply as? [String: Any])?["outcome"] as? String, "staff_code")
        XCTAssertNil(model.finalResult)
        let sent = try sentBody(XCTUnwrap(StubURLProtocol.requests.first))["submission"] as? [String: Any]
        XCTAssertEqual(sent?["staffCode"] as? String, "000000")
        XCTAssertThrowsError(try BridgeRequest.parse(["v": 1, "op": "submit", "args": ["staffCode": 0]]))
    }

    @MainActor
    func testStartSendsAnAttestedRequestAndOpensANativeSession() async throws {
        let model = model()
        StubURLProtocol.handler = { _ in
            (200, self.data(Self.session(delivery: "native", grader: ["kind": "sequence", "symbols": 4, "sequence": [1]])))
        }
        let opened = await model.start(challengeId: "c1")
        XCTAssertTrue(opened)
        XCTAssertNil(model.html)
        XCTAssertNil(model.errorMessage)
        let request = try XCTUnwrap(StubURLProtocol.requests.first)
        XCTAssertEqual(request.url?.path, "/v2/rpc/challenge_start")
        XCTAssertEqual(try sentBody(request)["challengeId"] as? String, "c1")
    }
}
