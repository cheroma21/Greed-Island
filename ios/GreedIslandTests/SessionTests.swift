import XCTest
@testable import GreedIsland

final class SessionTests: XCTestCase {
    func testReadsUserIdAndExpiry() {
        let session = NakamaSession(token: makeJWT(["uid": "user-1", "exp": 2_000_000_000]), refreshToken: nil)
        XCTAssertEqual(session.userId, "user-1")
        XCTAssertEqual(session.expiresAt, Date(timeIntervalSince1970: 2_000_000_000))
    }

    func testExpiryUsesLeeway() {
        let now = Date(timeIntervalSince1970: 1_000)
        let session = NakamaSession(token: makeJWT(["exp": 1_030]), refreshToken: nil)
        XCTAssertTrue(session.isExpired(at: now, leeway: 60))
        XCTAssertFalse(session.isExpired(at: now, leeway: 10))
    }

    func testGarbageTokenHasNoClaims() {
        XCTAssertNil(JWT.claims("not-a-jwt"))
        XCTAssertNil(NakamaSession(token: "a.b.c", refreshToken: nil).userId)
    }
}
