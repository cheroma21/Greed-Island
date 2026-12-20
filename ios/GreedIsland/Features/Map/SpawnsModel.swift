import Foundation
import Observation

/// Monsters and lairs around the player, refreshed while the map is open. The server
/// uses its own verified copy of the player's location, so this only asks "what's near me".
@MainActor
@Observable
final class SpawnsModel {
    private(set) var world: NearbyWorld?
    var errorMessage: String?

    @ObservationIgnored private let client: NakamaClient
    @ObservationIgnored private var loop: Task<Void, Never>?
    @ObservationIgnored private let interval: Duration

    init(client: NakamaClient, interval: Duration = .seconds(20)) {
        self.client = client
        self.interval = interval
    }

    func refresh() async {
        do {
            world = try await client.rpc("spawns_nearby", payload: EmptyPayload(), as: NearbyWorld.self)
            errorMessage = nil
        } catch {
            // A stale location is normal right after launch; keep the last spawns shown.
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
