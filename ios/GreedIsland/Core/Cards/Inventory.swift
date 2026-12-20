import Foundation

enum Zone: String, Codable, Sendable, CaseIterable {
    case binder, deck

    var other: Zone { self == .binder ? .deck : .binder }
    var title: String { self == .binder ? "Binder" : "Deck" }
}

enum Tier: String, Codable, Sendable, CaseIterable {
    case mythic, legendary, epic, rare, common

    var title: String { rawValue.capitalized }
}

/// The player's own Binder and Deck, exactly as the server returns them (`inventory_get`).
/// The server owns every number here; the app only displays it.
struct Inventory: Decodable, Equatable, Sendable {
    struct Deck: Decodable, Equatable, Sendable {
        let slots: Int
        let used: Int
        let frozen: Bool

        var free: Int { max(0, slots - used) }
    }

    struct KeyCard: Decodable, Equatable, Sendable, Identifiable {
        let instanceId: String
        let cardId: String
        let number: Int
        let tier: Tier
        let name: String
        let artRef: String?
        let zone: Zone
        let slotCost: Int
        let tradeLockedUntil: String?

        var id: String { instanceId }
        var label: String { String(format: "#%03d", number) }
    }

    struct Common: Decodable, Equatable, Sendable, Identifiable {
        let cardId: String
        let kind: String
        let name: String
        let artRef: String?
        let zone: Zone
        let qty: Int
        let slotCost: Int

        var id: String { "\(cardId)-\(zone.rawValue)" }
    }

    let seasonId: String
    let currency: Int
    let deck: Deck
    let keyCards: [KeyCard]
    let commons: [Common]

    func keyCards(in zone: Zone) -> [KeyCard] { keyCards.filter { $0.zone == zone } }
    func commons(in zone: Zone) -> [Common] { commons.filter { $0.zone == zone } }

    /// Card counts by tier: what an opponent sees of a Deck before accepting a battle.
    func tierCounts(in zone: Zone) -> [Tier: Int] {
        var counts: [Tier: Int] = [:]
        for card in keyCards(in: zone) { counts[card.tier, default: 0] += 1 }
        let commonCount = commons(in: zone).reduce(0) { $0 + $1.qty }
        if commonCount > 0 { counts[.common] = commonCount }
        return counts
    }

    /// Whether moving into the Deck fits (the server checks again and has the final say).
    func fitsInDeck(slotCost: Int, qty: Int = 1) -> Bool {
        slotCost * qty <= deck.free
    }
}

/// `inventory_move` body: a Key card copy, or a number of Common copies.
enum InventoryMove: Encodable, Equatable, Sendable {
    case keyCard(instanceId: String, to: Zone)
    case common(cardId: String, to: Zone, qty: Int)

    private enum CodingKeys: String, CodingKey { case instanceId, cardId, zone, qty }

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case let .keyCard(instanceId, to):
            try c.encode(instanceId, forKey: .instanceId)
            try c.encode(to, forKey: .zone)
        case let .common(cardId, to, qty):
            try c.encode(cardId, forKey: .cardId)
            try c.encode(to, forKey: .zone)
            try c.encode(qty, forKey: .qty)
        }
    }
}
