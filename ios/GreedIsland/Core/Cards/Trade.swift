import Foundation

/// `trade_get` and every trade action reply with `{ trade }`; null when there is none.
struct TradeState: Decodable, Equatable, Sendable {
    let trade: Trade?
}

struct Trade: Decodable, Equatable, Sendable {
    struct OfferedKey: Decodable, Equatable, Identifiable, Sendable {
        let instanceId: String
        let cardId: String
        let number: Int
        let name: String
        let tier: Tier
        let artRef: String?

        var id: String { instanceId }
        var label: String { String(format: "#%03d", number) }
    }

    struct OfferedCommon: Decodable, Equatable, Identifiable, Sendable {
        let cardId: String
        let qty: Int
        let name: String
        let kind: String
        let artRef: String?

        var id: String { cardId }
    }

    struct Offer: Decodable, Equatable, Sendable {
        let keys: [OfferedKey]
        let commons: [OfferedCommon]

        var isEmpty: Bool { keys.isEmpty && commons.isEmpty }
    }

    struct Mine: Decodable, Equatable, Sendable {
        let offer: Offer
        let confirmed: Bool
    }

    struct Theirs: Decodable, Equatable, Sendable {
        let userId: String
        let username: String
        let level: Int
        let offer: Offer
        let confirmed: Bool
    }

    enum Status: String, Decodable, Sendable {
        case open, completed, cancelled, expired
    }

    let tradeId: String
    let version: Int
    let status: Status
    let expiresAt: String
    /// Still proven next to each other; the swap needs it.
    let together: Bool
    let reason: String?
    let me: Mine
    let them: Theirs

    var bothEmpty: Bool { me.offer.isEmpty && them.offer.isEmpty }
}

/// What the player puts on their side of the trade.
struct TradeOffer: Encodable, Equatable, Sendable {
    struct CommonQty: Encodable, Equatable, Sendable {
        let cardId: String
        let qty: Int
    }

    var keys: [String] = []
    var commons: [CommonQty] = []

    init(keys: [String] = [], commons: [CommonQty] = []) {
        self.keys = keys
        self.commons = commons
    }

    init(_ offer: Trade.Offer) {
        keys = offer.keys.map(\.instanceId)
        commons = offer.commons.map { CommonQty(cardId: $0.cardId, qty: $0.qty) }
    }

    func qty(of cardId: String) -> Int { commons.first { $0.cardId == cardId }?.qty ?? 0 }

    mutating func toggleKey(_ instanceId: String) {
        if let i = keys.firstIndex(of: instanceId) { keys.remove(at: i) } else { keys.append(instanceId) }
    }

    mutating func setQty(_ qty: Int, of cardId: String) {
        commons.removeAll { $0.cardId == cardId }
        if qty > 0 { commons.append(CommonQty(cardId: cardId, qty: qty)) }
    }
}

extension Inventory.KeyCard {
    /// A Key card received in a trade can't be traded again until this passes.
    func isTradeLocked(now: Date = Date()) -> Bool {
        guard let until = tradeLockedUntil, let date = ISO8601DateFormatter().date(from: until) else { return false }
        return date > now
    }
}
