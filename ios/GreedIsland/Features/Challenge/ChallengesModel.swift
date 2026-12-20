import Foundation
import Observation

/// Challenges at the player's verified location, refreshed while the map is open.
@MainActor
@Observable
final class ChallengesModel {
    private(set) var here: [ChallengeSummary] = []
    var errorMessage: String?

    @ObservationIgnored private let client: NakamaClient
    @ObservationIgnored private var loop: Task<Void, Never>?
    @ObservationIgnored private let interval: Duration

    init(client: NakamaClient, interval: Duration = .seconds(30)) {
        self.client = client
        self.interval = interval
    }

    func refresh() async {
        do {
            here = try await client.rpc("challenges_here", payload: EmptyPayload(), as: ChallengesHere.self).challenges
            errorMessage = nil
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    func start() {
        guard loop == nil else { return }
        loop = Task { [weak self] in
            while !Task.isCancelled {
                await self?.refresh()
                guard let interval = self?.interval else { return }
                try? await Task.sleep(for: interval)
            }
        }
    }

    func stop() {
        loop?.cancel()
        loop = nil
    }
}
