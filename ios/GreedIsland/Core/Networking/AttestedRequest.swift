import Foundation

/// The body of a sensitive RPC. Encodes `payload`'s fields plus `ts` (ms) and a random
/// `nonce`, flattened into one JSON object. The server checks both.
struct AttestedBody<Payload: Encodable>: Encodable {
    let ts: Int64
    let nonce: String
    let payload: Payload

    init(payload: Payload, now: Date = Date(), nonce: String = UUID().uuidString) {
        self.ts = Int64((now.timeIntervalSince1970 * 1000).rounded())
        self.nonce = nonce
        self.payload = payload
    }

    private enum CodingKeys: String, CodingKey {
        case ts, nonce
    }

    func encode(to encoder: Encoder) throws {
        try payload.encode(to: encoder)
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(ts, forKey: .ts)
        try container.encode(nonce, forKey: .nonce)
    }
}

/// `{ "body": "<exact JSON string>", "keyId": ..., "assertion": ... }`
/// The App Attest assertion signs SHA256 of the exact `body` bytes.
struct RequestEnvelope: Encodable {
    let body: String
    let keyId: String?
    let assertion: String?
}

struct SignedBody: Sendable, Equatable {
    let keyId: String
    let assertion: String
}

protocol RequestSigning: Sendable {
    /// Returns nil when App Attest is unavailable (Simulator) or the device isn't attested.
    func sign(_ body: Data) async throws -> SignedBody?
}

extension NakamaClient {
    /// Calls an RPC that requires the attested envelope.
    func attestedRPC<Payload: Encodable, Response: Decodable>(
        _ id: String,
        payload: Payload,
        signer: RequestSigning,
        timeout: TimeInterval = NakamaClient.defaultTimeout,
        as _: Response.Type = Response.self
    ) async throws -> Response {
        let bodyData = try JSONEncoder().encode(AttestedBody(payload: payload))
        let signed = try await signer.sign(bodyData)
        let envelope = RequestEnvelope(
            body: String(decoding: bodyData, as: UTF8.self),
            keyId: signed?.keyId,
            assertion: signed?.assertion
        )
        let data = try await rpcData(id, body: try JSONEncoder().encode(envelope), timeout: timeout)
        do {
            return try JSONDecoder().decode(Response.self, from: data)
        } catch {
            throw NakamaError.invalidResponse
        }
    }
}
