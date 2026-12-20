import XCTest
@testable import GreedIsland

final class InventoryTests: XCTestCase {
    private let config = ServerConfig(baseURL: URL(string: "http://game.test:7350")!, serverKey: "k")

    override func setUp() {
        super.setUp()
        StubURLProtocol.reset()
    }

    static let sample: [String: Any] = [
        "seasonId": "s1",
        "currency": 40,
        "deck": ["slots": 12, "used": 5, "frozen": false],
        "keyCards": [
            ["instanceId": "i1", "cardId": "c1", "number": 7, "tier": "mythic", "name": "Test Card 007",
             "artRef": NSNull(), "zone": "deck", "slotCost": 3, "tradeLockedUntil": NSNull()],
            ["instanceId": "i2", "cardId": "c2", "number": 60, "tier": "rare", "name": "Test Card 060",
             "artRef": NSNull(), "zone": "binder", "slotCost": 1, "tradeLockedUntil": "2027-01-02T03:04:05Z"],
        ],
        "commons": [
            ["cardId": "p1", "kind": "consumable", "name": "Test Potion", "artRef": NSNull(),
             "zone": "deck", "qty": 2, "slotCost": 1],
            ["cardId": "p1", "kind": "consumable", "name": "Test Potion", "artRef": NSNull(),
             "zone": "binder", "qty": 8, "slotCost": 1],
        ],
    ]

    private func sampleData() -> Data { try! JSONSerialization.data(withJSONObject: Self.sample) }

    func testDecodesTheServerInventory() throws {
        let inv = try JSONDecoder().decode(Inventory.self, from: sampleData())
        XCTAssertEqual(inv.deck.free, 7)
        XCTAssertEqual(inv.keyCards(in: .deck).map(\.label), ["#007"])
        XCTAssertEqual(inv.keyCards(in: .binder).first?.tradeLockedUntil, "2027-01-02T03:04:05Z")
        XCTAssertEqual(inv.commons(in: .binder).first?.qty, 8)
        XCTAssertEqual(Set(inv.commons.map(\.id)).count, 2, "a card in both zones needs distinct ids")
    }

    func testTierCountsAndDeckFit() throws {
        let inv = try JSONDecoder().decode(Inventory.self, from: sampleData())
        XCTAssertEqual(inv.tierCounts(in: .deck), [.mythic: 1, .common: 2])
        XCTAssertEqual(inv.tierCounts(in: .binder), [.rare: 1, .common: 8])
        XCTAssertTrue(inv.fitsInDeck(slotCost: 1, qty: 7))
        XCTAssertFalse(inv.fitsInDeck(slotCost: 1, qty: 8))
    }

    func testMoveEncoding() throws {
        func object(_ move: InventoryMove) throws -> [String: AnyHashable] {
            try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(move)) as? [String: AnyHashable])
        }
        XCTAssertEqual(try object(.keyCard(instanceId: "i1", to: .binder)), ["instanceId": "i1", "zone": "binder"])
        XCTAssertEqual(try object(.common(cardId: "p1", to: .deck, qty: 2)), ["cardId": "p1", "zone": "deck", "qty": 2])
    }

    @MainActor
    func testMoveSendsAnAttestedEnvelopeAndShowsTheServerResult() async throws {
        let token = makeJWT(["uid": "u1", "exp": Date().timeIntervalSince1970 + 3600])
        StubURLProtocol.handler = { _ in (200, self.sampleData()) }
        let client = NakamaClient(
            config: config,
            urlSession: StubURLProtocol.session(),
            store: InMemorySessionStore(NakamaSession(token: token, refreshToken: nil))
        )
        let model = InventoryModel(client: client, signer: FixedSigner())

        await model.move(.keyCard(instanceId: "i2", to: .deck))

        XCTAssertNil(model.errorMessage)
        XCTAssertEqual(model.inventory?.currency, 40)
        let request = try XCTUnwrap(StubURLProtocol.requests.first)
        XCTAssertEqual(request.url?.absoluteString, "http://game.test:7350/v2/rpc/inventory_move?unwrap")
        let envelope = try XCTUnwrap(JSONSerialization.jsonObject(with: XCTUnwrap(request.httpBody)) as? [String: Any])
        XCTAssertEqual(envelope["keyId"] as? String, "key-1")
        let body = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(XCTUnwrap(envelope["body"] as? String).utf8)) as? [String: Any])
        XCTAssertEqual(body["instanceId"] as? String, "i2")
        XCTAssertEqual(body["zone"] as? String, "deck")
        XCTAssertNotNil(body["ts"])
        XCTAssertNotNil(body["nonce"])
    }

    @MainActor
    func testServerRefusalIsShown() async {
        let token = makeJWT(["uid": "u1", "exp": Date().timeIntervalSince1970 + 3600])
        StubURLProtocol.handler = { _ in
            (400, try! JSONSerialization.data(withJSONObject: ["code": 9, "message": "not enough free Deck slots"]))
        }
        let client = NakamaClient(
            config: config,
            urlSession: StubURLProtocol.session(),
            store: InMemorySessionStore(NakamaSession(token: token, refreshToken: nil))
        )
        let model = InventoryModel(client: client, signer: NoSigner())
        await model.move(.common(cardId: "p1", to: .deck, qty: 50))
        XCTAssertNotNil(model.errorMessage)
        XCTAssertNil(model.inventory)
    }
}
