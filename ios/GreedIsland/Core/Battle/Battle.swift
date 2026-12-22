import Foundation

// Server shapes for spawns and battles. The server runs every battle; the app shows the
// state it returns and sends the player's choice. Nothing here decides an outcome.

/// `spawns_nearby`: monsters and lairs within sight of the player's verified location.
struct NearbyWorld: Decodable, Equatable, Sendable {
    struct Spawn: Decodable, Equatable, Sendable, Identifiable {
        let spawnId: String
        let name: String
        let level: Int
        let rank: String
        let artRef: String?
        let lat: Double
        let lng: Double
        let distanceM: Double
        let inRange: Bool

        var id: String { spawnId }
    }

    struct Lair: Decodable, Equatable, Sendable, Identifiable {
        let lairId: String
        let name: String
        let monsterName: String
        let level: Int
        let rank: String
        let lat: Double
        let lng: Double
        let distanceM: Double
        let inRange: Bool
        /// When this player can fight it again (ISO 8601), or nil if it's available now.
        let availableAt: String?

        var id: String { lairId }
    }

    let spawns: [Spawn]
    let lairs: [Lair]
    let engageMeters: Double
    /// Live events here. Optional so older servers without it still decode.
    let events: [LiveEvent]?
}

/// What starts a battle.
enum BattleTarget: Encodable, Equatable, Sendable {
    case spawn(String)
    case lair(String)

    private enum CodingKeys: String, CodingKey { case spawnId, lairId }

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case let .spawn(id): try c.encode(id, forKey: .spawnId)
        case let .lair(id): try c.encode(id, forKey: .lairId)
        }
    }
}

/// The player's choice for their turn.
enum BattleAction: Encodable, Equatable, Sendable {
    case attack(target: String?)
    case card(ref: String, target: String?)
    case defend
    case flee

    private enum CodingKeys: String, CodingKey { case type, target, ref }

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case let .attack(target):
            try c.encode("attack", forKey: .type)
            try c.encodeIfPresent(target, forKey: .target)
        case let .card(ref, target):
            try c.encode("card", forKey: .type)
            try c.encode(ref, forKey: .ref)
            try c.encodeIfPresent(target, forKey: .target)
        case .defend:
            try c.encode("defend", forKey: .type)
        case .flee:
            try c.encode("flee", forKey: .type)
        }
    }
}

/// `battle_start`: the target, optionally with the party (leader only) and up to two
/// friends joining remotely (spends a remote party card).
struct BattleStart: Encodable, Equatable, Sendable {
    let target: BattleTarget
    var withParty = false
    var remote: [String] = []

    private enum CodingKeys: String, CodingKey { case withParty, remote }

    func encode(to encoder: Encoder) throws {
        try target.encode(to: encoder)
        var c = encoder.container(keyedBy: CodingKeys.self)
        if withParty { try c.encode(true, forKey: .withParty) }
        if !remote.isEmpty { try c.encode(remote, forKey: .remote) }
    }
}

/// `battle_get`: with an id, also a battle that just ended (to see its result).
struct BattleGetRequest: Encodable, Sendable {
    let battleId: String?
}

struct BattleActionRequest: Encodable, Sendable {
    let battleId: String
    let action: BattleAction
}

struct BattleState: Decodable, Equatable, Sendable {
    struct Combatant: Decodable, Equatable, Sendable, Identifiable {
        struct Status: Decodable, Equatable, Sendable {
            let type: String
            let turns: Int
        }

        let id: String
        let side: String
        let name: String
        let level: Int
        let hp: Int
        let maxHp: Int
        let mp: Int
        let maxMp: Int
        let statuses: [Status]
        let defending: Bool
        let shield: Int
        let alive: Bool
        let fled: Bool
        let you: Bool

        var isMonster: Bool { side == "monsters" }
        var active: Bool { alive && !fled }
        var hpFraction: Double { maxHp > 0 ? Double(hp) / Double(maxHp) : 0 }
    }

    struct Card: Decodable, Equatable, Sendable, Identifiable {
        let ref: String
        let cardId: String
        let name: String
        let kind: String
        let tier: String
        let qty: Int
        let key: Bool
        let mpCost: Int
        /// self, enemy, ally, all_enemies or all_allies.
        let target: String
        let spentOnUse: Bool

        var id: String { ref }
        var needsEnemyTarget: Bool { target == "enemy" }
    }

    /// "pve" or "pvp". Sides are always from your point of view: yours is "players".
    let mode: String?
    let round: Int
    let awaiting: String?
    let yourTurn: Bool
    let outcome: String?
    let canFlee: Bool
    let combatants: [Combatant]
    let yourCards: [Card]
    let events: [BattleEvent]

    var you: Combatant? { combatants.first(where: \.you) }
    var enemies: [Combatant] { combatants.filter { $0.isMonster && $0.active } }
    /// Others fighting on your side (party members, remote friends).
    var allies: [Combatant] { combatants.filter { !$0.isMonster && !$0.you } }
    var isPvP: Bool { mode == "pvp" }
    /// Whose turn it is, when it isn't yours.
    var waitingOn: String? {
        guard !yourTurn, let awaiting, outcome == nil else { return nil }
        return name(of: awaiting)
    }

    func name(of id: String) -> String {
        combatants.first(where: { $0.id == id }).map { $0.you ? "You" : $0.name } ?? "Someone"
    }
}

