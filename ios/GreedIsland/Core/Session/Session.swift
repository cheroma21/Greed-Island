import Foundation

/// A Nakama session: a short-lived JWT plus a refresh token.
struct NakamaSession: Codable, Equatable, Sendable {
    let token: String
    let refreshToken: String?

    var userId: String? { JWT.claims(token)?["uid"] as? String }

    var expiresAt: Date? {
        guard let exp = JWT.claims(token)?["exp"] as? Double else { return nil }
        return Date(timeIntervalSince1970: exp)
    }

    func isExpired(at now: Date = Date(), leeway: TimeInterval = 60) -> Bool {
        guard let expiresAt else { return false }
        return expiresAt.addingTimeInterval(-leeway) <= now
    }
}

enum JWT {
    /// Decodes the (unverified) claims of a JWT. The server verifies tokens; the app only
    /// reads expiry and user id.
    static func claims(_ token: String) -> [String: Any]? {
        let parts = token.split(separator: ".")
        guard parts.count == 3 else { return nil }
        var b64 = parts[1].replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        while b64.count % 4 != 0 { b64 += "=" }
        guard let data = Data(base64Encoded: b64) else { return nil }
        return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    }
}

protocol SessionStoring: Sendable {
    func load() -> NakamaSession?
    func save(_ session: NakamaSession?)
}

struct KeychainSessionStore: SessionStoring {
    private let keychain = KeychainStore()
    private let key = "nakamaSession"

    func load() -> NakamaSession? {
        keychain.data(for: key).flatMap { try? JSONDecoder().decode(NakamaSession.self, from: $0) }
    }

    func save(_ session: NakamaSession?) {
        keychain.set(session.flatMap { try? JSONEncoder().encode($0) }, for: key)
    }
}
