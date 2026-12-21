import Foundation
import Observation

/// PvP challenges and remote-join offers. Issuing or accepting a challenge is attested;
/// accepting hands the new battle to the BattleModel. While the map is up it watches for
/// challenges and for a battle someone pulled this player into (party or remote join).
@MainActor
@Observable
final class DuelModel {
    private(set) var pvp = PvPState(challenge: nil, battleId: nil)
    private(set) var remote = RemoteState.empty
    private(set) var busy = false
    var errorMessage: String?

    @ObservationIgnored private let client: NakamaClient
    @ObservationIgnored private let signer: RequestSigning
    @ObservationIgnored private var watcher: Task<Void, Never>?

    init(client: NakamaClient, signer: RequestSigning) {
        self.client = client
        self.signer = signer
    }

    var challenge: PvPState.Challenge? { pvp.challenge }

    func refresh() async {
        if let state = try? await client.rpc("pvp_get", payload: EmptyPayload(), as: PvPState.self) { pvp = state }
        if let state = try? await client.rpc("remote_get", payload: EmptyPayload(), as: RemoteState.self) { remote = state }
    }

    /// Challenges a player standing with you. Freezes both Decks until answered.
    func challenge(_ userId: String) async {
        await perform {
            self.pvp = try await self.client.attestedRPC("pvp_challenge", payload: ["userId": userId], signer: self.signer, as: PvPState.self)
        }
    }

    /// Accepts the pending challenge; returns the battle to show.
    func accept() async -> BattleResponse? {
        guard let c = pvp.challenge, c.role == .challenged else { return nil }
        var response: BattleResponse?
        await perform {
            response = try await self.client.attestedRPC(
                "pvp_accept",
                payload: ["challengeId": c.challengeId],
                signer: self.signer,
                as: BattleResponse.self
            )
            self.pvp = PvPState(challenge: nil, battleId: response?.battleId)
        }
        return response
    }

    /// Declines (challenged) or withdraws (challenger) the pending challenge.
    func cancel() async {
        guard let c = pvp.challenge else { return }
        await perform {
            self.pvp = try await self.client.rpc("pvp_cancel", payload: ["challengeId": c.challengeId], as: PvPState.self)
        }
    }

    /// Offers to join a friend's next battle remotely.
    func offerToJoin(_ leaderId: String) async {
        await perform {
            self.remote = try await self.client.rpc("remote_ready", payload: ["leaderId": leaderId], as: RemoteState.self)
        }
    }

    func withdrawOffer() async {
        await perform {
            self.remote = try await self.client.rpc("remote_cancel", payload: EmptyPayload(), as: RemoteState.self)
        }
    }

    /// While the map is up: refreshes challenges and offers, and calls `onBattle` when
    /// this player turns out to be in a battle they didn't start here.
    func startWatching(every period: Duration = .seconds(5), onBattle: @escaping @MainActor () async -> Void) {
        guard watcher == nil else { return }
        watcher = Task { [weak self] in
            while !Task.isCancelled {
                guard let self else { return }
                await self.refresh()
                if self.pvp.battleId != nil { await onBattle() }
                try? await Task.sleep(for: period)
            }
        }
    }

    func stopWatching() {
        watcher?.cancel()
        watcher = nil
    }

    func reset() {
        stopWatching()
        pvp = PvPState(challenge: nil, battleId: nil)
        remote = .empty
        errorMessage = nil
    }

    private func perform(_ action: () async throws -> Void) async {
        busy = true
        defer { busy = false }
        do {
            errorMessage = nil
            try await action()
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}
