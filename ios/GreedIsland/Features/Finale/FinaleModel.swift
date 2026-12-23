import Foundation
import Observation

/// Follows the finale and sends the player's answers. Everything it knows comes from
/// `finale_get`, so after a lost connection or a restart it simply asks again.
@MainActor
@Observable
final class FinaleModel {
    private(set) var status: FinaleStatus?
    private(set) var clock = ServerClock()
    /// The last request failed: the screen may be out of date.
    private(set) var connectionLost = false
    /// Answers the server has confirmed, by question number.
    private(set) var answers: [Int: Int] = [:]
    /// The answer on its way.
    private(set) var sending: FinaleAnswer?
    private(set) var errorMessage: String?
    private(set) var wantsReminder: Bool
    private(set) var resultSeen = true

    struct FinaleAnswer: Equatable {
        let ordinal: Int
        let choice: Int
    }

    @ObservationIgnored private let client: NakamaClient
    @ObservationIgnored private let signer: RequestSigning
    @ObservationIgnored private let reminder: EventReminding
    @ObservationIgnored private let defaults: UserDefaults
    @ObservationIgnored private let resendDelay: Duration
    @ObservationIgnored private var loop: Task<Void, Never>?
    @ObservationIgnored private var remindedFor: Date?

    private static let reminderKey = "finale.reminder"
    private static let seenKey = "finale.resultSeen"

    init(
        client: NakamaClient,
        signer: RequestSigning,
        reminder: EventReminding = LocalEventReminder(),
        defaults: UserDefaults = .standard,
        resendDelay: Duration = .milliseconds(500)
    ) {
        self.client = client
        self.signer = signer
        self.reminder = reminder
        self.defaults = defaults
        self.resendDelay = resendDelay
        wantsReminder = defaults.bool(forKey: Self.reminderKey)
    }

    var isLive: Bool { status?.state == .live }

    /// A result this player took part in and hasn't looked at yet.
    var hasNewResult: Bool {
        guard let status, status.state == .finished else { return false }
        return !resultSeen && (status.won || status.score != nil)
    }

    func stage(at local: Date = Date()) -> FinaleStatus.Stage {
        status?.stage(at: clock.now(local)) ?? .nothing
    }

    // MARK: - Following the event

    func refresh() async {
        let sent = Date()
        do {
            let new = try await client.rpc("finale_get", payload: EmptyPayload(), as: FinaleStatus.self)
            let received = Date()
            connectionLost = false
            // Two requests can overlap when the app comes back: keep the newer answer.
            if let old = status?.serverDate, let time = new.serverDate, time < old { return }
            if let time = new.serverDate { clock.update(server: time, sent: sent, received: received) }
            await apply(new)
        } catch let error as NakamaError where error.isUnauthenticated {
            stop()
        } catch is CancellationError {
        } catch let error as URLError where error.code == .cancelled {
        } catch {
            connectionLost = true
        }
    }

    private func apply(_ new: FinaleStatus) async {
        if new.startsAt != status?.startsAt { answers = [:] }
        if new.ordinal != status?.ordinal { errorMessage = nil }
        status = new
        if let ordinal = new.ordinal, let choice = new.question?.answered { answers[ordinal] = choice }
        if new.state == .finished { resultSeen = defaults.string(forKey: Self.seenKey) == resultID }
        await updateReminder()
    }

    /// Starts following, or checks at once if already following: the app may have slept
    /// through a question.
    func start() {
        loop?.cancel()
        loop = Task { [weak self] in
            while !Task.isCancelled {
                await self?.refresh()
                guard let wait = self?.waitBeforeNextCheck(), !Task.isCancelled else { return }
                try? await Task.sleep(for: .seconds(wait))
            }
        }
    }

    private func waitBeforeNextCheck() -> TimeInterval {
        guard let status else { return 15 }
        let now = clock.now()
        return connectionLost ? status.retryDelay(at: now) : status.nextCheck(at: now)
    }

    func stop() {
        loop?.cancel()
        loop = nil
    }

    // MARK: - Answering

    /// Sends an answer, trying again while the question is open. The first one the server
    /// gets is the one that counts, so sending twice is safe.
    func answer(_ choice: Int) async {
        guard sending == nil, case let .question(question, ordinal, closesAt) = stage(),
              answers[ordinal] == nil, question.choices.indices.contains(choice) else { return }
        sending = FinaleAnswer(ordinal: ordinal, choice: choice)
        errorMessage = nil
        defer { sending = nil }
        while clock.now() < closesAt.addingTimeInterval(1.5) {
            do {
                let r = try await client.attestedRPC(
                    "finale_answer",
                    payload: FinaleAnswerRequest(ordinal: ordinal, choice: choice),
                    signer: signer,
                    // Better to try again than to wait out a dead connection.
                    timeout: 6,
                    as: FinaleAnswerResult.self
                )
                connectionLost = false
                // Signed out meanwhile: nothing to record.
                if sending != nil { answers[r.ordinal] = r.choice }
                return
            } catch let NakamaError.server(status, _, message) where status < 500 {
                show(message, for: ordinal)
                return
            } catch NakamaError.notSignedIn {
                show(NakamaError.notSignedIn.localizedDescription, for: ordinal)
                return
            } catch {
                connectionLost = true
                try? await Task.sleep(for: resendDelay)
                if Task.isCancelled || sending == nil { return }
            }
        }
        show("Your last answer didn't get through.", for: ordinal)
    }

    /// Not over a later question, where it would look like it is about that one.
    private func show(_ message: String, for ordinal: Int) {
        if status?.ordinal == ordinal { errorMessage = message }
    }

    // MARK: - Reminder and result

    /// Turns on reminders for this event. Returns false when notifications are off.
    func remindMe() async -> Bool {
        guard await reminder.allow() else { return false }
        wantsReminder = true
        defaults.set(true, forKey: Self.reminderKey)
        await updateReminder()
        return true
    }

    /// The start can move to a later evening, so reminders follow it.
    private func updateReminder() async {
        guard wantsReminder else { return }
        let start = status?.state == .scheduled ? status?.startsAt : nil
        guard start != remindedFor else { return }
        remindedFor = start
        await reminder.schedule(startsAt: start)
    }

    private var resultID: String? { status?.startsAt.map { String(Int($0.timeIntervalSince1970)) } }

    func markResultSeen() {
        guard status?.state == .finished else { return }
        resultSeen = true
        defaults.set(resultID, forKey: Self.seenKey)
    }

    func reset() {
        stop()
        if remindedFor != nil { Task { [reminder] in await reminder.schedule(startsAt: nil) } }
        remindedFor = nil
        wantsReminder = false
        defaults.removeObject(forKey: Self.reminderKey)
        defaults.removeObject(forKey: Self.seenKey)
        status = nil
        clock = ServerClock()
        connectionLost = false
        answers = [:]
        sending = nil
        errorMessage = nil
        resultSeen = true
    }
}
