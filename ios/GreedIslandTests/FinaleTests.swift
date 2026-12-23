import XCTest
@testable import GreedIsland

private actor FakeReminder: EventReminding {
    private(set) var scheduled: [Date?] = []
    private let allowed: Bool
    init(allowed: Bool = true) { self.allowed = allowed }
    func allow() async -> Bool { allowed }
    func schedule(startsAt: Date?) async { scheduled.append(startsAt) }
}

/// The finale: countdown, live quiz and result. All content is placeholder.
final class FinaleTests: XCTestCase {
    private let config = ServerConfig(baseURL: URL(string: "http://game.test:7350")!, serverKey: "k")
    private var defaults: UserDefaults!
    private let suite = "FinaleTests"

    override func setUp() {
        super.setUp()
        StubURLProtocol.reset()
        defaults = UserDefaults(suiteName: suite)
        defaults.removePersistentDomain(forName: suite)
    }

    private func data(_ object: Any) -> Data { try! JSONSerialization.data(withJSONObject: object) }

    private func iso(_ date: Date) -> String { ISO8601DateFormatter.withFractions.string(from: date) }

    private func decode(_ object: Any) throws -> FinaleStatus {
        try JSONDecoder().decode(FinaleStatus.self, from: data(object))
    }

    @MainActor
    private func model(reminder: EventReminding = FakeReminder()) -> FinaleModel {
        let token = makeJWT(["uid": "u1", "exp": Date().timeIntervalSince1970 + 3600])
        let client = NakamaClient(
            config: config,
            urlSession: StubURLProtocol.session(),
            store: InMemorySessionStore(NakamaSession(token: token, refreshToken: nil))
        )
        return FinaleModel(
            client: client, signer: FixedSigner(), reminder: reminder,
            defaults: defaults, resendDelay: .milliseconds(5)
        )
    }

    /// Question `ordinal`, opened `ago` seconds before `now`, 30 s long with a 5 s gap.
    private func live(
        _ ordinal: Int = 3, openedAgo ago: TimeInterval = 5, now: Date = Date(), start: Date = Date(timeIntervalSince1970: 1_800_000_000),
        answered: Int? = nil
    ) -> [String: Any] {
        let opens = now.addingTimeInterval(-ago)
        return [
            "state": "live", "serverTime": iso(now), "startsAt": iso(start), "questionCount": 100, "ordinal": ordinal,
            "opensAt": iso(opens), "closesAt": iso(opens.addingTimeInterval(30)), "nextAt": iso(opens.addingTimeInterval(35)),
            "question": [
                "prompt": "Test question?", "choices": ["Test A", "Test B", "Test C"],
                "answered": answered.map { $0 as Any } ?? NSNull(),
            ] as [String: Any],
        ]
    }

    // MARK: - Reading the server's answer

    func testStagesFollowTheClock() throws {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        XCTAssertEqual(try decode(["state": "none"]).stage(at: now), .nothing)
        XCTAssertEqual(try decode(["state": "something-new"]).stage(at: now), .nothing)

        let soon = try decode(["state": "scheduled", "serverTime": iso(now), "startsAt": iso(now.addingTimeInterval(60))])
        XCTAssertEqual(soon.stage(at: now), .countdown(to: now.addingTimeInterval(60)))
        XCTAssertEqual(soon.stage(at: now.addingTimeInterval(60)), .waiting)

        let status = try decode(live(now: now))
        guard case let .question(question, ordinal, closesAt) = status.stage(at: now) else { return XCTFail("no question") }
        XCTAssertEqual(question.choices, ["Test A", "Test B", "Test C"])
        XCTAssertEqual(ordinal, 3)
        XCTAssertEqual(closesAt.timeIntervalSince(now), 25, accuracy: 0.01)
        XCTAssertEqual(status.stage(at: now.addingTimeInterval(26)), .between(next: try XCTUnwrap(status.nextAt)))
        XCTAssertEqual(status.stage(at: now.addingTimeInterval(31)), .waiting)

        XCTAssertEqual(try decode(["state": "scoring", "serverTime": iso(now), "startsAt": iso(now)]).stage(at: now), .scoring)
        let over = try decode(["state": "finished", "startsAt": iso(now), "won": false, "score": NSNull(), "questionCount": 100])
        XCTAssertEqual(over.stage(at: now), .result)
        XCTAssertNil(over.score)
    }

