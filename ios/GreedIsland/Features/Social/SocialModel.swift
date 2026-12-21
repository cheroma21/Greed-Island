import Foundation
import Observation

/// Other players: who is next to you (Bluetooth), friends and their positions, activity
/// heat on the map, ghost mode, blocking and reporting. The server filters out ghosts and
/// blocked players; this model only shows what it returns.
@MainActor
@Observable
final class SocialModel {
    private(set) var nearby: [NearbyPlayer] = []
    private(set) var friends: [Friend] = []
    private(set) var positions: [FriendPosition] = []
    private(set) var heat: HeatZones?
    private(set) var ghost = false
    private(set) var party: Party?
    private(set) var partyInvites: [PartyInvite] = []
    private(set) var userId: String?
    var errorMessage: String?
    var notice: String?

    let proximity: ProximityService

    @ObservationIgnored private let client: NakamaClient
    @ObservationIgnored private let signer: RequestSigning
    @ObservationIgnored private var loop: Task<Void, Never>?
    @ObservationIgnored private let interval: Duration
    @ObservationIgnored private var ticks = 0

    init(client: NakamaClient, signer: RequestSigning, interval: Duration = .seconds(20)) {
        self.client = client
        self.signer = signer
        self.interval = interval
        self.proximity = ProximityService(client: client, signer: signer)
    }

    var acceptedFriends: [Friend] { friends.filter { $0.state == .friend } }
    var requests: [Friend] { friends.filter { $0.state == .invitedYou } }
    var invited: [Friend] { friends.filter { $0.state == .invited } }
    var blocked: [Friend] { friends.filter { $0.state == .blocked } }

    var isLeader: Bool { party != nil && party?.leaderId == userId }
    /// Anyone can start a party by inviting; inside one only the leader invites.
    var canInvite: Bool { party.map { isLeader && !$0.isFull } ?? true }

    /// Set from the account on launch, so the toggle shows the server's value.
    func applyAccount(userId: String, ghost: Bool) {
        self.userId = userId
        self.ghost = ghost
    }

    // MARK: Loop

    func start() {
        proximity.start()
        guard loop == nil else { return }
        loop = Task { [weak self] in
            while !Task.isCancelled {
                await self?.tick()
                guard let interval = self?.interval else { return }
                try? await Task.sleep(for: interval)
            }
        }
    }

    func stop() {
        loop?.cancel()
        loop = nil
        proximity.stop()
    }

    func reset() {
        stop()
        proximity.resetToken()
        nearby = []
        friends = []
        positions = []
        heat = nil
        ghost = false
        party = nil
        partyInvites = []
        userId = nil
        errorMessage = nil
        notice = nil
        ticks = 0
    }

    /// Every tick: rotate the code if due and report sightings. Map layers every third tick.
    func tick() async {
        await proximity.refreshTokenIfNeeded()
        if let list = await proximity.report() {
            nearby = list
        } else {
            await refreshNearby()
        }
        await refreshParty()
        if ticks % 3 == 0 { await refreshMapLayers() }
        ticks += 1
    }

    // MARK: Reads

    func refreshNearby() async {
        do {
            nearby = try await client.rpc("nearby", payload: EmptyPayload(), as: NearbyResponse.self).nearby
        } catch {
            // Keep the last list; a stale location right after launch is normal.
        }
    }

    func refreshMapLayers() async {
        if let p = try? await client.rpc("friends_positions", payload: EmptyPayload(), as: FriendPositionsResponse.self) {
            positions = p.friends
        }
        if let h = try? await client.rpc("heat_zones", payload: EmptyPayload(), as: HeatZones.self) {
            heat = h
        }
    }

    func refreshFriends() async {
        await perform {
            self.friends = try await self.client.rest("GET", path: "/v2/friend", as: FriendList.self).friends ?? []
        }
    }

    // MARK: Parties

    func refreshParty() async {
        if let state = try? await client.rpc("party_get", payload: EmptyPayload(), as: PartyState.self) {
            apply(state)
        }
    }

    /// Invites a player proven next to you; starts a party with you as leader if needed.
    func invite(userId: String) async {
        await partyCall("party_invite", ["userId": userId])
        if errorMessage == nil { notice = "Invitation sent." }
    }

    func join(partyId: String) async {
        await partyCall("party_join", ["partyId": partyId])
    }

    func decline(partyId: String) async {
        await partyCall("party_decline", ["partyId": partyId])
    }

    func leaveParty() async {
        await partyCall("party_leave", [String: String]())
    }

    /// The leader removes a member or cancels an invitation.
    func kick(userId: String) async {
        await partyCall("party_kick", ["userId": userId])
    }

    private func partyCall(_ id: String, _ payload: [String: String]) async {
        await perform {
            self.apply(try await self.client.rpc(id, payload: payload, as: PartyState.self))
        }
    }

    private func apply(_ state: PartyState) {
        party = state.party
        partyInvites = state.invites
    }

    // MARK: Friends (Nakama's own API)

    /// Sends a request, or accepts one that was sent to you.
    func addFriend(userId: String) async {
        await friendCall("POST", path: "/v2/friend", ids: userId)
    }

    func addFriend(username: String) async {
        let name = username.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty else { return }
        await perform {
            _ = try await self.client.restData("POST", path: "/v2/friend", query: [URLQueryItem(name: "usernames", value: name)])
            self.friends = try await self.client.rest("GET", path: "/v2/friend", as: FriendList.self).friends ?? []
            self.notice = "Friend request sent to \(name)."
        }
    }

    /// Removes a friend, declines or cancels a request, or unblocks.
    func removeFriend(userId: String) async {
        await friendCall("DELETE", path: "/v2/friend", ids: userId)
    }

    func block(userId: String) async {
        await friendCall("POST", path: "/v2/friend/block", ids: userId)
        nearby.removeAll { $0.userId == userId }
        positions.removeAll { $0.userId == userId }
    }

    private func friendCall(_ method: String, path: String, ids: String) async {
        await perform {
            _ = try await self.client.restData(method, path: path, query: [URLQueryItem(name: "ids", value: ids)])
            self.friends = try await self.client.rest("GET", path: "/v2/friend", as: FriendList.self).friends ?? []
            await self.refreshNearby()
        }
    }

    // MARK: Ghost and reports

    private struct GhostResponse: Decodable { let ghost: Bool }
    private struct ReportResponse: Decodable { let reported: Bool }
    private struct ReportPayload: Encodable {
        let userId: String
        let reason: ReportReason
        let note: String?
    }

    func setGhost(_ on: Bool) async {
        await perform {
            self.ghost = try await self.client.rpc("ghost_set", payload: ["ghost": on], as: GhostResponse.self).ghost
            // Going ghost silences the radio; coming back fetches a fresh code.
            self.proximity.resetToken()
            await self.proximity.refreshTokenIfNeeded()
        }
    }

    func report(userId: String, reason: ReportReason, note: String) async -> Bool {
        let trimmed = note.trimmingCharacters(in: .whitespacesAndNewlines)
        var ok = false
        await perform {
            _ = try await self.client.rpc(
                "report_player",
                payload: ReportPayload(userId: userId, reason: reason, note: trimmed.isEmpty ? nil : trimmed),
                as: ReportResponse.self
            )
            self.notice = "Thanks. A moderator will look at your report."
            ok = true
        }
        return ok
    }

    private func perform(_ action: () async throws -> Void) async {
        do {
            errorMessage = nil
            try await action()
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}
