import CoreLocation
import Foundation

/// One location fix as the server expects it (`location_report`).
struct LocationSample: Codable, Equatable, Sendable {
    let lat: Double
    let lng: Double
    /// Horizontal accuracy radius in meters.
    let accuracy: Double
    /// Milliseconds since epoch.
    let ts: Int64
    /// m/s, or nil when CoreLocation doesn't know (it reports a negative value).
    let speed: Double?
    let simulated: Bool
    let accessory: Bool
}

extension LocationSample {
    init(location: CLLocation) {
        self.init(
            lat: location.coordinate.latitude,
            lng: location.coordinate.longitude,
            accuracy: max(0, location.horizontalAccuracy),
            ts: Int64((location.timestamp.timeIntervalSince1970 * 1000).rounded()),
            speed: location.speed >= 0 ? location.speed : nil,
            simulated: location.sourceInformation?.isSimulatedBySoftware ?? false,
            accessory: location.sourceInformation?.isProducedByAccessory ?? false
        )
    }

    /// Fixes with a negative horizontal accuracy are invalid per CoreLocation.
    static func isUsable(_ location: CLLocation) -> Bool {
        location.horizontalAccuracy >= 0 && location.horizontalAccuracy <= 1000
    }
}

/// Matches server/src/core/location.ts LOCATION_RULES.speedLockMps (15 mph).
enum SpeedLock {
    static let thresholdMetersPerSecond = 6.7
}
