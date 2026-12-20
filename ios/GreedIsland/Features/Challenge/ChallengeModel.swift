import Foundation
import Observation

/// Runs one challenge session: starts or resumes it, opens its bundle, and sends
/// check-ins and submissions for the server to grade.
@MainActor
@Observable
final class ChallengeModel {
    private(set) var session: ChallengeSession?
    /// The decrypted web bundle, held in memory only.
    private(set) var html: Data?
    /// Set once the session passed or failed.
    private(set) var finalResult: SubmitResult?
    private(set) var busy = false
    var errorMessage: String?

    @ObservationIgnored private let client: NakamaClient
    @ObservationIgnored private let signer: RequestSigning

    init(client: NakamaClient, signer: RequestSigning) {
        self.client = client
        self.signer = signer
    }

    var isOpen: Bool { session != nil }

    /// Picks up a session left open (app closed mid-challenge). Returns whether there was one.
    @discardableResult
    func resume() async -> Bool {
        do {
            let envelope = try await client.rpc("challenge_get", payload: EmptyPayload(), as: SessionEnvelope.self)
            if let s = envelope.session { open(s) }
        } catch {
            errorMessage = error.localizedDescription
        }
        return session != nil
    }

    /// Returns whether a session opened.
    @discardableResult
    func start(challengeId: String) async -> Bool {
        reset()
        busy = true
        defer { busy = false }
        do {
            let s = try await client.attestedRPC(
                "challenge_start",
                payload: ChallengeStartRequest(challengeId: challengeId),
                signer: signer,
                as: ChallengeSession.self
            )
            open(s)
        } catch {
            errorMessage = error.localizedDescription
        }
        return session != nil
    }

    private func open(_ s: ChallengeSession) {
        session = s
        finalResult = nil
        html = nil
        if s.delivery == "web" {
            guard let bundle = s.bundle else {
                errorMessage = "This challenge isn't ready yet."
                return
            }
            do {
                html = try BundleOpener.open(bundle)
            } catch {
                errorMessage = error.localizedDescription
            }
        }
    }

    func submit(_ submission: Submission) async throws -> SubmitResult {
        guard let s = session else { throw NakamaError.invalidResponse }
        busy = true
        defer { busy = false }
        let result = try await client.attestedRPC(
            "challenge_submit",
            payload: SubmitRequest(sessionId: s.sessionId, submission: submission),
            signer: signer,
            as: SubmitResult.self
        )
        session?.attemptsLeft = result.attemptsLeft
        if result.isFinal { finalResult = result }
        return result
    }

    func checkIn() async throws -> CheckInResult {
        guard let s = session else { throw NakamaError.invalidResponse }
        busy = true
        defer { busy = false }
        let result = try await client.attestedRPC(
            "challenge_checkin",
            payload: SessionRequest(sessionId: s.sessionId),
            signer: signer,
            as: CheckInResult.self
        )
        session?.stepsDone = result.stepsDone
        return result
    }

    private struct AbandonResponse: Decodable {}

    /// Gives up the session. The retry wait applies.
    func abandon() async {
        guard let s = session else { return }
        do {
            _ = try await client.attestedRPC(
                "challenge_abandon",
                payload: SessionRequest(sessionId: s.sessionId),
                signer: signer,
                as: AbandonResponse.self
            )
            reset()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    func reset() {
        session = nil
        html = nil
        finalResult = nil
        errorMessage = nil
    }
}
