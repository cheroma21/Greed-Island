import Foundation

// Server shapes for AI characters. What a character knows never reaches the app; it only
// sees replies.

/// `npcs_nearby`: characters within sight of the player's verified location.
struct NpcsNearby: Decodable, Equatable, Sendable {
    let npcs: [Npc]
}

struct Npc: Decodable, Equatable, Sendable, Identifiable {
    let npcId: String
    let name: String
    let greeting: String
    let lat: Double
    let lng: Double
    let inRange: Bool
    /// Messages the player may still send this character today.
    var turnsLeft: Int

    var id: String { npcId }
}

struct NpcGift: Decodable, Equatable, Sendable {
    let cardId: String
    let name: String
    let qty: Int
}

/// `npc_talk` body.
struct NpcTalkRequest: Encodable, Equatable, Sendable {
    let npcId: String
    let message: String

    /// The server's limit, counted the way JavaScript counts (UTF-16 units).
    static let maxLength = 300

    /// What will be sent, or nil if it is empty or too long.
    static func clean(_ text: String) -> String? {
        let s = text.trimmingCharacters(in: .whitespacesAndNewlines)
        return s.isEmpty || s.utf16.count > maxLength ? nil : s
    }
}

struct NpcTalkReply: Decodable, Equatable, Sendable {
    let reply: String
    let gift: NpcGift?
    let turnsLeft: Int
}

/// One line of a conversation, kept in memory only.
struct NpcLine: Equatable, Sendable, Identifiable {
    enum Speaker: Equatable, Sendable { case player, character }

    let id: UUID
    let speaker: Speaker
    let text: String
    var gift: NpcGift?

    init(_ speaker: Speaker, _ text: String, gift: NpcGift? = nil) {
        id = UUID()
        self.speaker = speaker
        self.text = text
        self.gift = gift
    }
}
