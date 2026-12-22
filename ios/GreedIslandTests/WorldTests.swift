import XCTest
@testable import GreedIsland

/// Events, neighborhood shops and AI characters. All content is placeholder.
final class WorldTests: XCTestCase {
    private let config = ServerConfig(baseURL: URL(string: "http://game.test:7350")!, serverKey: "k")

    override func setUp() {
        super.setUp()
        StubURLProtocol.reset()
    }

    private func data(_ object: Any) -> Data { try! JSONSerialization.data(withJSONObject: object) }

    private func decode<T: Decodable>(_ type: T.Type, _ object: Any) throws -> T {
        try JSONDecoder().decode(type, from: data(object))
    }

    private func client() -> NakamaClient {
        let token = makeJWT(["uid": "u1", "exp": Date().timeIntervalSince1970 + 3600])
        return NakamaClient(
            config: config,
            urlSession: StubURLProtocol.session(),
            store: InMemorySessionStore(NakamaSession(token: token, refreshToken: nil))
        )
    }

    private func sentBody(_ request: URLRequest) throws -> [String: Any] {
        let envelope = try XCTUnwrap(JSONSerialization.jsonObject(with: XCTUnwrap(request.httpBody)) as? [String: Any])
        return try XCTUnwrap(JSONSerialization.jsonObject(with: Data(XCTUnwrap(envelope["body"] as? String).utf8)) as? [String: Any])
    }

    // MARK: - Events

    func testLiveEventsDecodeAndStopShowingWhenTheyEnd() throws {
        let world = try decode(NearbyWorld.self, [
            "spawns": [], "lairs": [], "engageMeters": 60,
            "events": [["name": "Test Event", "endsAt": "2027-01-01T20:30:00Z"]],
        ])
        let event = try XCTUnwrap(world.events?.first)
        let end = try XCTUnwrap(event.endsDate)
        XCTAssertTrue(event.isLive(at: end.addingTimeInterval(-1)))
        XCTAssertFalse(event.isLive(at: end))
        XCTAssertNotEqual(
            event.endsLabel(now: end.addingTimeInterval(-60)),
            event.endsLabel(now: end.addingTimeInterval(-3 * 86_400)),
            "the weekday is added when it ends on another day"
        )
        XCTAssertFalse(LiveEvent(name: "Test Event", endsAt: "soon").isLive())

        let older = try decode(NearbyWorld.self, ["spawns": [], "lairs": [], "engageMeters": 60])
        XCTAssertNil(older.events)
    }

    // MARK: - Shops

    private static func shops(price: Int = 10, inBinder: Int = 2, currency: Int = 35) -> [String: Any] {
        ["currency": currency, "shops": [[
            "shopId": "sh1", "name": "Test Shop", "greeting": "Placeholder.",
            "items": [
                ["cardId": "p1", "name": "Test Potion", "kind": "consumable", "price": price, "buyback": 4,
                 "leftToday": 5, "inBinder": inBinder],
                ["cardId": "p2", "name": "Test Scrap", "kind": "material", "price": NSNull(), "buyback": 1,
                 "leftToday": NSNull(), "inBinder": 0],
            ],
        ]]]
    }

    func testQuantitiesOfferedFollowCoinsLimitsAndTheBinder() throws {
        let here = try decode(ShopsHere.self, Self.shops())
        let potion = here.shops[0].items[0]
        XCTAssertEqual(potion.maxQty(.buy, currency: 35), 3, "limited by coins")
        XCTAssertEqual(potion.maxQty(.buy, currency: 5_000), 5, "limited by today's allowance")
        XCTAssertEqual(potion.maxQty(.buy, currency: 9), 0)
        XCTAssertEqual(potion.maxQty(.sell, currency: 0), 2, "limited by the Binder")
        let scrap = here.shops[0].items[1]
        XCTAssertEqual(scrap.maxQty(.buy, currency: 5_000), 0, "not for sale")
        XCTAssertNil(scrap.leftToday)
    }

    @MainActor
    func testBuyingSendsThePriceOnScreenThenReloadsTheShop() async throws {
        let model = ShopsModel(client: client(), signer: FixedSigner())
        StubURLProtocol.handler = { _ in (200, self.data(Self.shops())) }
        await model.refresh()
        StubURLProtocol.reset()
        StubURLProtocol.handler = { request in
            request.url?.path == "/v2/rpc/shop_trade"
                ? (200, self.data(["side": "buy", "cardId": "p1", "qty": 2, "currency": 15]))
                : (200, self.data(Self.shops(inBinder: 4, currency: 15)))
        }
        let potion = try XCTUnwrap(model.item("p1", in: "sh1"))
        let done = await model.trade(.buy, potion, qty: 2, at: "sh1")
        XCTAssertTrue(done)
        XCTAssertEqual(model.currency, 15)
        XCTAssertEqual(model.notice, "Bought 2 × Test Potion.")
        XCTAssertEqual(model.item("p1", in: "sh1")?.inBinder, 4)

        XCTAssertEqual(StubURLProtocol.requests.map { $0.url?.path }, ["/v2/rpc/shop_trade", "/v2/rpc/shops_here"])
        let body = try sentBody(StubURLProtocol.requests[0])
        XCTAssertEqual(body["shopId"] as? String, "sh1")
        XCTAssertEqual(body["cardId"] as? String, "p1")
        XCTAssertEqual(body["side"] as? String, "buy")
        XCTAssertEqual(body["qty"] as? Int, 2)
        XCTAssertEqual(body["unitPrice"] as? Int, 10)
    }

