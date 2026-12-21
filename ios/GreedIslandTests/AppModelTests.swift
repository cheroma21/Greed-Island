import XCTest
@testable import GreedIsland

final class AppModelTests: XCTestCase {
    private func account(phone: Bool, required: Bool, attested: Bool) -> AccountResponse {
        AccountResponse(userId: "u", phoneVerified: phone, attestationRequired: required, attested: attested, ghost: false)
    }

    @MainActor
    func testOnboardingRouting() {
        XCTAssertEqual(AppModel.phase(for: account(phone: false, required: true, attested: false)), .needsPhone)
        XCTAssertEqual(AppModel.phase(for: account(phone: true, required: true, attested: false)), .needsAttestation)
        XCTAssertEqual(AppModel.phase(for: account(phone: true, required: true, attested: true)), .ready)
        XCTAssertEqual(AppModel.phase(for: account(phone: true, required: false, attested: false)), .ready)
    }

    func testAttestedBodyFlattensPayloadWithTimestampAndNonce() throws {
        let body = AttestedBody(payload: ["a": 1], now: Date(timeIntervalSince1970: 2), nonce: "n-12345678")
        let object = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(body)) as? [String: Any])
        XCTAssertEqual(object["a"] as? Int, 1)
        XCTAssertEqual(object["ts"] as? Int, 2000)
        XCTAssertEqual(object["nonce"] as? String, "n-12345678")
    }
}
