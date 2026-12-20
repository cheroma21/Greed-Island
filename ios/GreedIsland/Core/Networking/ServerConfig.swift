import Foundation

/// Where the game server lives and the public client key Nakama expects at login.
/// Read from Info.plist (`GameServerURL`, `GameServerKey`), which are set per build
/// configuration through the `GAME_SERVER_URL` / `GAME_SERVER_KEY` build settings.
struct ServerConfig: Equatable, Sendable {
    static let defaultURL = URL(string: "http://localhost:7350")!
    static let defaultServerKey = "defaultkey"

    let baseURL: URL
    /// Nakama's server key is a public client identifier, not a secret.
    let serverKey: String

    init(baseURL: URL, serverKey: String = ServerConfig.defaultServerKey) {
        self.baseURL = baseURL
        self.serverKey = serverKey
    }

    init(infoDictionary: [String: Any]) {
        let raw = (infoDictionary["GameServerURL"] as? String)?
            .trimmingCharacters(in: .whitespaces)
        if let raw, let url = URL(string: raw), url.scheme != nil, url.host() != nil {
            self.baseURL = url
        } else {
            self.baseURL = Self.defaultURL
        }
        let key = (infoDictionary["GameServerKey"] as? String)?.trimmingCharacters(in: .whitespaces)
        self.serverKey = (key?.isEmpty == false) ? key! : Self.defaultServerKey
    }
}
