import SwiftUI

/// The trade screen: their offer, your offer (picked from your Deck), and Confirm.
struct TradeView: View {
    @Bindable var model: TradeModel
    let inventory: InventoryModel
    let done: () -> Void

    @State private var draft = TradeOffer()
    @State private var editing = false

    var body: some View {
        NavigationStack {
            Group {
                if let trade = model.trade {
                    content(trade)
                } else {
                    ProgressView()
                }
            }
            .navigationTitle(model.trade.map { "Trade with \($0.them.username)" } ?? "Trade")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    if model.isOpen {
                        Button("Walk away", role: .destructive) { Task { await model.cancel() } }
                    } else {
                        Button("Done", action: done)
                    }
                }
            }
            .safeAreaInset(edge: .bottom) {
                if let error = model.errorMessage {
                    Text(error).font(.footnote).foregroundStyle(.red).padding(8)
                        .frame(maxWidth: .infinity).background(.bar)
                }
            }
        }
        .task {
            await inventory.load()
            model.start()
        }
        .onDisappear { model.stop() }
        .onChange(of: model.trade?.status) { _, status in
            if status == .completed { Task { await inventory.load() } }
        }
    }

    @ViewBuilder
    private func content(_ trade: Trade) -> some View {
        List {
            if trade.status != .open {
                Section { ClosedBanner(status: trade.status) }
            } else if !trade.together, let reason = trade.reason {
                Section { Label(reason, systemImage: "antenna.radiowaves.left.and.right.slash") }
            }

            Section {
                OfferList(offer: trade.them.offer, empty: "Nothing yet")
            } header: {
                SideHeader(title: "\(trade.them.username) gives", confirmed: trade.them.confirmed)
            }

            Section {
                if editing {
                    OfferEditor(draft: $draft, inventory: inventory.inventory)
                    Button("Put on the table") {
                        editing = false
                        Task { await model.setOffer(draft) }
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(model.busy)
                } else {
                    OfferList(offer: trade.me.offer, empty: "Nothing yet")
                    if trade.status == .open {
                        Button("Change my offer") {
                            draft = TradeOffer(trade.me.offer)
                            editing = true
                        }
                    }
                }
            } header: {
                SideHeader(title: "You give", confirmed: trade.me.confirmed)
            } footer: {
                Text("Only cards in your Deck can be traded. Each of you spends one trade card. Key cards you receive can't be traded again for a day. Currency can't be traded.")
            }

            if trade.status == .open && !editing {
                Section {
                    Button(trade.me.confirmed ? "Waiting for \(trade.them.username)\u{2026}" : "Confirm trade") {
                        Task { await model.confirm() }
                    }
                    .buttonStyle(.borderedProminent)
                    .frame(maxWidth: .infinity)
                    .disabled(trade.me.confirmed || trade.bothEmpty || model.busy)
                } footer: {
                    Text("Any change to either offer clears both confirmations.")
                }
            }
        }
    }
}

private struct SideHeader: View {
    let title: String
    let confirmed: Bool

    var body: some View {
        HStack {
            Text(title)
            Spacer()
            if confirmed {
                Label("Confirmed", systemImage: "checkmark.circle.fill").foregroundStyle(.green)
            }
        }
    }
}

private struct OfferList: View {
    let offer: Trade.Offer
    let empty: String

    var body: some View {
        if offer.isEmpty {
            Text(empty).foregroundStyle(.secondary)
        }
        ForEach(offer.keys) { k in
            HStack {
                Text(k.label).font(.headline.monospacedDigit())
                Text(k.name)
                Spacer()
                Text(k.tier.title).font(.caption).foregroundStyle(.secondary)
            }
        }
        ForEach(offer.commons) { c in
            HStack {
                Text(c.name)
                Spacer()
                Text("×\(c.qty)").foregroundStyle(.secondary)
            }
        }
    }
}

/// Picks Deck items for your side. The server checks everything again.
private struct OfferEditor: View {
    @Binding var draft: TradeOffer
    let inventory: Inventory?

    var body: some View {
        let keys = inventory?.keyCards(in: .deck) ?? []
        let commons = inventory?.commons(in: .deck) ?? []
        if keys.isEmpty && commons.isEmpty {
            Text("Your Deck is empty. Move cards from your Binder to your Deck to trade them.")
                .foregroundStyle(.secondary)
        }
        ForEach(keys) { k in
            let locked = k.isTradeLocked()
            Button {
                draft.toggleKey(k.instanceId)
            } label: {
                HStack {
                    Image(systemName: draft.keys.contains(k.instanceId) ? "checkmark.circle.fill" : "circle")
                    Text(k.label).font(.headline.monospacedDigit())
                    Text(k.name)
                    Spacer()
                    if locked { Text("Locked").font(.caption).foregroundStyle(.secondary) }
                }
            }
            .disabled(locked)
        }
        ForEach(commons) { c in
            // One trade card stays behind to pay for the trade.
            let max = c.kind == "trade" ? c.qty - 1 : c.qty
            if max > 0 {
                Stepper(value: Binding(get: { draft.qty(of: c.cardId) }, set: { draft.setQty($0, of: c.cardId) }),
                        in: 0...max) {
                    HStack {
                        Text(c.name)
                        Spacer()
                        Text("\(draft.qty(of: c.cardId)) of \(max)").foregroundStyle(.secondary)
                    }
                }
            }
        }
    }
}

private struct ClosedBanner: View {
    let status: Trade.Status

    var body: some View {
        switch status {
        case .completed:
            Label("Traded! What you received is in your Binder.", systemImage: "checkmark.seal.fill")
                .foregroundStyle(.green)
        case .cancelled:
            Label("This trade was called off.", systemImage: "xmark.circle")
        case .expired:
            Label("This trade timed out.", systemImage: "clock")
        case .open:
            EmptyView()
        }
    }
}
