import Foundation

// Server shapes for challenges. The server grades every submission and grants every
// reward; the app runs the challenge UI and reports what the player entered.

/// `challenges_here`: challenges startable from the player's verified location.
/// Locations are never sent; a challenge appears only when the player is at it.
struct ChallengesHere: Decodable, Equatable, Sendable {
    let challenges: [ChallengeSummary]
}

struct ChallengeSummary: Decodable, Equatable, Sendable, Identifiable {
    let challengeId: String
    let title: String
    let intro: String
    let delivery: String
    let groupMin: Int
    /// Number of chain check-in points.
    let steps: Int
    let daylightOnly: Bool
    let completed: Bool
    let canStart: Bool
    /// Why it can't start right now, worded for the player.
    let reason: String?

    var id: String { challengeId }
}

/// What the server tells the app about how a submission will be graded.
struct GraderBrief: Codable, Equatable, Sendable {
    let kind: String
    var min: Double?
    var symbols: Int?
    /// For `sequence`: what the player must repeat (generated per session).
    var sequence: [Int]?
    /// Hosted by a partner: every submission also needs the code their staff show.
    var staffCode: Bool?

    var needsStaffCode: Bool { staffCode == true || kind == "staff" }
}

/// An encrypted web bundle with the key released for this session.
struct EncryptedBundle: Decodable, Equatable, Sendable {
    let ciphertext: String
    let nonce: String
    let key: String
    let sha256: String
    let size: Int
}

/// Settings for a native module. Each module reads the fields it knows.
struct NativeConfig: Decodable, Equatable, Sendable {
    var showMillis: Int?
    var theme: String?
}

/// An open challenge session (`challenge_start`, `challenge_get`).
struct ChallengeSession: Decodable, Equatable, Sendable {
    let sessionId: String
    let challengeId: String
    let title: String
    let intro: String
    let expiresAt: String
    var attemptsLeft: Int
    let steps: [String]
    var stepsDone: Int
    let grader: GraderBrief
    let delivery: String
    let bundle: EncryptedBundle?
    let nativeModule: String?
    let nativeConfig: NativeConfig?

    var expiresDate: Date? { ISO8601DateFormatter.serverDate(expiresAt) }
    var nextStep: String? { stepsDone < steps.count ? steps[stepsDone] : nil }
}

struct SessionEnvelope: Decodable, Sendable {
    let session: ChallengeSession?
}

struct ChallengeStartRequest: Encodable, Sendable {
    let challengeId: String
}

struct SessionRequest: Encodable, Sendable {
    let sessionId: String
}

/// What the player entered. Only the field the grader uses is read, plus the staff code
/// for a partner-hosted challenge.
struct Submission: Codable, Equatable, Sendable {
    var answer: String?
    var score: Double?
    var sequence: [Int]?
    var staffCode: String?
}

/// The code on a partner's Partner Portal screen.
enum StaffCode {
    static let length = 6

    /// Keeps the digits typed, up to a full code.
    static func clean(_ text: String) -> String {
        String(text.filter { $0.isASCII && $0.isNumber }.prefix(length))
    }
}

struct SubmitRequest: Encodable, Sendable {
    let sessionId: String
    let submission: Submission
}

struct ChallengeRewards: Decodable, Equatable, Sendable {
    struct Loot: Decodable, Equatable, Sendable {
        let cardId: String
        let name: String
        let qty: Int
    }

    struct KeyCard: Decodable, Equatable, Sendable {
        let cardId: String
        let number: Int
        let name: String
        let tier: String

        var label: String { String(format: "#%03d", number) }
    }

    let xp: Int
    let level: Int
    let levelUp: Bool
    let currency: Int
    let loot: [Loot]
    let keyCard: KeyCard?
    /// The Key card ran out while the player was solving. The completion still counts.
    let soldOut: Bool
}

struct SubmitResult: Decodable, Equatable, Sendable {
    /// passed, wrong, failed, too_fast, steps_missing or staff_code.
    let outcome: String
    let attemptsLeft: Int
    let retryMinutes: Int?
    let rewards: ChallengeRewards?

    var isFinal: Bool { outcome == "passed" || outcome == "failed" }

    /// What to tell the player when they can try again, or nil once it's over.
    var hint: String? {
        let left = "\(attemptsLeft) \(attemptsLeft == 1 ? "attempt" : "attempts") left."
        switch outcome {
        case "wrong": return "Not quite. \(left)"
        case "staff_code": return "That staff code didn't work. Ask for the current one. \(left)"
        case "steps_missing": return "Check in at every step first."
        case "too_fast": return "Take your time, then try again."
        default: return nil
        }
    }
}

struct CheckInResult: Codable, Equatable, Sendable {
    let stepsDone: Int
    let totalSteps: Int
    let checkedIn: String
}

extension ISO8601DateFormatter {
    nonisolated(unsafe) static let withFractions: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()

    /// Reads a server timestamp, with or without fractions of a second.
    static func serverDate(_ text: String) -> Date? {
        withFractions.date(from: text) ?? ISO8601DateFormatter().date(from: text)
    }
}
