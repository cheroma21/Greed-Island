import SwiftUI

/// The shops of this neighborhood: what each sells and buys, with the player's coins.
struct ShopView: View {
    @Environment(\.dismiss) private var dismiss
    let model: ShopsModel
    /// Called after a trade, so the Binder on other screens is reloaded.
    let onTraded: () -> Void

    @State private var pending: PendingTrade?

    var body: some View {
        NavigationStack {
            List {
                Section {
                    LabeledContent("Your coins") { Text("\(model.currency)").monospacedDigit() }
                    if let notice = model.notice {
                        Label(notice, systemImage: "checkmark.circle").foregroundStyle(.green)
                    }
                } footer: {
                    Text("Shops trade Commons only. What you buy goes to your Binder, and you sell from it.")
                }
                ForEach(model.shops) { shop in
                    Section {
                        ForEach(shop.items) { item in
                            ShopItemRow(item: item, currency: model.currency) { side in
                                model.clearMessages()
                                pending = PendingTrade(shopId: shop.shopId, cardId: item.cardId, side: side)
                            }
                        }
                    } header: {
                        Text(shop.name)
                    } footer: {
                        Text(shop.greeting)
                    }
                }
            }
            .overlay {
                if model.shops.isEmpty {
                    ContentUnavailableView(
                        "No shops here",
                        systemImage: "storefront",
                        description: Text("Each neighborhood has its own shops. Walk on to find one.")
                    )
                }
            }
            .navigationTitle("Shops")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
            }
            .refreshable { await model.refresh() }
            .sheet(item: $pending) { trade in
                ShopTradeSheet(model: model, trade: trade) {
                    pending = nil
                    onTraded()
                }
                .presentationDetents([.height(320), .medium])
            }
        }
        .onAppear { model.clearMessages() }
    }
}

struct PendingTrade: Identifiable, Equatable {
    let shopId: String
    let cardId: String
    let side: ShopSide

    var id: String { "\(shopId)-\(cardId)-\(side.rawValue)" }
}

private struct ShopItemRow: View {
    let item: Shop.Item
    let currency: Int
    let choose: (ShopSide) -> Void

    var body: some View {
        HStack {
            VStack(alignment: .leading, spacing: 2) {
                Text(item.name)
                Text(detail).font(.caption).foregroundStyle(.secondary)
            }
            Spacer()
            if let price = item.price {
                Button("Buy \(price)") { choose(.buy) }
                    .disabled(item.maxQty(.buy, currency: currency) == 0)
                    .accessibilityLabel("Buy \(item.name) for \(price) coins")
            }
            if let buyback = item.buyback {
                Button("Sell \(buyback)") { choose(.sell) }
                    .disabled(item.maxQty(.sell, currency: currency) == 0)
                    .accessibilityLabel("Sell \(item.name) for \(buyback) coins")
            }
        }
        // Without this a List row fires every button in it at once.
        .buttonStyle(.bordered)
        .monospacedDigit()
    }

    private var detail: String {
        var parts = ["\(item.inBinder) in Binder"]
        if item.price != nil, let left = item.leftToday {
            parts.append(left == 0 ? "sold out for you today" : "\(left) left today")
        }
        return parts.joined(separator: " · ")
    }
}

/// Chooses how many, at the price now on screen.
private struct ShopTradeSheet: View {
    let model: ShopsModel
    let trade: PendingTrade
    let onDone: () -> Void

    @State private var qty = 1

    var body: some View {
        VStack(spacing: 14) {
            if let item = model.item(trade.cardId, in: trade.shopId), let unit = item.unitPrice(trade.side) {
                let most = item.maxQty(trade.side, currency: model.currency)
                let count = min(qty, max(most, 1))
                Text(item.name).font(.title2.bold())
                Text("\(unit) coins each").foregroundStyle(.secondary)
                Stepper("Quantity: \(count)", value: Binding(get: { count }, set: { qty = $0 }), in: 1 ... max(most, 1))
                    .monospacedDigit()
                Button {
                    Task {
                        if await model.trade(trade.side, item, qty: count, at: trade.shopId) {
                            Haptics.play("success")
                            onDone()
                        } else {
                            Haptics.play("error")
                        }
                    }
                } label: {
                    Text("\(trade.side == .buy ? "Buy" : "Sell") for \(unit * count) coins").frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
                .disabled(model.busy || most == 0)
            } else {
                Text("This shop is out of reach or no longer deals in that.").foregroundStyle(.secondary)
            }
            if let error = model.errorMessage {
                Text(error).font(.footnote).foregroundStyle(.red).multilineTextAlignment(.center)
            }
        }
        .padding(24)
        .interactiveDismissDisabled(model.busy)
    }
}
