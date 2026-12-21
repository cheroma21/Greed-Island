import CoreBluetooth
import Foundation
import Observation

/// Finds players right next to you over Bluetooth Low Energy, while the app is open.
///
/// Each phone advertises a short-lived code from the server as its local name, under the
/// game's service UUID, and scans for the same UUID. Codes it hears are sent to the server
/// (attested), which turns two-way sightings plus GPS into a proof of being together.
/// Only the server knows which code belongs to whom, and codes rotate every minute.
/// UWB ranging is not used yet: the proof relies on signal strength and GPS.
@MainActor
@Observable
final class ProximityService: NSObject {
    enum Radio: Equatable {
        case unknown, on, off, unauthorized, unsupported
    }

    private(set) var radio: Radio = .unknown
    private(set) var advertising = false
    private(set) var lastError: String?

    @ObservationIgnored private let client: NakamaClient
    @ObservationIgnored private let signer: RequestSigning
    @ObservationIgnored private var central: CBCentralManager?
    @ObservationIgnored private var peripheral: CBPeripheralManager?
    @ObservationIgnored private var buffer = SightingBuffer()
    @ObservationIgnored private var token: ProximityToken?
    @ObservationIgnored private var tokenFetchedAt: Date?
    @ObservationIgnored private(set) var running = false

    init(client: NakamaClient, signer: RequestSigning) {
        self.client = client
        self.signer = signer
        super.init()
    }

    /// Creating the managers is what asks for Bluetooth permission, so wait until the map opens.
    func start() {
        guard !running else { return }
        running = true
        if central == nil {
            central = CBCentralManager(delegate: self, queue: .main)
            peripheral = CBPeripheralManager(delegate: self, queue: .main)
        } else {
            startScanning()
            updateAdvertising()
        }
    }

    func stop() {
        running = false
        central?.stopScan()
        peripheral?.stopAdvertising()
        advertising = false
    }

    /// Forget the code after sign-out or a ghost-mode change, so the next one is fresh.
    func resetToken() {
        token = nil
        tokenFetchedAt = nil
        peripheral?.stopAdvertising()
        advertising = false
    }

    /// Fetches a new code when the current one is due to rotate.
    func refreshTokenIfNeeded(now: Date = Date()) async {
        if let fetched = tokenFetchedAt, let t = token,
           now.timeIntervalSince(fetched) < Double(t.rotateAfterSeconds) {
            return
        }
        do {
            token = try await client.rpc("proximity_token", payload: EmptyPayload(), as: ProximityToken.self)
            tokenFetchedAt = now
            lastError = nil
            updateAdvertising()
        } catch {
            lastError = error.localizedDescription
        }
    }

    /// Sends what the scanner heard. Returns the server's nearby list, or nil when there
    /// was nothing to send (or sending failed: the sightings are kept for next time).
    func report(now: Date = Date()) async -> [NearbyPlayer]? {
        let batch = buffer.drain(now: now)
        guard !batch.isEmpty else { return nil }
        do {
            let response = try await client.attestedRPC(
                "proximity_report",
                payload: ["sightings": batch],
                signer: signer,
                as: NearbyResponse.self
            )
            lastError = nil
            return response.nearby
        } catch {
            buffer.restore(batch)
            lastError = error.localizedDescription
            return nil
        }
    }

    // MARK: Radio control

    private var serviceUUID: CBUUID {
        CBUUID(string: token?.serviceUuid ?? Self.defaultServiceUUID)
    }

    /// Matches BLE_SERVICE_UUID on the server; the token response repeats it.
    static let defaultServiceUUID = "6A1C0001-6E1E-4F8B-9B7A-2C0D3E4F5A6B"

    private func startScanning() {
        guard running, let central, central.state == .poweredOn, !central.isScanning else { return }
        // Duplicates on: a phone that stays nearby must keep being seen.
        central.scanForPeripherals(
            withServices: [serviceUUID],
            options: [CBCentralManagerScanOptionAllowDuplicatesKey: true]
        )
    }

    private func updateAdvertising() {
        guard let peripheral, peripheral.state == .poweredOn else { return }
        peripheral.stopAdvertising()
        advertising = false
        // Ghost mode (no token) means silence.
        guard running, let code = token?.token else { return }
        peripheral.startAdvertising([
            CBAdvertisementDataServiceUUIDsKey: [serviceUUID],
            CBAdvertisementDataLocalNameKey: code,
        ])
        advertising = true
    }

    private static func radio(for state: CBManagerState) -> Radio {
        switch state {
        case .poweredOn: return .on
        case .poweredOff, .resetting: return .off
        case .unauthorized: return .unauthorized
        case .unsupported: return .unsupported
        case .unknown: return .unknown
        @unknown default: return .unknown
        }
    }

    fileprivate func centralChanged(_ state: CBManagerState) {
        radio = Self.radio(for: state)
        if state == .poweredOn { startScanning() }
    }

    fileprivate func peripheralChanged(_ state: CBManagerState) {
        if state == .poweredOn { updateAdvertising() } else { advertising = false }
    }

    /// What the scanner calls for each advertisement (internal so tests can feed it).
    func heard(localName: String?, rssi: Int, at date: Date = Date()) {
        buffer.record(localName: localName, rssi: rssi, at: date)
    }
}

// The managers deliver on the main queue (see `start`), so hopping to the main actor
// synchronously is safe.
extension ProximityService: CBCentralManagerDelegate {
    nonisolated func centralManagerDidUpdateState(_ central: CBCentralManager) {
        let state = central.state
        MainActor.assumeIsolated { self.centralChanged(state) }
    }

    nonisolated func centralManager(
        _ central: CBCentralManager,
        didDiscover peripheral: CBPeripheral,
        advertisementData: [String: Any],
        rssi RSSI: NSNumber
    ) {
        let name = advertisementData[CBAdvertisementDataLocalNameKey] as? String
        let rssi = RSSI.intValue
        MainActor.assumeIsolated { self.heard(localName: name, rssi: rssi) }
    }
}

extension ProximityService: CBPeripheralManagerDelegate {
    nonisolated func peripheralManagerDidUpdateState(_ peripheral: CBPeripheralManager) {
        let state = peripheral.state
        MainActor.assumeIsolated { self.peripheralChanged(state) }
    }
}
