import Foundation
import Observation

/// One in-person trade. The server holds both offers; every change bumps the version and
/// clears both confirmations, and the swap happens when both confirm the same version.
@MainActor
@Observable
final class TradeModel {
    private(set) var trade: Trade?
    private(set) var busy = false
    var errorMessage: String?

    @ObservationIgnored private let client: NakamaClient
    @ObservationIgnored private let signer: RequestSigning
    @ObservationIgnored private var loop: Task<Void, Never>?
    @ObservationIgnored private var watcher: Task<Void, Never>?
    @ObservationIgnored private let interval: Duration

    init(client: NakamaClient, signer: RequestSigning, interval: Duration = .seconds(3)) {
        self.client = client
        self.signer = signer
        self.interval = interval
    }

    var isOpen: Bool { trade?.status == .open }

    /// Re-reads the trade on screen (in any state, so a finished one shows how it
    /// ended), or looks for an open one.
    func refresh() async {
        let state: TradeState?
        if let id = trade?.tradeId {
            state = try? await client.rpc("trade_get", payload: ["tradeId": id], as: TradeState.self)
        } else {
            state = try? await client.rpc("trade_get", payload: EmptyPayload(), as: TradeState.self)
        }
        if let state { trade = state.trade }
    }

    func open(with userId: String) async {
        await perform {
            self.trade = try await self.client.rpc("trade_open", payload: ["userId": userId], as: TradeState.self).trade
        }
    }

    func setOffer(_ offer: TradeOffer) async {
        guard let t = trade else { return }
        struct Payload: Encodable {
            let tradeId: String
            let version: Int
            let offer: TradeOffer
        }
        await perform {
            self.trade = try await self.client.rpc(
                "trade_offer",
                payload: Payload(tradeId: t.tradeId, version: t.version, offer: offer),
                as: TradeState.self
            ).trade
        }
    }

    /// Confirms exactly what is on screen (attested).
    func confirm() async {
        guard let t = trade else { return }
        struct Payload: Encodable {
            let tradeId: String
            let version: Int
        }
        await perform {
            self.trade = try await self.client.attestedRPC(
                "trade_confirm",
                payload: Payload(tradeId: t.tradeId, version: t.version),
                signer: self.signer,
                as: TradeState.self
            ).trade
        }
        if errorMessage != nil { await refresh() }
    }

    func cancel() async {
        guard let t = trade else { return }
        await perform {
            self.trade = try await self.client.rpc("trade_cancel", payload: ["tradeId": t.tradeId], as: TradeState.self).trade
        }
    }

    /// Polls while the trade screen is up, so the other player's changes show.
    func start() {
        guard loop == nil else { return }
        loop = Task { [weak self] in
            while !Task.isCancelled {
                guard let interval = self?.interval else { return }
                try? await Task.sleep(for: interval)
                await self?.refresh()
            }
        }
    }

    func stop() {
        loop?.cancel()
        loop = nil
    }

    /// While the map is up, notices a trade someone else opened with you.
    func startWatching(every period: Duration = .seconds(10)) {
        guard watcher == nil else { return }
        watcher = Task { [weak self] in
            while !Task.isCancelled {
                if let self, self.loop == nil, self.trade == nil || self.isOpen { await self.refresh() }
                try? await Task.sleep(for: period)
            }
        }
    }

    func stopWatching() {
        watcher?.cancel()
        watcher = nil
    }

    func reset() {
        stop()
        stopWatching()
        trade = nil
        errorMessage = nil
    }

    private func perform(_ action: () async throws -> Void) async {
        busy = true
        defer { busy = false }
        do {
            errorMessage = nil
            try await action()
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}
