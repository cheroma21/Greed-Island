import XCTest
@testable import GreedIsland

final class BattleTests: XCTestCase {
    private let config = ServerConfig(baseURL: URL(string: "http://game.test:7350")!, serverKey: "k")

    override func setUp() {
        super.setUp()
        StubURLProtocol.reset()
    }

    static func combatant(_ id: String, side: String, name: String, hp: Int, you: Bool = false) -> [String: Any] {
        [
            "id": id, "side": side, "name": name, "level": 2, "hp": hp, "maxHp": 50, "mp": 5, "maxMp": 20,
            "statuses": [["type": "atk_down", "turns": 2]], "defending": false, "shield": 0,
            "alive": hp > 0, "fled": false, "you": you,
        ]
    }

    static func battle(events: [[String: Any]], outcome: Any = NSNull()) -> [String: Any] {
        [
            "round": 3, "awaiting": "p:u1", "yourTurn": true, "outcome": outcome, "canFlee": true,
            "combatants": [
                combatant("p:u1", side: "players", name: "tester", hp: 40, you: true),
                combatant("m1", side: "monsters", name: "Test Monster", hp: 0),
            ],
            "yourCards": [[
                "ref": "c1", "cardId": "c1", "name": "Test Potion", "kind": "consumable", "tier": "common",
                "qty": 2, "key": false, "mpCost": 0, "target": "self", "spentOnUse": true,
            ]],
            "events": events,
        ]
    }

    static let victory: [String: Any] = [
        "battleId": "b1",
        "battle": battle(events: [
            ["type": "turn", "actor": "p:u1"],
            ["type": "attack", "actor": "p:u1", "target": "m1"],
            ["type": "damage", "source": "p:u1", "target": "m1", "amount": 17, "crit": true, "absorbed": 0],
            ["type": "ko", "target": "m1"],
            ["type": "end", "outcome": "victory"],
        ], outcome: "victory"),
        "result": [
            "outcome": "victory", "xp": 40, "level": 3, "levelUp": true, "currency": 3,
            "loot": [["cardId": "c1", "name": "Test Potion", "qty": 2]],
            "keyCard": ["cardId": "k1", "number": 61, "name": "Test Card 061"],
            "spent": [],
        ],
    ]

    private func data(_ object: Any) -> Data { try! JSONSerialization.data(withJSONObject: object) }

    func testDecodesABattleAndItsResult() throws {
        let response = try JSONDecoder().decode(BattleResponse.self, from: data(Self.victory))
        let state = try XCTUnwrap(response.battle)
        XCTAssertEqual(state.you?.name, "tester")
        XCTAssertTrue(state.enemies.isEmpty, "a knocked-out monster is not a target")
        XCTAssertEqual(state.yourCards.first?.needsEnemyTarget, false)
        XCTAssertEqual(response.result?.keyCard?.label, "#061")
        XCTAssertTrue(response.result?.won == true)
    }

    func testDescribesEventsForTheLog() throws {
        let state = try XCTUnwrap(JSONDecoder().decode(BattleResponse.self, from: data(Self.victory)).battle)
        XCTAssertEqual(
            state.events.compactMap { $0.describe(in: state) },
            [
                "You attack Test Monster.",
                "Test Monster takes 17 damage, critical!",
                "Test Monster is knocked out.",
                "Victory!",
            ]
        )
        XCTAssertEqual(BattleEvent.statusName("atk_down"), "ATK down")
        var hit = BattleEvent(type: "damage")
        hit.target = "p:u1"
        hit.amount = 4
        XCTAssertEqual(hit.describe(in: state), "You take 4 damage.")
        var expire = BattleEvent(type: "expire")
        expire.target = "m1"
        expire.status = "poison"
        XCTAssertEqual(expire.describe(in: state), "Test Monster's poison wears off.")
    }

    func testEncodesActionsAndTargets() throws {
        func object(_ value: some Encodable) throws -> [String: AnyHashable] {
            try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(value)) as? [String: AnyHashable])
        }
        XCTAssertEqual(try object(BattleAction.attack(target: nil)), ["type": "attack"])
        XCTAssertEqual(try object(BattleAction.card(ref: "c1", target: "m1")), ["type": "card", "ref": "c1", "target": "m1"])
        XCTAssertEqual(try object(BattleAction.flee), ["type": "flee"])
        XCTAssertEqual(try object(BattleTarget.spawn("1.abc.0")), ["spawnId": "1.abc.0"])
        XCTAssertEqual(try object(BattleTarget.lair("l1")), ["lairId": "l1"])
    }

    func testDecodesNearbySpawns() throws {
        let world = try JSONDecoder().decode(NearbyWorld.self, from: data([
            "spawns": [["spawnId": "1.abc.0", "name": "Test Monster", "level": 1, "rank": "normal",
                        "artRef": NSNull(), "lat": 30.45, "lng": -91.18, "distanceM": 42.5, "inRange": true]],
            "lairs": [["lairId": "l1", "name": "Test Lair", "monsterName": "Test Boss", "level": 5, "rank": "boss",
                       "lat": 30.45, "lng": -91.18, "distanceM": 150, "inRange": false,
                       "availableAt": "2027-01-01T00:00:00Z"]],
            "engageMeters": 60,
        ]))
        XCTAssertEqual(world.spawns.first?.id, "1.abc.0")
        XCTAssertNotNil(world.lairs.first?.availableAt)
    }

    @MainActor
    func testActSendsAnAttestedActionAndShowsTheResult() async throws {
        let token = makeJWT(["uid": "u1", "exp": Date().timeIntervalSince1970 + 3600])
        let client = NakamaClient(
            config: config,
            urlSession: StubURLProtocol.session(),
            store: InMemorySessionStore(NakamaSession(token: token, refreshToken: nil))
        )
        let model = BattleModel(client: client, signer: FixedSigner())
        var started = Self.victory
        started["battle"] = Self.battle(events: [["type": "round", "round": 1]])
        started["result"] = NSNull()
        model.apply(try JSONDecoder().decode(BattleResponse.self, from: data(started)))
        XCTAssertTrue(model.canAct)

        StubURLProtocol.handler = { _ in (200, self.data(Self.victory)) }
        await model.act(.attack(target: nil))

        XCTAssertNil(model.errorMessage)
        XCTAssertTrue(model.isOver)
        XCTAssertFalse(model.canAct)
        XCTAssertEqual(model.result?.xp, 40)
        XCTAssertEqual(model.log.last, "Victory!")
        let request = try XCTUnwrap(StubURLProtocol.requests.first)
        XCTAssertEqual(request.url?.absoluteString, "http://game.test:7350/v2/rpc/battle_action?unwrap")
        let envelope = try XCTUnwrap(JSONSerialization.jsonObject(with: XCTUnwrap(request.httpBody)) as? [String: Any])
        let body = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(XCTUnwrap(envelope["body"] as? String).utf8)) as? [String: Any])
        XCTAssertEqual(body["battleId"] as? String, "b1")
        XCTAssertEqual((body["action"] as? [String: Any])?["type"] as? String, "attack")
    }
}
