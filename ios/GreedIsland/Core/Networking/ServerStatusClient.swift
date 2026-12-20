import Foundation

/// Pings Nakama's built-in `/healthcheck` endpoint. It needs no credentials, so the
/// app never has to carry a server key just to show connectivity.
struct ServerStatusClient: Sendable {
    let baseURL: URL
    let session: URLSession

    init(baseURL: URL, session: URLSession = .shared) {
        self.baseURL = baseURL
        self.session = session
    }

    var healthcheckURL: URL {
        baseURL.appending(path: "healthcheck")
    }

    func isReachable() async -> Bool {
        var request = URLRequest(url: healthcheckURL)
        request.timeoutInterval = 5
        do {
            let (_, response) = try await session.data(for: request)
            return (response as? HTTPURLResponse)?.statusCode == 200
        } catch {
            return false
        }
    }
}