    func testAsksAgainRightWhenSomethingChanges() throws {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        func scheduled(in seconds: TimeInterval) throws -> FinaleStatus {
            try decode(["state": "scheduled", "startsAt": iso(now.addingTimeInterval(seconds))])
        }
        XCTAssertEqual(try scheduled(in: 7200).nextCheck(at: now), 60)
        XCTAssertEqual(try scheduled(in: 10).nextCheck(at: now), 10.03, accuracy: 0.01)
        XCTAssertEqual(try scheduled(in: -1).nextCheck(at: now), 0.25)
        XCTAssertEqual(try decode(live(now: now)).nextCheck(at: now), 30.03, accuracy: 0.01)
        XCTAssertEqual(try decode(live(now: now)).retryDelay(at: now), 1)
        XCTAssertEqual(try scheduled(in: 7200).retryDelay(at: now), 15)
        XCTAssertEqual(try scheduled(in: 30).retryDelay(at: now), 1)
    }

    func testTheServersClockIsUsedAndQuickAnswersAreTrustedMost() {
        let t = Date(timeIntervalSince1970: 1_000_000)
        var clock = ServerClock()
        clock.update(server: t.addingTimeInterval(100.1), sent: t, received: t.addingTimeInterval(0.2))
        XCTAssertEqual(clock.offset, 100, accuracy: 0.001)
        // A slow answer says less about the time.
        clock.update(server: t.addingTimeInterval(105), sent: t.addingTimeInterval(1), received: t.addingTimeInterval(5))
        XCTAssertEqual(clock.offset, 100, accuracy: 0.001)
        // But not for ever: the phone's clock may have been changed.
        clock.update(server: t.addingTimeInterval(121), sent: t.addingTimeInterval(100), received: t.addingTimeInterval(102))
        XCTAssertEqual(clock.offset, 20, accuracy: 0.001)
    }

    func testCountdownText() {
        let t = Date(timeIntervalSince1970: 0)
        XCTAssertEqual(Countdown.text(from: t, to: t.addingTimeInterval(3729)), "1:02:09")
        XCTAssertEqual(Countdown.text(from: t, to: t.addingTimeInterval(128.2)), "2:09")
        XCTAssertEqual(Countdown.text(from: t, to: t.addingTimeInterval(-3)), "0:00")
    }

    // MARK: - Answering

