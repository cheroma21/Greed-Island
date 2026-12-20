import Foundation
import Observation

/// Runs one battle screen: starts or resumes a battle, sends the player's actions and
/// shows what the server returns.
@MainActor
@Observable
final class BattleModel {
    private(set) var battleId: String?
    private(set) var state: BattleState?
    private(set) var result: BattleResult?
    /// Newest last; the server sends only the events of the latest turn.
    private(set) var log: [String] = []
    private(set) var busy = false
    var errorMessage: String?

    @ObservationIgnored private let client: NakamaClient
    @ObservationIgnored private let signer: RequestSigning
    @ObservationIgnored private let maxLog = 60

    init(client: NakamaClient, signer: RequestSigning) {
        self.client = client
        self.signer = signer
    }

    var isOver: Bool { result != nil || state?.outcome != nil }
    var canAct: Bool { !busy && !isOver && state?.yourTurn == true }

    /// Picks up a battle left open (app closed mid-fight). Returns whether there was one.
    @discardableResult
    func resume() async -> Bool {
        await perform {
            try await self.client.rpc("battle_get", payload: EmptyPayload(), as: BattleResponse.self)
        }
        return battleId != nil
    }

    func start(_ target: BattleTarget) async {
        reset()
        await perform {
            try await self.client.attestedRPC("battle_start", payload: target, signer: self.signer, as: BattleResponse.self)
        }
    }

    func act(_ action: BattleAction) async {
        guard let battleId, canAct else { return }
        await perform {
            try await self.client.attestedRPC(
                "battle_action",
                payload: BattleActionRequest(battleId: battleId, action: action),
                signer: self.signer,
                as: BattleResponse.self
            )
        }
    }

    func reset() {
        battleId = nil
        state = nil
        result = nil
        log = []
        errorMessage = nil
    }

    private func perform(_ call: @escaping () async throws -> BattleResponse) async {
        busy = true
        defer { busy = false }
        do {
            apply(try await call())
            errorMessage = nil
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    func apply(_ response: BattleResponse) {
        battleId = response.battleId
        if let battle = response.battle {
            state = battle
            log.append(contentsOf: battle.events.compactMap { $0.describe(in: battle) })
            if log.count > maxLog { log.removeFirst(log.count - maxLog) }
        }
        if let result = response.result { self.result = result }
    }
}
