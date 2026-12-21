import XCTest
@testable import GreedIsland

final class PresenceTests: XCTestCase {
    private let config = ServerConfig(baseURL: URL(string: "http://game.test:7350")!, serverKey: "k")

    override func setUp() {
        super.setUp()
        StubURLProtocol.reset()
    }

    private func client() -> NakamaClient {
        let token = makeJWT(["uid": "u1", "exp": Date().timeIntervalSince1970 + 3600])
        return NakamaClient(
            config: config,
            urlSession: StubURLProtocol.session(),
            store: InMemorySessionStore(NakamaSession(token: token, refreshToken: nil))
        )
    }

    private func json(_ object: [String: Any]) -> Data { try! JSONSerialization.data(withJSONObject: object) }

    // MARK: Sighting buffer

    func testBufferKeepsOnlyOurTokensAndTheLatestSightingOfEach() {
        var buffer = SightingBuffer()
        let t0 = Date(timeIntervalSince1970: 1_000)
        XCTAssertFalse(buffer.record(localName: nil, rssi: -60, at: t0))
        XCTAssertFalse(buffer.record(localName: "iPhone", rssi: -60, at: t0))
        XCTAssertFalse(buffer.record(localName: "ABCD1234", rssi: -60, at: t0), "tokens are lower case")
        XCTAssertTrue(buffer.record(localName: "abcd1234", rssi: -70, at: t0))
        XCTAssertTrue(buffer.record(localName: "abcd1234", rssi: -50, at: t0.addingTimeInterval(2)))
        XCTAssertTrue(buffer.record(localName: "abcd1234", rssi: -90, at: t0.addingTimeInterval(1)), "an older one is ignored")
        XCTAssertTrue(buffer.record(localName: "zz00zz00", rssi: 127, at: t0))

        let batch = buffer.drain(now: t0.addingTimeInterval(3))
        XCTAssertEqual(batch, [
            Sighting(token: "abcd1234", seenAt: 1_002_000, rssi: -50),
            Sighting(token: "zz00zz00", seenAt: 1_000_000, rssi: nil),
        ])
        XCTAssertTrue(buffer.isEmpty)
    }

    func testBufferDropsStaleSightingsAndRestoresFailedBatches() {
        var buffer = SightingBuffer()
        let t0 = Date(timeIntervalSince1970: 1_000)
        buffer.record(localName: "old00000", rssi: -60, at: t0)
        buffer.record(localName: "new00000", rssi: -60, at: t0.addingTimeInterval(80))
        let batch = buffer.drain(now: t0.addingTimeInterval(85))
        XCTAssertEqual(batch.map(\.token), ["new00000"])

        buffer.record(localName: "new00000", rssi: -40, at: t0.addingTimeInterval(86))
        buffer.restore(batch)
        XCTAssertEqual(buffer.latest["new00000"]?.rssi, -40, "a newer sighting wins over the restored one")
    }

    func testBufferCapsABatch() {
        var buffer = SightingBuffer()
        let t0 = Date(timeIntervalSince1970: 1_000)
        for i in 0..<70 { buffer.record(localName: String(format: "tok%05d", i), rssi: -60, at: t0) }
        XCTAssertEqual(buffer.drain(now: t0).count, SightingBuffer.maxCount)
    }

    // MARK: Decoding

    func testDecodesServerResponses() throws {
        let ghostToken = try JSONDecoder().decode(ProximityToken.self, from: json([
            "token": NSNull(), "expiresAt": NSNull(), "serviceUuid": "S", "rotateAfterSeconds": 60,
        ]))
        XCTAssertNil(ghostToken.token)

        let nearby = try JSONDecoder().decode(NearbyResponse.self, from: json(["nearby": [
            ["userId": "a", "username": "test-ana", "level": 3, "friend": true, "together": true, "reason": NSNull()],
            ["userId": "b", "username": "test-ben", "level": 1, "friend": false, "together": false,
             "reason": "you need to be together in person"],
        ]]))
        XCTAssertEqual(nearby.nearby.map(\.together), [true, false])
        XCTAssertEqual(nearby.nearby[1].reason, "you need to be together in person")

        let heat = try JSONDecoder().decode(HeatZones.self, from: json([
            "cellDegrees": 0.005, "zones": [["lat": 30.4, "lng": -91.1, "level": "medium"]],
        ]))
        XCTAssertEqual(heat.zones.first?.level, .medium)
        XCTAssertEqual(heat.radiusMeters, 277.5, accuracy: 0.01)
    }