    @MainActor
    func testAnAnswerIsSentOnceAndSignedEvenIfThePhonesClockIsWrong() async throws {
        let model = model()
        // The phone is an hour behind the server.
        let serverNow = Date().addingTimeInterval(3600)
        StubURLProtocol.handler = { request in
            request.url?.path == "/v2/rpc/finale_answer"
                ? (200, self.data(["ordinal": 3, "choice": 1]))
                : (200, self.data(self.live(now: serverNow)))
        }
        await model.refresh()
        guard case .question = model.stage() else { return XCTFail("the question should be open") }
        await model.answer(7)
        await model.answer(1)
        await model.answer(2)
        XCTAssertEqual(model.answers, [3: 1])
        XCTAssertNil(model.sending)
        let sent = StubURLProtocol.requests.filter { $0.url?.path == "/v2/rpc/finale_answer" }
        XCTAssertEqual(sent.count, 1)
        let envelope = try XCTUnwrap(JSONSerialization.jsonObject(with: XCTUnwrap(sent[0].httpBody)) as? [String: Any])
        XCTAssertNotNil(envelope["assertion"])
        let body = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(XCTUnwrap(envelope["body"] as? String).utf8)) as? [String: Any])
        XCTAssertEqual(body["ordinal"] as? Int, 3)
        XCTAssertEqual(body["choice"] as? Int, 1)
    }

    @MainActor
    func testALostAnswerIsSentAgainAndTheServersRecordWins() async {
        let model = model()
        StubURLProtocol.handler = { _ in (200, self.data(self.live())) }
        await model.refresh()
        StubURLProtocol.reset()
        StubURLProtocol.handler = { _ in
            StubURLProtocol.requests.count < 3
                ? (503, self.data(["code": 14, "message": "unavailable"]))
                : (200, self.data(["ordinal": 3, "choice": 0]))
        }
        await model.answer(2)
        XCTAssertEqual(StubURLProtocol.requests.count, 3)
        XCTAssertEqual(model.answers, [3: 0])
        XCTAssertFalse(model.connectionLost)
    }

    @MainActor
    func testARefusedAnswerIsNotRepeated() async {
        let model = model()
        StubURLProtocol.handler = { request in
            request.url?.path == "/v2/rpc/finale_answer"
                ? (400, self.data(["code": 9, "message": "that question is closed"]))
                : (200, self.data(self.live()))
        }
        await model.refresh()
        await model.answer(1)
        XCTAssertEqual(model.errorMessage, "that question is closed")
        XCTAssertEqual(model.answers, [:])
        XCTAssertEqual(StubURLProtocol.requests.count, 2)
    }

    @MainActor
    func testRejoiningShowsTheAnswerAlreadyGivenAndClosedQuestionsTakeNone() async {
        let model = model()
        StubURLProtocol.handler = { _ in (200, self.data(self.live(answered: 2))) }
        await model.refresh()
        XCTAssertEqual(model.answers, [3: 2])
        await model.answer(0)
        StubURLProtocol.handler = { _ in (200, self.data(self.live(4, openedAgo: 32))) }
        await model.refresh()
        await model.answer(0)
        XCTAssertFalse(StubURLProtocol.requests.contains { $0.url?.path == "/v2/rpc/finale_answer" })

        StubURLProtocol.handler = { _ in (500, Data()) }
        await model.refresh()
        XCTAssertTrue(model.connectionLost)
        XCTAssertTrue(model.isLive, "a failed request keeps the event on screen")
    }

    // MARK: - Reminder and result

    @MainActor
    func testRemindersFollowTheStart() async {
        let reminder = FakeReminder()
        let model = model(reminder: reminder)
        let first = Date(timeIntervalSince1970: 4_000_000_000)
        let moved = first.addingTimeInterval(86_400)
        var start = first
        StubURLProtocol.handler = { _ in (200, self.data(["state": "scheduled", "startsAt": self.iso(start)])) }
        await model.refresh()
        let asked = await model.remindMe()
        XCTAssertTrue(asked)
        await model.refresh()
        start = moved
        await model.refresh()
        StubURLProtocol.handler = { _ in (200, self.data(self.live())) }
        await model.refresh()
        let scheduled = await reminder.scheduled
        XCTAssertEqual(scheduled, [first, moved, nil])

        let refused = self.model(reminder: FakeReminder(allowed: false))
        let allowed = await refused.remindMe()
        XCTAssertFalse(allowed)
    }

    @MainActor
    func testAResultIsNewUntilItIsSeen() async {
        func finished(score: Any) -> [String: Any] {
            ["state": "finished", "startsAt": "2027-01-01T02:00:00.000Z", "won": false, "score": score, "questionCount": 100]
        }
        StubURLProtocol.handler = { _ in (200, self.data(finished(score: 40))) }
        let first = model()
        await first.refresh()
        XCTAssertTrue(first.hasNewResult)
        first.markResultSeen()
        XCTAssertFalse(first.hasNewResult)
        let relaunched = model()
        await relaunched.refresh()
        XCTAssertFalse(relaunched.hasNewResult)

        defaults.removePersistentDomain(forName: suite)
        StubURLProtocol.handler = { _ in (200, self.data(finished(score: NSNull()))) }
        let bystander = model()
        await bystander.refresh()
        XCTAssertFalse(bystander.hasNewResult, "nothing to show someone who wasn't there")
    }
}
