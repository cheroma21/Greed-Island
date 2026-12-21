import Foundation

// Server shapes for PvP challenges and the remote party card. The server checks every
// rule (in person, ghost mode, safe zones, cooldowns, daily limits); the app shows what
// it returns.

/// Deck size by tier: all a player sees of an opponent's Deck before a duel.
struct TierCounts: Decodable, Equatable, Sendable {
    let mythic: Int
    let legendary: Int
    let epic: Int
    let rare: Int
    let common: Int

    struct Line: Equatable, Sendable {
        let tier: String
        let count: Int
    }

    /// Non-zero tiers, strongest first, for display.
    var lines: [Line] {
        [
            Line(tier: "Mythic", count: mythic),
            Line(tier: "Legendary", count: legendary),
            Line(tier: "Epic", count: epic),
            Line(tier: "Rare", count: rare),
            Line(tier: "Common", count: common),
        ].filter { $0.count > 0 }
    }

    var total: Int { mythic + legendary + epic + rare + common }
}

/// `pvp_get`, `pvp_challenge` and `pvp_cancel` answer with this.
struct PvPState: Decodable, Equatable, Sendable {
    struct Fighter: Decodable, Equatable, Sendable {
        let userId: String
        let username: String
        let level: Int
        let tiers: TierCounts
    }

    struct Challenge: Decodable, Equatable, Sendable, Identifiable {
        enum Role: String, Decodable, Sendable {
            case challenger
            case challenged
        }

        let challengeId: String
        let role: Role
        let expiresAt: String
        let you: Fighter
        let opponent: Fighter

        var id: String { challengeId }
        var expiresDate: Date? { ISO8601DateFormatter().date(from: expiresAt) }
    }

    let challenge: Challenge?
    /// The caller's open battle, if any (set once a challenge is accepted).
    let battleId: String?
}

/// `remote_get`, `remote_ready` and `remote_cancel` answer with this.
struct RemoteState: Decodable, Equatable, Sendable {
    struct Friend: Decodable, Equatable, Sendable, Identifiable {
        let userId: String
        let username: String
        let level: Int
        let expiresAt: String

        var id: String { userId }
    }

    struct Offer: Decodable, Equatable, Sendable {
        let leaderId: String
        let username: String
        let expiresAt: String
    }

    /// Friends ready to join your next battle remotely.
    let ready: [Friend]
    let cardsInDeck: Int
    let usesLeft: Int
    /// Your own offer to join someone's next battle.
    let offer: Offer?

    /// Whether you can bring remote friends right now.
    var canBringFriends: Bool { !ready.isEmpty && cardsInDeck > 0 && usesLeft > 0 }

    static let empty = RemoteState(ready: [], cardsInDeck: 0, usesLeft: 0, offer: nil)
}
