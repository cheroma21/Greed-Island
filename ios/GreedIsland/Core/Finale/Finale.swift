import Foundation

/// The finale as the server describes it (`finale_get`). Before it starts, the server
/// says only when: not what the event is.
struct FinaleStatus: Decodable, Equatable, Sendable {
    enum State: String, Sendable {
        case idle = "none"
        case scheduled, live, scoring, finished
    }

    struct Question: Decodable, Equatable, Sendable {
        let prompt: String
        /// In this player's own order.
        let choices: [String]
        /// The choice already sent for this question, if any.
        let answered: Int?
    }

    let state: State
    let serverDate: Date?
    let startsAt: Date?
    let questionCount: Int?
    let ordinal: Int?
    let closesAt: Date?
    let nextAt: Date?
    let question: Question?
    let won: Bool
    /// Right answers, once finished. Nil if the player didn't take part.
    let score: Int?

    private enum CodingKeys: String, CodingKey {
        case state, serverTime, startsAt, questionCount, ordinal, closesAt, nextAt, question, won, score
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        func date(_ key: CodingKeys) throws -> Date? {
            try c.decodeIfPresent(String.self, forKey: key).flatMap(ISO8601DateFormatter.serverDate)
        }
        // A state this version doesn't know is treated as no event.
        state = State(rawValue: try c.decode(String.self, forKey: .state)) ?? .idle
        serverDate = try date(.serverTime)
        startsAt = try date(.startsAt)
        questionCount = try c.decodeIfPresent(Int.self, forKey: .questionCount)
        ordinal = try c.decodeIfPresent(Int.self, forKey: .ordinal)
        closesAt = try date(.closesAt)
        nextAt = try date(.nextAt)
        question = try c.decodeIfPresent(Question.self, forKey: .question)
        won = try c.decodeIfPresent(Bool.self, forKey: .won) ?? false
        score = try c.decodeIfPresent(Int.self, forKey: .score)
    }

    /// What to show at a moment (server time). Questions close by the clock, even if the
    /// next one hasn't loaded yet.
    enum Stage: Equatable {
        case nothing
        case countdown(to: Date)
        case question(Question, ordinal: Int, closesAt: Date)
        case between(next: Date)
        /// Waiting for the server: a start, a question or the scores.
        case waiting
        case scoring
        case result
    }

    func stage(at now: Date) -> Stage {
        switch state {
        case .idle: return .nothing
        case .scoring: return .scoring
        case .finished: return .result
        case .scheduled:
            guard let startsAt, now < startsAt else { return .waiting }
            return .countdown(to: startsAt)
        case .live:
            guard let ordinal, let closesAt, let nextAt, now < nextAt else { return .waiting }
            if now >= closesAt { return .between(next: nextAt) }
            // Joined between the server's answer and the next question.
            guard let question else { return .waiting }
            return .question(question, ordinal: ordinal, closesAt: closesAt)
        }
    }

    /// Seconds until the app should ask again.
    func nextCheck(at now: Date) -> TimeInterval {
        /// Just after the moment, never in a tight loop if the clocks disagree a little.
        func soonAfter(_ date: Date?) -> TimeInterval {
            guard let wait = date?.timeIntervalSince(now), wait > 0 else { return 0.25 }
            return max(0.25, wait + 0.03)
        }
        switch state {
        case .idle, .finished: return 60
        case .scoring: return 1
        case .scheduled: return min(60, soonAfter(startsAt))
        case .live: return min(60, soonAfter(nextAt))
        }
    }

    /// How soon to retry after a failed request.
    func retryDelay(at now: Date) -> TimeInterval {
        switch state {
        case .live, .scoring: return 1
        case .scheduled: return (startsAt.map { $0.timeIntervalSince(now) < 60 } ?? false) ? 1 : 15
        case .idle, .finished: return 30
        }
    }
}

/// Follows the server's clock, so every phone shows the same time left whatever its own
/// clock says. Trusts the answer that came back quickest, for a minute.
struct ServerClock: Equatable, Sendable {
    private(set) var offset: TimeInterval = 0
    private var bestTrip: TimeInterval?
    private var measuredAt: Date?

    mutating func update(server: Date, sent: Date, received: Date) {
        let trip = max(0, received.timeIntervalSince(sent))
        if let bestTrip, let measuredAt, trip > bestTrip, abs(received.timeIntervalSince(measuredAt)) < 60 { return }
        bestTrip = trip
        measuredAt = received
        offset = server.timeIntervalSince(sent.addingTimeInterval(trip / 2))
    }

    func now(_ local: Date = Date()) -> Date { local.addingTimeInterval(offset) }
}

enum Countdown {
    /// "1:02:09", "2:09" or "0:05". Rounds up, so it reaches 0:00 exactly at the end.
    static func text(from now: Date, to end: Date) -> String {
        let left = max(0, Int(end.timeIntervalSince(now).rounded(.up)))
        let (h, m, s) = (left / 3600, left / 60 % 60, left % 60)
        return h > 0 ? String(format: "%d:%02d:%02d", h, m, s) : String(format: "%d:%02d", m, s)
    }
}

struct FinaleAnswerRequest: Encodable, Sendable {
    let ordinal: Int
    let choice: Int
}

/// The answer that counts: the first one the server received.
struct FinaleAnswerResult: Decodable, Sendable {
    let ordinal: Int
    let choice: Int
}
