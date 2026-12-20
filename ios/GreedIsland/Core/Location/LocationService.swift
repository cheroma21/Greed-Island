import CoreLocation
import Foundation
import Observation

struct LocationReportResponse: Decodable, Sendable {
    let accepted: Int
    let speedLocked: Bool
    let speedLockedUntil: String?
}

private struct LocationReportPayload: Encodable {
    let samples: [LocationSample]
}

/// Foreground location pipeline: collects fixes, batches them to the server every few
/// seconds, and exposes the position and speed lock for the UI. The server's speed-lock
/// verdict is authoritative; the local check only makes the lock appear instantly.
@MainActor
@Observable
final class LocationService: NSObject, CLLocationManagerDelegate {
    private(set) var coordinate: CLLocationCoordinate2D?
    private(set) var authorization: CLAuthorizationStatus
    private(set) var serverSpeedLocked = false
    private(set) var localSpeedLocked = false
    private(set) var lastError: String?

    var speedLocked: Bool { serverSpeedLocked || localSpeedLocked }

    @ObservationIgnored private let manager = CLLocationManager()
    @ObservationIgnored private let client: NakamaClient
    @ObservationIgnored private let signer: RequestSigning
    @ObservationIgnored private var buffer: [LocationSample] = []
    @ObservationIgnored private var flushLoop: Task<Void, Never>?

    static let flushInterval: Duration = .seconds(15)
    static let maxBuffered = 60
    /// The server drops samples older than 10 minutes.
    static let maxSampleAgeMs: Int64 = 9 * 60 * 1000

    init(client: NakamaClient, signer: RequestSigning) {
        self.client = client
        self.signer = signer
        self.authorization = CLLocationManager().authorizationStatus
        super.init()
        manager.delegate = self
        manager.desiredAccuracy = kCLLocationAccuracyBest
        manager.distanceFilter = 5
        manager.activityType = .fitness
    }

    func requestPermission() {
        manager.requestWhenInUseAuthorization()
    }

    func start() {
        guard flushLoop == nil else { return }
        manager.startUpdatingLocation()
        flushLoop = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: LocationService.flushInterval)
                await self?.flush()
            }
        }
    }

    func stop() {
        manager.stopUpdatingLocation()
        flushLoop?.cancel()
        flushLoop = nil
    }

    func flush() async {
        let now = Int64(Date().timeIntervalSince1970 * 1000)
        buffer.removeAll { now - $0.ts > Self.maxSampleAgeMs }
        guard !buffer.isEmpty else { return }
        let batch = buffer
        do {
            let response = try await client.attestedRPC(
                "location_report",
                payload: LocationReportPayload(samples: batch),
                signer: signer,
                as: LocationReportResponse.self
            )
            buffer.removeAll { sample in batch.contains(sample) }
            serverSpeedLocked = response.speedLocked
            lastError = nil
        } catch {
            lastError = error.localizedDescription
        }
    }

    private func ingest(_ samples: [LocationSample]) {
        guard let latest = samples.last else { return }
        coordinate = CLLocationCoordinate2D(latitude: latest.lat, longitude: latest.lng)
        localSpeedLocked = (latest.speed ?? 0) > SpeedLock.thresholdMetersPerSecond
        buffer.append(contentsOf: samples)
        if buffer.count > Self.maxBuffered {
            buffer.removeFirst(buffer.count - Self.maxBuffered)
        }
    }

    // MARK: CLLocationManagerDelegate

    nonisolated func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        let samples = locations.filter(LocationSample.isUsable).map(LocationSample.init(location:))
        Task { @MainActor in self.ingest(samples) }
    }

    nonisolated func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        let status = manager.authorizationStatus
        Task { @MainActor in self.authorization = status }
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
        let message = error.localizedDescription
        Task { @MainActor in self.lastError = message }
    }
}
