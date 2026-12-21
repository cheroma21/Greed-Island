import XCTest
@testable import GreedIsland

final class TradeTests: XCTestCase {
    private let config = ServerConfig(baseURL: URL(string: "http://game.test:7350")!, serverKey: "k")

    override func setUp() {
        super.setUp()
        StubURLProtocol.reset()
    }

    private func client() -> NakamaClient {
        NakamaClient(
            config: config,
            urlSession: StubURLProtocol.session(),
            store: InMemorySessionStore(NakamaSession(
                token: makeJWT(["uid": "u1", "exp": Date().timeIntervalSince1970 + 3600]),
                refreshToken: nil
            ))
        )
    }

    static func tradeJSON(version: Int = 3, status: String = "open", meConfirmed: Bool = false) -> [String: Any] {
        [
            "trade": [
                "tradeId": "t1", "version": version, "status": status,
                "expiresAt": "2027-01-01T00:00:00Z", "together": true, "reason": NSNull(),
                "me": [
                    "offer": ["keys": [], "commons": [
                        ["cardId": "p1", "qty": 2, "name": "Test Potion", "kind": "consumable", "artRef": NSNull()],
                    ]],
                    "confirmed": meConfirmed,
                ],
                "them": [
                    "userId": "u2", "username": "test-ben", "level": 3,
                    "offer": ["keys": [
                        ["instanceId": "i1", "cardId": "c1", "number": 60, "name": "Test Card 060",
                         "tier": "rare", "artRef": NSNull()],
                    ], "commons": []],
                    "confirmed": true,
                ],
            ],
        ]
    }

    private func data(_ object: [String: Any]) -> Data { try! JSONSerialization.data(withJSONObject: object) }

    func testDecodesATrade() throws {
        let trade = try XCTUnwrap(JSONDecoder().decode(TradeState.self, from: data(Self.tradeJSON())).trade)
        XCTAssertEqual(trade.status, .open)
        XCTAssertEqual(trade.them.offer.keys.first?.label, "#060")
        XCTAssertEqual(trade.me.offer.commons.first?.qty, 2)
        XCTAssertFalse(trade.bothEmpty)
        XCTAssertNil(try JSONDecoder().decode(TradeState.self, from: Data(#"{"trade":null}"#.utf8)).trade)
    }

    func testOfferEditing() throws {
        var offer = TradeOffer()
        offer.toggleKey("i1")
        offer.toggleKey("i2")
        offer.toggleKey("i1")
        offer.setQty(3, of: "p1")
        offer.setQty(2, of: "p1")
        offer.setQty(1, of: "p2")
        offer.setQty(0, of: "p2")
        XCTAssertEqual(offer.keys, ["i2"])
        XCTAssertEqual(offer.qty(of: "p1"), 2)
        XCTAssertEqual(offer.commons.count, 1)
        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(offer)) as? [String: Any])
        XCTAssertEqual(json["keys"] as? [String], ["i2"])
        XCTAssertNil(json["currency"], "currency is never part of an offer")
    }

    func testTradeLockedKeyCards() throws {
        let card = { (until: String?) in
            Inventory.KeyCard(instanceId: "i", cardId: "c", number: 1, tier: .mythic, name: "Test",
                              artRef: nil, zone: .deck, slotCost: 1, tradeLockedUntil: until)
        }
        let now = ISO8601DateFormatter().date(from: "2027-01-01T12:00:00Z")!
        XCTAssertTrue(card("2027-01-02T00:00:00Z").isTradeLocked(now: now))
        XCTAssertFalse(card("2027-01-01T00:00:00Z").isTradeLocked(now: now))
        XCTAssertFalse(card(nil).isTradeLocked(now: now))
    }

    @MainActor
    func testOfferSendsTheVersionOnScreen() async throws {
        StubURLProtocol.handler = { _ in (200, self.data(Self.tradeJSON())) }
        let model = TradeModel(client: client(), signer: NoSigner())
        await model.open(with: "u2")
        XCTAssertEqual(model.trade?.version, 3)
        StubURLProtocol.handler = { _ in (200, self.data(Self.tradeJSON(version: 4))) }
        await model.setOffer(TradeOffer(keys: [], commons: [.init(cardId: "p1", qty: 1)]))
        XCTAssertEqual(model.trade?.version, 4)
        let request = try XCTUnwrap(StubURLProtocol.requests.last)
        XCTAssertEqual(request.url?.path, "/v2/rpc/trade_offer")
        let body = try XCTUnwrap(JSONSerialization.jsonObject(with: XCTUnwrap(request.httpBody)) as? [String: Any])
        XCTAssertEqual(body["tradeId"] as? String, "t1")
        XCTAssertEqual(body["version"] as? Int, 3)
    }

    @MainActor
    func testConfirmIsAttestedAndShowsTheResult() async throws {
        StubURLProtocol.handler = { _ in (200, self.data(Self.tradeJSON())) }
        let model = TradeModel(client: client(), signer: FixedSigner())
        await model.open(with: "u2")
        StubURLProtocol.handler = { _ in (200, self.data(Self.tradeJSON(status: "completed", meConfirmed: true))) }
        await model.confirm()
        XCTAssertNil(model.errorMessage)
        XCTAssertEqual(model.trade?.status, .completed)
        XCTAssertFalse(model.isOpen)
        let request = try XCTUnwrap(StubURLProtocol.requests.last)
        XCTAssertEqual(request.url?.path, "/v2/rpc/trade_confirm")
        let envelope = try XCTUnwrap(JSONSerialization.jsonObject(with: XCTUnwrap(request.httpBody)) as? [String: Any])
        XCTAssertEqual(envelope["keyId"] as? String, "key-1")
        let body = try XCTUnwrap(
            JSONSerialization.jsonObject(with: Data(XCTUnwrap(envelope["body"] as? String).utf8)) as? [String: Any]
        )
        XCTAssertEqual(body["version"] as? Int, 3)
    }

    @MainActor
    func testAStaleConfirmShowsWhyAndReloads() async throws {
        StubURLProtocol.handler = { _ in (200, self.data(Self.tradeJSON())) }
        let model = TradeModel(client: client(), signer: NoSigner())
        await model.open(with: "u2")
        StubURLProtocol.handler = { request in
            if request.url?.path == "/v2/rpc/trade_confirm" {
                return (409, self.data(["code": 10, "message": "the trade changed: look again"]))
            }
            return (200, self.data(Self.tradeJSON(version: 5)))
        }
        await model.confirm()
        XCTAssertEqual(model.errorMessage, "the trade changed: look again")
        XCTAssertEqual(model.trade?.version, 5, "the latest offers are shown")
    }
}
