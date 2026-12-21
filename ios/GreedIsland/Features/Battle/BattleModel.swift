import Foundation
import Observation

/// Runs one battle screen: starts or resumes a battle, sends the player's actions and
/// shows what the server returns. With other people in the fight (party, remote friends,
/// a PvP opponent) it polls while they take their turns.
@MainActor
@Observable
final class BattleModel {
    private(set) var battleId: String?
    private(set) var state: BattleState?
    private(set) var result: BattleResult?
    /// Newest last; the server sends only the events of the latest turn.
    private(set) var log: [String] = []
    private(set) var busy = false
    private(set) var version: Int?
    /// When the awaited player's turn runs out (battles with more than one person).
    private(set) var turnDeadline: Date?
    /// Who else joined when this player started the battle.
    private(set) var joined: [String] = []
    var errorMessage: String?

    @ObservationIgnored private let client: NakamaClient
    @ObservationIgnored private let signer: RequestSigning
    @ObservationIgnored private let maxLog = 60
    @ObservationIgnored private var pollTask: Task<Void, Never>?

    init(client: NakamaClient, signer: RequestSigning) {
        self.client = client
        self.signer = signer
    }

    var isOver: Bool { result != nil || state?.outcome != nil }
    var canAct: Bool { !busy && !isOver && state?.yourTurn == true }
    /// Someone else is taking their turn.
    var isWaiting: Bool { battleId != nil && !isOver && state != nil && state?.yourTurn != true }

    /// Picks up a battle left open (app closed mid-fight, or someone pulled this player
    /// into theirs). Returns whether there was one.
    @discardableResult
    func resume() async -> Bool {
        await perform {
            try await self.client.rpc("battle_get", payload: BattleGetRequest(battleId: nil), as: BattleResponse.self)
        }
        return battleId != nil
    }

    func start(_ target: BattleTarget, withParty: Bool = false, remote: [String] = []) async {
        reset()
        let request = BattleStart(target: target, withParty: withParty, remote: remote)
        await perform {
            try await self.client.attestedRPC("battle_start", payload: request, signer: self.signer, as: BattleResponse.self)
        }
    }

    /// Shows a battle another call started (accepting a PvP challenge).
    func show(_ response: BattleResponse) {
        reset()
        apply(response)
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

    /// Reloads this battle (including its result if it just ended on someone else's turn).
    func refresh() async {
        guard let battleId else { return }
        do {
            apply(try await client.rpc("battle_get", payload: BattleGetRequest(battleId: battleId), as: BattleResponse.self))
        } catch {
            // A missed poll is retried on the next tick.
        }
    }

    /// Polls while others take their turns. Stops by itself once the battle is over.
    func startPolling(every seconds: Double = 2) {
        stopPolling()
        pollTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(seconds))
                guard let self, !Task.isCancelled else { return }
                if self.isOver { return }
                if self.isWaiting { await self.refresh() }
            }
        }
    }

    func stopPolling() {
        pollTask?.cancel()
        pollTask = nil
    }

    func reset() {
        stopPolling()
        battleId = nil
        state = nil
        result = nil
        log = []
        version = nil
        turnDeadline = nil
        joined = []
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
        let sameBattle = response.battleId != nil && response.battleId == battleId
        // An older answer (a slow poll overtaken by an action) changes nothing.
        if sameBattle, let new = response.version, let old = version, new < old { return }
        // The same version again (a poll with nothing new) adds nothing to the log.
        let news = !sameBattle || response.version == nil || response.version != version
        battleId = response.battleId
        version = response.version
        turnDeadline = response.turnDeadline.flatMap { ISO8601DateFormatter().date(from: $0) }
        if let joined = response.joined { self.joined = joined }
        if let battle = response.battle {
            state = battle
            if news {
                log.append(contentsOf: battle.events.compactMap { $0.describe(in: battle) })
                if log.count > maxLog { log.removeFirst(log.count - maxLog) }
            }
        }
        if let result = response.result { self.result = result }
    }
}
