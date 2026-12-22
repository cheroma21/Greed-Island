import Foundation
import Observation

/// Shops of the neighborhood the player is in, refreshed while the map is open, and
/// trades with them.
@MainActor
@Observable
final class ShopsModel {
    private(set) var shops: [Shop] = []
    private(set) var currency = 0
    private(set) var busy = false
    /// Why the last trade was refused.
    var errorMessage: String?
    /// What the last trade did.
    private(set) var notice: String?

    @ObservationIgnored private let client: NakamaClient
    @ObservationIgnored private let signer: RequestSigning
    @ObservationIgnored private var loop: Task<Void, Never>?
    @ObservationIgnored private let interval: Duration

    init(client: NakamaClient, signer: RequestSigning, interval: Duration = .seconds(30)) {
        self.client = client
        self.signer = signer
        self.interval = interval
    }

    func shop(_ shopId: String) -> Shop? { shops.first { $0.shopId == shopId } }

    func item(_ cardId: String, in shopId: String) -> Shop.Item? {
        shop(shopId)?.items.first { $0.cardId == cardId }
    }

    /// Keeps what's on screen if it fails: a stale location is normal right after launch.
    func refresh() async {
        guard let here = try? await client.rpc("shops_here", payload: EmptyPayload(), as: ShopsHere.self) else { return }
        shops = here.shops
        currency = here.currency
    }

    /// Buys or sells at the price on screen. Returns whether it went through.
    @discardableResult
    func trade(_ side: ShopSide, _ item: Shop.Item, qty: Int, at shopId: String) async -> Bool {
        guard !busy, let unitPrice = item.unitPrice(side) else { return false }
        busy = true
        defer { busy = false }
        errorMessage = nil
        notice = nil
        var done = false
        do {
            let r = try await client.attestedRPC(
                "shop_trade",
                payload: ShopTradeRequest(shopId: shopId, cardId: item.cardId, side: side, qty: qty, unitPrice: unitPrice),
                signer: signer,
                as: ShopTradeResult.self
            )
            currency = r.currency
            notice = "\(r.side == .buy ? "Bought" : "Sold") \(r.qty) × \(item.name)."
            done = true
        } catch {
            errorMessage = error.localizedDescription
        }
        // Stock limits, prices and Binder counts may all have moved, even on failure.
        await refresh()
        return done
    }

    func clearMessages() {
        errorMessage = nil
        notice = nil
    }

    func start() {
        guard loop == nil else { return }
        loop = Task { [weak self] in
            while !Task.isCancelled {
                // A poll that lands mid-trade could show the numbers from before it.
                if self?.busy == false { await self?.refresh() }
                guard let interval = self?.interval else { return }
                try? await Task.sleep(for: interval)
            }
        }
    }

    func stop() {
        loop?.cancel()
        loop = nil
    }

    func reset() {
        stop()
        shops = []
        currency = 0
        clearMessages()
    }
}
