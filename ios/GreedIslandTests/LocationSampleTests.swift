import CoreLocation
import XCTest
@testable import GreedIsland

final class LocationSampleTests: XCTestCase {
    private func location(accuracy: Double = 8, speed: Double = 1.2) -> CLLocation {
        CLLocation(
            coordinate: CLLocationCoordinate2D(latitude: 30.4515, longitude: -91.1871),
            altitude: 10,
            horizontalAccuracy: accuracy,
            verticalAccuracy: 5,
            course: 0,
            speed: speed,
            timestamp: Date(timeIntervalSince1970: 1_800_000_000.5)
        )
    }

    func testMapsCoreLocationFields() {
        let sample = LocationSample(location: location())
        XCTAssertEqual(sample.lat, 30.4515, accuracy: 1e-9)
        XCTAssertEqual(sample.lng, -91.1871, accuracy: 1e-9)
        XCTAssertEqual(sample.accuracy, 8)
        XCTAssertEqual(sample.ts, 1_800_000_000_500)
        XCTAssertEqual(sample.speed, 1.2)
        XCTAssertFalse(sample.simulated)
    }

    func testNegativeSpeedMeansUnknown() {
        XCTAssertNil(LocationSample(location: location(speed: -1)).speed)
    }

    func testRejectsInvalidAccuracy() {
        XCTAssertFalse(LocationSample.isUsable(location(accuracy: -1)))
        XCTAssertFalse(LocationSample.isUsable(location(accuracy: 5000)))
        XCTAssertTrue(LocationSample.isUsable(location(accuracy: 30)))
    }

    func testEncodesTheServerShape() throws {
        let data = try JSONEncoder().encode(LocationSample(location: location(speed: -1)))
        let object = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        XCTAssertEqual(Set(object.keys), ["lat", "lng", "accuracy", "ts", "simulated", "accessory"])
    }
}
