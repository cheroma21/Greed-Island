import CryptoKit
import Foundation

enum BundleError: Error, Equatable, LocalizedError {
    case malformed
    case cannotDecrypt
    case checksumMismatch

    var errorDescription: String? {
        switch self {
        case .malformed: return "This challenge's files are damaged."
        case .cannotDecrypt: return "This challenge couldn't be opened."
        case .checksumMismatch: return "This challenge's files didn't check out."
        }
    }
}

/// Opens a web bundle. The admin console sealed it with WebCrypto AES-256-GCM, which
/// writes the 16-byte tag after the ciphertext; the SHA-256 is of the plaintext.
enum BundleOpener {
    static func open(_ bundle: EncryptedBundle) throws -> Data {
        guard
            let sealed = Data(base64Encoded: bundle.ciphertext),
            let nonceData = Data(base64Encoded: bundle.nonce),
            let keyData = Data(base64Encoded: bundle.key),
            sealed.count > 16, keyData.count == 32,
            let nonce = try? AES.GCM.Nonce(data: nonceData)
        else { throw BundleError.malformed }

        let box: AES.GCM.SealedBox
        do {
            box = try AES.GCM.SealedBox(nonce: nonce, ciphertext: sealed.dropLast(16), tag: sealed.suffix(16))
        } catch {
            throw BundleError.malformed
        }
        let plain: Data
        do {
            plain = try AES.GCM.open(box, using: SymmetricKey(data: keyData))
        } catch {
            throw BundleError.cannotDecrypt
        }
        let digest = SHA256.hash(data: plain).map { String(format: "%02x", $0) }.joined()
        guard digest == bundle.sha256.lowercased() else { throw BundleError.checksumMismatch }
        return plain
    }
}
