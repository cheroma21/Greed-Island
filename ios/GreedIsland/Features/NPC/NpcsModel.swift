import Foundation
import Observation

/// AI characters around the player, refreshed while the map is open, and the
/// conversations with them. Conversations live in memory only.
@MainActor
@Observable
final class NpcsModel {
    private(set) var npcs: [Npc] = []
    private(set) var conversations: [String: [NpcLine]] = [:]
    /// The character the player is waiting on. The server takes one message at a time.
    private(set) var waitingOn: String?
    var errorMessage: String?

    /// A reply can take most of the server's own 25-second limit.
    static let talkTimeout: TimeInterval = 40

    @ObservationIgnored private let client: NakamaClient
    @ObservationIgnored private let signer: RequestSigning
    @ObservationIgnored private var loop: Task<Void, Never>?
    @ObservationIgnored private let interval: Duration
    /// Goes up on sign-out, so a late reply can't land in the next player's session.
    @ObservationIgnored private var generation = 0

    init(client: NakamaClient, signer: RequestSigning, interval: Duration = .seconds(20)) {
        self.client = client
        self.signer = signer
        self.interval = interval
    }

    func npc(_ npcId: String) -> Npc? { npcs.first { $0.npcId == npcId } }

    func refresh() async {
        let started = generation
        guard let near = try? await client.rpc("npcs_nearby", payload: EmptyPayload(), as: NpcsNearby.self),
              started == generation else { return }
        npcs = near.npcs
    }

    enum SendOutcome: Equatable { case failed, replied, gifted }

    /// Says something. On failure the line is taken back so the player can send it again.
    @discardableResult
    func say(_ text: String, to npcId: String) async -> SendOutcome {
        guard waitingOn == nil, let message = NpcTalkRequest.clean(text) else { return .failed }
        let started = generation
        errorMessage = nil
        waitingOn = npcId
        let line = NpcLine(.player, message)
        conversations[npcId, default: []].append(line)
        do {
            let r = try await client.attestedRPC(
                "npc_talk",
                payload: NpcTalkRequest(npcId: npcId, message: message),
                signer: signer,
                timeout: Self.talkTimeout,
                as: NpcTalkReply.self
            )
            guard started == generation else { return .failed }
            waitingOn = nil
            conversations[npcId, default: []].append(NpcLine(.character, r.reply, gift: r.gift))
            if let i = npcs.firstIndex(where: { $0.npcId == npcId }) { npcs[i].turnsLeft = r.turnsLeft }
            return r.gift == nil ? .replied : .gifted
        } catch {
            guard started == generation else { return .failed }
            waitingOn = nil
            conversations[npcId]?.removeAll { $0.id == line.id }
            errorMessage = error.localizedDescription
            await refresh()
            return .failed
        }
    }

    func start() {
        guard loop == nil else { return }
        loop = Task { [weak self] in
            while !Task.isCancelled {
                if self?.waitingOn == nil { await self?.refresh() }
                guard let interval = self?.interval else { return }
                try? await Task.sleep(for: interval)
            }
        }
    }

    func stop() {
        loop?.cancel()
        loop = nil
    }

    func reset() {
        stop()
        generation += 1
        npcs = []
        conversations = [:]
        waitingOn = nil
        errorMessage = nil
    }
}