    func testDecodesNakamaFriendLists() throws {
        XCTAssertNil(try JSONDecoder().decode(FriendList.self, from: Data("{}".utf8)).friends)
        let list = try JSONDecoder().decode(FriendList.self, from: json(["friends": [
            ["user": ["id": "a", "username": "test-ana"], "state": 0],
            ["user": ["id": "b", "username": "test-ben"], "state": 2],
            ["user": ["id": "c"]],
            ["user": ["id": "d", "username": "test-dee"], "state": 3],
        ]]))
        XCTAssertEqual(list.friends?.map(\.state), [.friend, .invitedYou, .friend, .blocked])
        XCTAssertEqual(list.friends?[2].username, "Player")
    }

    func testReportReasonsMatchTheServer() throws {
        let raw = ReportReason.allCases.map(\.rawValue)
        XCTAssertEqual(raw, ["harassment", "cheating", "unsafe", "inappropriate_name", "other"])
    }

    // MARK: Social model

    @MainActor
    func testFriendsComeFromNakamaAndAreGrouped() async throws {
        StubURLProtocol.handler = { _ in
            (200, self.json(["friends": [
                ["user": ["id": "a", "username": "test-ana"], "state": 0],
                ["user": ["id": "b", "username": "test-ben"], "state": 2],
                ["user": ["id": "c", "username": "test-cal"], "state": 1],
            ]]))
        }
        let model = SocialModel(client: client(), signer: NoSigner())
        await model.refreshFriends()
        XCTAssertNil(model.errorMessage)
        XCTAssertEqual(model.acceptedFriends.map(\.username), ["test-ana"])
        XCTAssertEqual(model.requests.map(\.username), ["test-ben"])
        XCTAssertEqual(model.invited.map(\.username), ["test-cal"])
        let request = try XCTUnwrap(StubURLProtocol.requests.first)
        XCTAssertEqual(request.httpMethod, "GET")
        XCTAssertEqual(request.url?.path, "/v2/friend")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization")?.hasPrefix("Bearer "), true)
    }

    @MainActor
    func testBlockCallsNakamaAndHidesThePlayer() async throws {
        StubURLProtocol.handler = { request in
            if request.url?.path == "/v2/rpc/nearby" { return (200, self.json(["nearby": []])) }
            return (200, Data("{}".utf8))
        }
        let model = SocialModel(client: client(), signer: NoSigner())
        await model.block(userId: "b")
        XCTAssertNil(model.errorMessage)
        let first = try XCTUnwrap(StubURLProtocol.requests.first)
        XCTAssertEqual(first.httpMethod, "POST")
        XCTAssertEqual(first.url?.path, "/v2/friend/block")
        XCTAssertEqual(first.url?.query, "ids=b")
    }

    @MainActor
    func testGhostModeIsSetOnTheServer() async throws {
        StubURLProtocol.handler = { request in
            switch request.url?.path {
            case "/v2/rpc/ghost_set": return (200, self.json(["ghost": true]))
            case "/v2/rpc/proximity_token":
                return (200, self.json(["token": NSNull(), "expiresAt": NSNull(), "serviceUuid": "S", "rotateAfterSeconds": 60]))
            default: return (404, Data())
            }
        }
        let model = SocialModel(client: client(), signer: NoSigner())
        await model.setGhost(true)
        XCTAssertNil(model.errorMessage)
        XCTAssertTrue(model.ghost)
        let body = try XCTUnwrap(StubURLProtocol.requests.first?.httpBody)
        XCTAssertEqual(try JSONSerialization.jsonObject(with: body) as? [String: Bool], ["ghost": true])
        XCTAssertFalse(model.proximity.advertising, "no token in ghost mode")
    }

