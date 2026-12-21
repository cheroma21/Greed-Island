import Foundation

/// The code this phone advertises over Bluetooth. `token` is nil in ghost mode.
struct ProximityToken: Decodable, Equatable, Sendable {
    let token: String?
    let expiresAt: String?
    let serviceUuid: String
    let rotateAfterSeconds: Int
}

/// A player seen over Bluetooth recently. Never carries a position.
struct NearbyPlayer: Decodable, Equatable, Identifiable, Sendable {
    let userId: String
    let username: String
    let level: Int
    let friend: Bool
    /// Proven together right now: both phones saw each other and GPS agrees.
    let together: Bool
    /// Why not together yet, in words for the player.
    let reason: String?

    var id: String { userId }
}

struct NearbyResponse: Decodable, Sendable {
    let nearby: [NearbyPlayer]
}

struct FriendPosition: Decodable, Equatable, Identifiable, Sendable {
    let userId: String
    let username: String
    let lat: Double
    let lng: Double
    let updatedAt: String

    var id: String { userId }
}

struct FriendPositionsResponse: Decodable, Sendable {
    let friends: [FriendPosition]
}

struct HeatZones: Decodable, Equatable, Sendable {
    struct Zone: Decodable, Equatable, Identifiable, Sendable {
        enum Level: String, Decodable, Sendable { case low, medium, high }
        let lat: Double
        let lng: Double
        let level: Level

        var id: String { "\(lat),\(lng)" }
    }

    let cellDegrees: Double
    let zones: [Zone]

    /// A circle that roughly covers one cell (cells are ~550 m tall at this latitude).
    var radiusMeters: Double { cellDegrees * 111_000 / 2 }
}

/// One Bluetooth sighting as the server expects it: `seenAt` is epoch milliseconds.
struct Sighting: Codable, Equatable, Sendable {
    let token: String
    let seenAt: Int64
    let rssi: Int?
}

enum ReportReason: String, CaseIterable, Encodable, Identifiable, Sendable {
    case harassment, cheating, unsafe
    case inappropriateName = "inappropriate_name"
    case other

    var id: String { rawValue }

    var label: String {
        switch self {
        case .harassment: return "Harassment"
        case .cheating: return "Cheating"
        case .unsafe: return "Unsafe behavior"
        case .inappropriateName: return "Inappropriate name"
        case .other: return "Something else"
        }
    }
}

// MARK: Nakama friends

/// Nakama's friend list (`GET /v2/friend`). An empty list comes back as `{}`.
struct FriendList: Decodable, Sendable {
    let friends: [Friend]?
}

struct Friend: Decodable, Equatable, Identifiable, Sendable {
    enum State: Int, Sendable {
        case friend = 0, invited = 1, invitedYou = 2, blocked = 3
    }

    struct User: Decodable, Equatable, Sendable {
        let id: String
        let username: String?
    }

    let user: User
    private let rawState: Int?

    var id: String { user.id }
    var username: String { user.username ?? "Player" }
    /// Protobuf JSON may leave out a zero state, which means "friends".
    var state: State { State(rawValue: rawState ?? 0) ?? .friend }

    init(user: User, state: State) {
        self.user = user
        self.rawState = state.rawValue
    }

    private enum CodingKeys: String, CodingKey {
        case user
        case rawState = "state"
    }
}

// MARK: Bluetooth sightings

/// Collects what the scanner hears between reports: the latest sighting per token,
/// only well-formed tokens, only recent enough for the server to accept.
struct SightingBuffer: Equatable, Sendable {
    /// The server ignores sightings older than 90 s; leave room for the round trip.
    static let maxAgeMs: Int64 = 80_000
    static let maxCount = 50

    private(set) var latest: [String: Sighting] = [:]

    var isEmpty: Bool { latest.isEmpty }

    static func isToken(_ s: String) -> Bool {
        s.utf8.count == 8 && s.utf8.allSatisfy { (48...57).contains($0) || (97...122).contains($0) }
    }

    /// Records an advertisement. Returns false when it isn't one of ours.
    @discardableResult
    mutating func record(localName: String?, rssi: Int, at date: Date) -> Bool {
        guard let token = localName, Self.isToken(token) else { return false }
        // CoreBluetooth reports 127 when the RSSI is unavailable.
        let strength: Int? = (-127...20).contains(rssi) ? rssi : nil
        let seenAt = Int64((date.timeIntervalSince1970 * 1000).rounded())
        if let prev = latest[token], prev.seenAt >= seenAt { return true }
        latest[token] = Sighting(token: token, seenAt: seenAt, rssi: strength)
        return true
    }

    /// Removes and returns what is fresh enough to send, strongest signal first.
    mutating func drain(now: Date) -> [Sighting] {
        let nowMs = Int64((now.timeIntervalSince1970 * 1000).rounded())
        let fresh = latest.values
            .filter { nowMs - $0.seenAt <= Self.maxAgeMs && $0.seenAt <= nowMs + 5_000 }
            .sorted { ($0.rssi ?? -127, $0.token) > ($1.rssi ?? -127, $1.token) }
        latest = [:]
        return Array(fresh.prefix(Self.maxCount))
    }

    /// Puts back a batch that failed to send, without overwriting newer sightings.
    mutating func restore(_ batch: [Sighting]) {
        for s in batch where (latest[s.token]?.seenAt ?? .min) < s.seenAt {
            latest[s.token] = s
        }
    }
}

// MARK: Parties

/// `party_get` and every party action reply with this.
struct PartyState: Decodable, Equatable, Sendable {
    let party: Party?
    let invites: [PartyInvite]
}

struct Party: Decodable, Equatable, Sendable {
    struct Member: Decodable, Equatable, Identifiable, Sendable {
        let userId: String
        let username: String
        let level: Int
        let leader: Bool
        /// Proven next to you right now (always true for yourself).
        let together: Bool
        let reason: String?

        var id: String { userId }
    }

    struct Invited: Decodable, Equatable, Identifiable, Sendable {
        let userId: String
        let username: String
        var id: String { userId }
    }

    /// The leader's open group challenge, if you are taking part.
    struct ActiveChallenge: Decodable, Equatable, Sendable {
        let title: String
        let expiresAt: String
    }

    let partyId: String
    let leaderId: String
    let maxSize: Int
    let members: [Member]
    let invited: [Invited]
    let challenge: ActiveChallenge?

    var isFull: Bool { members.count + invited.count >= maxSize }
}

struct PartyInvite: Decodable, Equatable, Identifiable, Sendable {
    let partyId: String
    let invitedBy: String
    let leader: String
    let size: Int
    let expiresAt: String

    var id: String { partyId }
}