/// One thing that happened in a turn. Fields depend on `type`; see the server's engine.
struct BattleEvent: Decodable, Equatable, Sendable {
    let type: String
    var actor: String?
    var source: String?
    var target: String?
    var targets: [String]?
    var name: String?
    var amount: Int?
    var crit: Bool?
    var absorbed: Int?
    var revived: Bool?
    var status: String?
    var turns: Int?
    var success: Bool?
    var spent: Bool?
    var outcome: String?
    var round: Int?

    init(type: String) { self.type = type }

    /// A battle log line, or nil for bookkeeping events the log skips.
    func describe(in state: BattleState) -> String? {
        let who = { (id: String?) in id.map(state.name(of:)) ?? "Someone" }
        /// "You attack" / "Test Monster attacks".
        let says = { (id: String?, you: String, other: String) -> String in
            let name = who(id)
            return "\(name) \(name == "You" ? you : other)"
        }
        let whose = { (id: String?) -> String in
            let name = who(id)
            return name == "You" ? "Your" : "\(name)'s"
        }
        switch type {
        case "attack": return "\(says(actor, "attack", "attacks")) \(who(target))."
        case "ability": return "\(says(actor, "use", "uses")) \(name ?? "an ability")."
        case "card": return "\(says(actor, "play", "plays")) \(name ?? "a card")\(spent == true ? " (spent)" : "")."
        case "damage":
            let hit = "\(says(target, "take", "takes")) \(amount ?? 0) damage\(crit == true ? ", critical!" : ".")"
            return (absorbed ?? 0) > 0 ? "\(hit) Shield absorbed \(absorbed ?? 0)." : hit
        case "heal":
            return revived == true
                ? "\(says(target, "are", "is")) revived with \(amount ?? 0) HP."
                : "\(says(target, "recover", "recovers")) \(amount ?? 0) HP."
        case "mp": return "\(says(target, "recover", "recovers")) \(amount ?? 0) MP."
        case "shield": return "\(says(target, "gain", "gains")) a \(amount ?? 0) point shield."
        case "status":
            return "\(says(target, "are", "is")) affected by \(Self.statusName(status)) for \(turns ?? 0) turns."
        case "resist": return "\(says(target, "resist", "resists")) \(Self.statusName(status))."
        case "tick":
            return status == "regen"
                ? "\(says(target, "regenerate", "regenerates")) \(amount ?? 0) HP."
                : "\(says(target, "take", "takes")) \(amount ?? 0) from \(Self.statusName(status))."
        case "expire": return "\(whose(target)) \(Self.statusName(status)) wears off."
        case "cleanse": return "\(says(target, "are", "is")) cleansed."
        case "stunned": return "\(says(actor, "are", "is")) stunned and can't act."
        case "defend": return "\(says(actor, "defend", "defends"))."
        case "flee":
            return success == true ? "\(who(actor)) got away!" : "\(who(actor)) couldn't get away."
        case "ko": return "\(says(target, "are", "is")) knocked out."
        case "end": return Self.outcomeTitle(outcome)
        default: return nil
        }
    }

    static func statusName(_ status: String?) -> String {
        guard let status else { return "a status" }
        let parts = status.split(separator: "_")
        if parts.count == 2 { return "\(parts[0].uppercased()) \(parts[1])" }
        return status
    }

    static func outcomeTitle(_ outcome: String?) -> String {
        switch outcome {
        case "victory": return "Victory!"
        case "defeat": return "Defeated."
        case "fled": return "Escaped."
        case "draw": return "A draw."
        case "expired": return "The battle timed out."
        default: return "The battle is over."
        }
    }
}

/// What a finished battle changed, as committed by the server.
struct BattleResult: Decodable, Equatable, Sendable {
    struct Loot: Decodable, Equatable, Sendable {
        let cardId: String
        let name: String
        let qty: Int
    }

    struct KeyCard: Decodable, Equatable, Sendable {
        let cardId: String
        let number: Int
        let name: String

        var label: String { String(format: "#%03d", number) }
    }

    struct Spent: Decodable, Equatable, Sendable {
        let name: String
        let qty: Int
    }

    /// PvP: the one item that changed hands.
    struct Item: Decodable, Equatable, Sendable {
        let name: String
    }

    let outcome: String
    let xp: Int
    let level: Int
    let levelUp: Bool
    let currency: Int
    let loot: [Loot]
    let keyCard: KeyCard?
    let spent: [Spent]
    /// PvP: what you lost to, or won from, the other player.
    let lostItem: Item?
    let wonItem: Item?

    var won: Bool { outcome == "victory" }

    private enum CodingKeys: String, CodingKey {
        case outcome, xp, level, levelUp, currency, loot, keyCard, spent
        case lostItem = "lost"
        case wonItem = "won"
    }
}

/// `battle_start`, `battle_action` and `battle_get` all answer with this.
struct BattleResponse: Decodable, Equatable, Sendable {
    let battleId: String?
    let battle: BattleState?
    let result: BattleResult?
    /// Bumped on every saved turn; polling compares it to see whether anything happened.
    var version: Int?
    /// With more than one person fighting: when the awaited player's turn runs out.
    var turnDeadline: String?
    /// `battle_start`: who else joined (party members, remote friends).
    var joined: [String]?
}
