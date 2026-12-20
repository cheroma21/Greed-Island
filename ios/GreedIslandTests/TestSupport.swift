import Foundation
@testable import GreedIsland

/// Builds an unsigned JWT with the given claims (the app never verifies signatures).
func makeJWT(_ claims: [String: Any]) -> String {
    func b64url(_ data: Data) -> String {
        data.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }
    let header = b64url(Data(#"{"alg":"HS256","typ":"JWT"}"#.utf8))
    let payload = b64url(try! JSONSerialization.data(withJSONObject: claims))
    return "\(header).\(payload).sig"
}

final class InMemorySessionStore: SessionStoring, @unchecked Sendable {
    private let lock = NSLock()
    private var stored: NakamaSession?

    init(_ session: NakamaSession? = nil) { stored = session }

    func load() -> NakamaSession? { lock.withLock { stored } }
    func save(_ session: NakamaSession?) { lock.withLock { stored = session } }
}

/// URLProtocol stub: each test sets `handler` to answer requests.
final class StubURLProtocol: URLProtocol {
    nonisolated(unsafe) static var handler: ((URLRequest) -> (Int, Data))?
    nonisolated(unsafe) static var requests: [URLRequest] = []

    static func session() -> URLSession {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubURLProtocol.self]
        return URLSession(configuration: config)
    }

    static func reset() {
        handler = nil
        requests = []
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        var captured = request
        // URLSession moves bodies into a stream; read it back for assertions.
        if captured.httpBody == nil, let stream = request.httpBodyStream {
            stream.open()
            var data = Data()
            let buffer = UnsafeMutablePointer<UInt8>.allocate(capacity: 4096)
            while stream.hasBytesAvailable {
                let n = stream.read(buffer, maxLength: 4096)
                if n <= 0 { break }
                data.append(buffer, count: n)
            }
            buffer.deallocate()
            stream.close()
            captured.httpBody = data
        }
        Self.requests.append(captured)
        let (status, body) = Self.handler?(captured) ?? (500, Data())
        let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: body)
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

struct NoSigner: RequestSigning {
    func sign(_ body: Data) async throws -> SignedBody? { nil }
}

struct FixedSigner: RequestSigning {
    func sign(_ body: Data) async throws -> SignedBody? {
        SignedBody(keyId: "key-1", assertion: "sig-of-\(body.count)-bytes")
    }
}