    @MainActor
    func testARefusedTradeShowsWhyAndTheNewPrice() async throws {
        let model = ShopsModel(client: client(), signer: FixedSigner())
        StubURLProtocol.handler = { _ in (200, self.data(Self.shops())) }
        await model.refresh()
        StubURLProtocol.handler = { request in
            request.url?.path == "/v2/rpc/shop_trade"
                ? (409, self.data(["code": 10, "message": "the price just changed: look again"]))
                : (200, self.data(Self.shops(price: 12)))
        }
        let potion = try XCTUnwrap(model.item("p1", in: "sh1"))
        let done = await model.trade(.buy, potion, qty: 1, at: "sh1")
        XCTAssertFalse(done)
        XCTAssertEqual(model.errorMessage, "the price just changed: look again")
        XCTAssertNil(model.notice)
        XCTAssertEqual(model.item("p1", in: "sh1")?.price, 12)
        XCTAssertFalse(model.busy)
    }

    // MARK: - Characters

    private static func npcs(turnsLeft: Int = 3) -> [String: Any] {
        ["npcs": [["npcId": "n1", "name": "Test Character", "greeting": "Placeholder.", "lat": 30.45, "lng": -91.18,
                   "inRange": true, "turnsLeft": turnsLeft]]]
    }

    func testMessagesAreTrimmedAndCountedLikeTheServer() {
        XCTAssertEqual(NpcTalkRequest.clean("  hello \n"), "hello")
        XCTAssertNil(NpcTalkRequest.clean(" \n "))
        XCTAssertNotNil(NpcTalkRequest.clean(String(repeating: "a", count: 300)))
        XCTAssertNil(NpcTalkRequest.clean(String(repeating: "a", count: 301)))
        XCTAssertNil(NpcTalkRequest.clean(String(repeating: "😀", count: 151)), "an emoji counts as two")
    }

    @MainActor
    func testTalkingKeepsTheConversationAndReportsAGift() async throws {
        let model = NpcsModel(client: client(), signer: FixedSigner())
        StubURLProtocol.handler = { _ in (200, self.data(Self.npcs())) }
        await model.refresh()
        StubURLProtocol.reset()
        StubURLProtocol.handler = { _ in (200, self.data([
            "reply": "Placeholder reply.", "turnsLeft": 2,
            "gift": ["cardId": "p1", "name": "Test Potion", "qty": 1],
        ])) }
        let outcome = await model.say(" hello ", to: "n1")
        XCTAssertEqual(outcome, .gifted)
        let lines = try XCTUnwrap(model.conversations["n1"])
        XCTAssertEqual(lines.map(\.speaker), [.player, .character])
        XCTAssertEqual(lines.map(\.text), ["hello", "Placeholder reply."])
        XCTAssertEqual(lines[1].gift?.name, "Test Potion")
        XCTAssertEqual(model.npc("n1")?.turnsLeft, 2)
        XCTAssertNil(model.waitingOn)

        let request = try XCTUnwrap(StubURLProtocol.requests.first)
        XCTAssertEqual(request.url?.path, "/v2/rpc/npc_talk")
        XCTAssertEqual(request.timeoutInterval, NpcsModel.talkTimeout, "a reply can outlast the usual timeout")
        let body = try sentBody(request)
        XCTAssertEqual(body["npcId"] as? String, "n1")
        XCTAssertEqual(body["message"] as? String, "hello")
    }

    @MainActor
    func testAFailedMessageIsTakenBack() async throws {
        let model = NpcsModel(client: client(), signer: FixedSigner())
        StubURLProtocol.handler = { request in
            request.url?.path == "/v2/rpc/npc_talk"
                ? (503, self.data(["code": 14, "message": "Test Character is lost in thought. Try again in a moment."]))
                : (200, self.data(Self.npcs()))
        }
        await model.refresh()
        let outcome = await model.say("hello", to: "n1")
        XCTAssertEqual(outcome, .failed)
        XCTAssertEqual(model.conversations["n1"], [])
        XCTAssertEqual(model.errorMessage, "Test Character is lost in thought. Try again in a moment.")
        XCTAssertNil(model.waitingOn)

        model.reset()
        XCTAssertTrue(model.npcs.isEmpty)
        XCTAssertTrue(model.conversations.isEmpty)
    }
}
