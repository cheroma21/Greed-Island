import Foundation

/// The protocol between a web bundle and the app (web/challenge-sdk/src/index.ts).
/// Bundles post `{ v: 1, op, args }` to `window.webkit.messageHandlers.gi`; the app
/// replies with a JSON value or an error message.
enum BridgeRequest: Equatable {
    case info
    case submit(Submission)
    case checkIn
    case haptic(String)
    case close

    static let version = 1

    enum ParseError: Error, Equatable, LocalizedError {
        case notAMessage
        case unsupportedVersion
        case unknownOp(String)
        case badArguments(String)

        var errorDescription: String? {
            switch self {
            case .notAMessage: return "expected { v, op, args }"
            case .unsupportedVersion: return "this bundle needs a newer version of the app"
            case let .unknownOp(op): return "unknown op \(op)"
            case let .badArguments(why): return why
            }
        }
    }

    static func parse(_ body: Any) throws -> BridgeRequest {
        guard let message = body as? [String: Any], let op = message["op"] as? String else {
            throw ParseError.notAMessage
        }
        guard (message["v"] as? Int) == version else { throw ParseError.unsupportedVersion }
        let args = message["args"] as? [String: Any] ?? [:]
        switch op {
        case "info": return .info
        case "checkIn": return .checkIn
        case "close": return .close
        case "haptic": return .haptic(args["kind"] as? String ?? "light")
        case "submit":
            var s = Submission()
            if let answer = args["answer"] {
                guard let text = answer as? String, text.count <= 200 else { throw ParseError.badArguments("answer must be text") }
                s.answer = text
            }
            if let score = args["score"] {
                guard let n = score as? NSNumber, n.doubleValue.isFinite else {
                    throw ParseError.badArguments("score must be a number")
                }
                s.score = n.doubleValue
            }
            if let sequence = args["sequence"] {
                guard let list = sequence as? [Int], list.count <= 30 else {
                    throw ParseError.badArguments("sequence must be a list of whole numbers")
                }
                s.sequence = list
            }
            if let code = args["staffCode"] {
                guard let text = code as? String, text.count <= 20 else { throw ParseError.badArguments("staffCode must be text") }
                s.staffCode = text
            }
            return .submit(s)
        default:
            throw ParseError.unknownOp(op)
        }
    }
}

/// What `GI.info()` returns: the session without the bundle or its key.
struct BridgeInfo: Encodable, Equatable {
    let sessionId: String
    let title: String
    let intro: String
    let expiresAt: String
    let attemptsLeft: Int
    let steps: [String]
    let stepsDone: Int
    let grader: GraderBrief

    init(_ s: ChallengeSession) {
        sessionId = s.sessionId
        title = s.title
        intro = s.intro
        expiresAt = s.expiresAt
        attemptsLeft = s.attemptsLeft
        steps = s.steps
        stepsDone = s.stepsDone
        grader = s.grader
    }
}

/// What `GI.submit()` returns. Rewards are shown by the app, not the bundle.
struct BridgeSubmitReply: Encodable, Equatable {
    let outcome: String
    let attemptsLeft: Int
    let retryMinutes: Int?

    init(_ r: SubmitResult) {
        outcome = r.outcome
        attemptsLeft = r.attemptsLeft
        retryMinutes = r.retryMinutes
    }
}

enum BridgeReply {
    /// Turns a reply into the plain JSON object WebKit passes to JavaScript.
    static func object(_ value: some Encodable) throws -> Any {
        let data = try JSONEncoder().encode(value)
        return try JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed])
    }
}
