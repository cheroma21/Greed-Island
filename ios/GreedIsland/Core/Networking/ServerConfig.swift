import Foundation

/// Where the game server lives. Read from Info.plist (`GameServerURL`), which is set
/// per build configuration through the `GAME_SERVER_URL` build setting.
struct ServerConfig: Equatable, Sendable {
    static let defaultURL = URL(string: "http://localhost:7350")!

    let baseURL: URL

    init(baseURL: URL) {
        self.baseURL = baseURL
    }

    init(infoDictionary: [String: Any]) {
        let raw = (infoDictionary["GameServerURL"] as? String)?
            .trimmingCharacters(in: .whitespaces)
        if let raw, let url = URL(string: raw), url.scheme != nil, url.host() != nil {
            self.baseURL = url
        } else {
            self.baseURL = Self.defaultURL
        }
    }
}
