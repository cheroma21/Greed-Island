import XCTest
@testable import GreedIsland

final class DuelTests: XCTestCase {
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

    private func data(_ object: Any) -> Data { try! JSONSerialization.data(withJSONObject: object) }

    static func fighter(_ id: String, _ name: String, mythic: Int = 0, common: Int = 0) -> [String: Any] {
        [
            "userId": id, "username": name, "level": 4,
            "tiers": ["mythic": mythic, "legendary": 0, "epic": 0, "rare": 0, "common": common],
        ]
    }

    static let pending: [String: Any] = [
        "challenge": [
            "challengeId": "ch1", "role": "challenged", "expiresAt": "2027-01-01T00:03:00Z",
            "you": fighter("u1", "test-ana", common: 2),
            "opponent": fighter("u2", "test-ben", mythic: 1, common: 3),
        ],
        "battleId": NSNull(),
    ]

    /// A PvP battle where it's the opponent's turn.
    static func duelBattle(version: Int, events: [[String: Any]] = []) -> [String: Any] {
        var battle = BattleTests.battle(events: events)
        battle["mode"] = "pvp"
        battle["awaiting"] = "p:u2"
        battle["yourTurn"] = false
        battle["canFlee"] = false
        battle["combatants"] = [
            BattleTests.combatant("p:u1", side: "players", name: "test-ana", hp: 40, you: true),
            BattleTests.combatant("p:u2", side: "monsters", name: "test-ben", hp: 30),
        ]
        return [
            "battleId": "b9", "version": version, "turnDeadline": "2027-01-01T00:00:45Z",
            "battle": battle, "result": NSNull(),
        ]
    }

    func testDecodesAChallengeWithTierCountsOnly() throws {
        let state = try JSONDecoder().decode(PvPState.self, from: data(Self.pending))
        let c = try XCTUnwrap(state.challenge)
        XCTAssertEqual(c.role, .challenged)
        XCTAssertEqual(c.opponent.tiers.lines.map { $0.tier }, ["Mythic", "Common"])
        XCTAssertEqual(c.opponent.tiers.total, 4)
        XCTAssertNotNil(c.expiresDate)
    }

    func testEncodesPartyAndRemoteFriendsOnBattleStart() throws {
        func object(_ value: some Encodable) throws -> [String: AnyHashable] {
            try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(value)) as? [String: AnyHashable])
        }
        XCTAssertEqual(try object(BattleStart(target: .lair("l1"))), ["lairId": "l1"])
        XCTAssertEqual(
            try object(BattleStart(target: .spawn("s1"), withParty: true, remote: ["f1"])),
            ["spawnId": "s1", "withParty": true, "remote": ["f1"]]
        )
    }

    func testDecodesWhatChangedHandsInAPvPResult() throws {
        let result = try JSONDecoder().decode(BattleResult.self, from: data([
            "outcome": "defeat", "xp": 0, "level": 4, "levelUp": false, "currency": 0, "loot": [],
            "keyCard": NSNull(), "spent": [], "lost": ["name": "Test Blade"], "won": NSNull(),
        ]))
        XCTAssertEqual(result.lostItem?.name, "Test Blade")
        XCTAssertNil(result.wonItem)
        XCTAssertFalse(result.won)
        XCTAssertEqual(BattleEvent.outcomeTitle("draw"), "A draw.")
    }

    func testRemoteFriendsNeedACardAndUsesLeft() {
        let friend = RemoteState.Friend(userId: "f1", username: "test-cal", level: 2, expiresAt: "2027-01-01T00:10:00Z")
        XCTAssertTrue(RemoteState(ready: [friend], cardsInDeck: 1, usesLeft: 3, offer: nil).canBringFriends)
        XCTAssertFalse(RemoteState(ready: [friend], cardsInDeck: 0, usesLeft: 3, offer: nil).canBringFriends)
        XCTAssertFalse(RemoteState(ready: [friend], cardsInDeck: 1, usesLeft: 0, offer: nil).canBringFriends)
        XCTAssertFalse(RemoteState.empty.canBringFriends)
    }

    @MainActor
    func testAcceptingSendsAnAttestedRequestAndOpensTheDuel() async throws {
        let model = DuelModel(client: client(), signer: FixedSigner())
        StubURLProtocol.handler = { request in
            if request.url?.path.hasSuffix("pvp_get") == true { return (200, self.data(Self.pending)) }
            if request.url?.path.hasSuffix("remote_get") == true {
                return (200, self.data(["ready": [], "cardsInDeck": 0, "usesLeft": 3, "offer": NSNull()]))
            }
            return (200, self.data(Self.duelBattle(version: 1)))
        }
        await model.refresh()
        XCTAssertEqual(model.challenge?.opponent.username, "test-ben")

        let accepted = await model.accept()
        let response = try XCTUnwrap(accepted)
        XCTAssertNil(model.errorMessage)
        XCTAssertNil(model.challenge, "an accepted challenge is no longer pending")
        let request = try XCTUnwrap(StubURLProtocol.requests.last)
        XCTAssertEqual(request.url?.absoluteString, "http://game.test:7350/v2/rpc/pvp_accept?unwrap")
        let envelope = try XCTUnwrap(JSONSerialization.jsonObject(with: XCTUnwrap(request.httpBody)) as? [String: Any])
        XCTAssertEqual(envelope["keyId"] as? String, "key-1")

        let battle = BattleModel(client: client(), signer: FixedSigner())
        battle.show(response)
        XCTAssertEqual(battle.state?.isPvP, true)
        XCTAssertTrue(battle.isWaiting)
        XCTAssertFalse(battle.canAct)
        XCTAssertEqual(battle.state?.waitingOn, "test-ben")
        XCTAssertNotNil(battle.turnDeadline)
    }

    @MainActor
    func testPollingAddsEachTurnToTheLogOnceAndIgnoresStaleAnswers() throws {
        let model = BattleModel(client: client(), signer: FixedSigner())
        let attack: [[String: Any]] = [
            ["type": "attack", "actor": "p:u2", "target": "p:u1"],
        ]
        func response(_ version: Int) throws -> BattleResponse {
            try JSONDecoder().decode(BattleResponse.self, from: data(Self.duelBattle(version: version, events: attack)))
        }
        model.apply(try response(2))
        XCTAssertEqual(model.log, ["test-ben attacks You."])
        model.apply(try response(2))
        XCTAssertEqual(model.log.count, 1, "the same version adds nothing")
        model.apply(try response(1))
        XCTAssertEqual(model.version, 2, "an older answer is ignored")
        model.apply(try response(3))
        XCTAssertEqual(model.log.count, 2)
    }
}