    @MainActor
    func testReportSendsReasonAndTrimmedNote() async throws {
        StubURLProtocol.handler = { _ in (200, self.json(["reported": true])) }
        let model = SocialModel(client: client(), signer: NoSigner())
        let ok = await model.report(userId: "b", reason: .inappropriateName, note: "  test note  ")
        XCTAssertTrue(ok)
        let body = try XCTUnwrap(StubURLProtocol.requests.first?.httpBody)
        let object = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: String])
        XCTAssertEqual(object, ["userId": "b", "reason": "inappropriate_name", "note": "test note"])
    }

    @MainActor
    func testProximityReportIsAttestedAndReturnsNearby() async throws {
        StubURLProtocol.handler = { _ in
            (200, self.json(["nearby": [
                ["userId": "a", "username": "test-ana", "level": 2, "friend": false, "together": true, "reason": NSNull()],
            ]]))
        }
        let service = ProximityService(client: client(), signer: FixedSigner())
        let none = await service.report()
        XCTAssertNil(none, "nothing heard, nothing sent")
        XCTAssertTrue(StubURLProtocol.requests.isEmpty)

        service.heard(localName: "abcd1234", rssi: -55)
        service.heard(localName: "not ours", rssi: -40)
        let nearby = await service.report()
        XCTAssertEqual(nearby?.map(\.username), ["test-ana"])
        let request = try XCTUnwrap(StubURLProtocol.requests.first)
        XCTAssertEqual(request.url?.path, "/v2/rpc/proximity_report")
        let envelope = try XCTUnwrap(JSONSerialization.jsonObject(with: XCTUnwrap(request.httpBody)) as? [String: Any])
        XCTAssertEqual(envelope["keyId"] as? String, "key-1")
        let body = try XCTUnwrap(
            JSONSerialization.jsonObject(with: Data(XCTUnwrap(envelope["body"] as? String).utf8)) as? [String: Any]
        )
        let sightings = try XCTUnwrap(body["sightings"] as? [[String: Any]])
        XCTAssertEqual(sightings.count, 1)
        XCTAssertEqual(sightings.first?["token"] as? String, "abcd1234")
        XCTAssertEqual(sightings.first?["rssi"] as? Int, -55)
        XCTAssertNotNil(body["nonce"])
    }

    @MainActor
    func testFailedProximityReportKeepsTheSightings() async {
        StubURLProtocol.handler = { _ in (503, Data()) }
        let service = ProximityService(client: client(), signer: NoSigner())
        service.heard(localName: "abcd1234", rssi: -55)
        let first = await service.report()
        XCTAssertNil(first)
        XCTAssertNotNil(service.lastError)
        StubURLProtocol.handler = { _ in (200, self.json(["nearby": []])) }
        let second = await service.report()
        XCTAssertEqual(second, [], "the kept sighting is sent on the next try")
    }

    // MARK: Parties

    static let partyJSON: [String: Any] = [
        "party": [
            "partyId": "p1", "leaderId": "u1", "maxSize": 6,
            "members": [
                ["userId": "u1", "username": "test-me", "level": 2, "leader": true, "together": true, "reason": NSNull()],
                ["userId": "u2", "username": "test-ben", "level": 1, "leader": false, "together": false,
                 "reason": "a location is out of date: keep the map open"],
            ],
            "invited": [["userId": "u3", "username": "test-cal"]],
            "challenge": ["title": "Test Group", "expiresAt": "2027-01-01T00:00:00Z"],
        ],
        "invites": [],
    ]

    func testDecodesPartyState() throws {
        let state = try JSONDecoder().decode(PartyState.self, from: json(Self.partyJSON))
        let party = try XCTUnwrap(state.party)
        XCTAssertEqual(party.members.map(\.leader), [true, false])
        XCTAssertEqual(party.invited.map(\.username), ["test-cal"])
        XCTAssertEqual(party.challenge?.title, "Test Group")
        XCTAssertFalse(party.isFull)
        let none = try JSONDecoder().decode(PartyState.self, from: json([
            "party": NSNull(),
            "invites": [["partyId": "p9", "invitedBy": "test-ana", "leader": "test-ana", "size": 2,
                         "expiresAt": "2027-01-01T00:00:00Z"]],
            "outcome": "disbanded",
        ]))
        XCTAssertNil(none.party)
        XCTAssertEqual(none.invites.first?.size, 2)
    }

    @MainActor
    func testInviteShowsThePartyAndWhoLeadsIt() async throws {
        StubURLProtocol.handler = { _ in (200, self.json(Self.partyJSON)) }
        let model = SocialModel(client: client(), signer: NoSigner())
        model.applyAccount(userId: "u1", ghost: false)
        XCTAssertTrue(model.canInvite, "anyone can start a party")
        await model.invite(userId: "u3")
        XCTAssertNil(model.errorMessage)
        XCTAssertTrue(model.isLeader)
        XCTAssertEqual(model.party?.members.count, 2)
        let request = try XCTUnwrap(StubURLProtocol.requests.first)
        XCTAssertEqual(request.url?.path, "/v2/rpc/party_invite")
        let body = try JSONSerialization.jsonObject(with: XCTUnwrap(request.httpBody)) as? [String: String]
        XCTAssertEqual(body, ["userId": "u3"])

        model.applyAccount(userId: "u2", ghost: false)
        XCTAssertFalse(model.isLeader)
        XCTAssertFalse(model.canInvite, "members can't invite")
    }

    @MainActor
    func testAPartyRefusalIsShown() async {
        StubURLProtocol.handler = { _ in
            (400, self.json(["code": 9, "message": "your phones haven\u{2019}t found each other: keep both apps open, side by side"]))
        }
        let model = SocialModel(client: client(), signer: NoSigner())
        await model.invite(userId: "u9")
        XCTAssertEqual(model.errorMessage?.hasPrefix("your phones"), true)
        XCTAssertNil(model.party)
    }
}
