import CryptoKit
import DeviceCheck
import Foundation

enum AppAttestError: Error, LocalizedError {
    case unsupported

    var errorDescription: String? {
        "This device can't be verified. App Attest needs a real iPhone running a signed build."
    }
}

/// Wraps DCAppAttestService: one key per install, attested once with the server, then
/// used to sign sensitive requests. Unsupported on the Simulator, where the server runs
/// with ATTEST_MODE=off and requests go unsigned.
actor AppAttestService: RequestSigning {
    private let keychain = KeychainStore()
    private let keyIdAccount = "appAttestKeyId"

    nonisolated var isSupported: Bool { DCAppAttestService.shared.isSupported }

    private var storedKeyId: String? {
        keychain.data(for: keyIdAccount).map { String(decoding: $0, as: UTF8.self) }
    }

    private struct ChallengeResponse: Decodable { let challenge: String }
    private struct RegisterRequest: Encodable { let keyId, attestation, challenge: String }
    private struct RegisterResponse: Decodable { let attested: Bool }

    /// Generates and attests a new key, then registers it with the server.
    func attest(using client: NakamaClient) async throws {
        let service = DCAppAttestService.shared
        guard service.isSupported else { throw AppAttestError.unsupported }
        let keyId = try await service.generateKey()
        let challenge = try await client.rpc("attest_challenge", payload: EmptyPayload(), as: ChallengeResponse.self)
        let clientDataHash = Data(SHA256.hash(data: Data(challenge.challenge.utf8)))
        let attestation = try await service.attestKey(keyId, clientDataHash: clientDataHash)
        _ = try await client.rpc(
            "attest_register",
            payload: RegisterRequest(
                keyId: keyId,
                attestation: attestation.base64EncodedString(),
                challenge: challenge.challenge
            ),
            as: RegisterResponse.self
        )
        keychain.set(Data(keyId.utf8), for: keyIdAccount)
    }

    func sign(_ body: Data) async throws -> SignedBody? {
        let service = DCAppAttestService.shared
        guard service.isSupported, let keyId = storedKeyId else { return nil }
        let clientDataHash = Data(SHA256.hash(data: body))
        let assertion = try await service.generateAssertion(keyId, clientDataHash: clientDataHash)
        return SignedBody(keyId: keyId, assertion: assertion.base64EncodedString())
    }

    func forgetKey() {
        keychain.set(nil, for: keyIdAccount)
    }
}
