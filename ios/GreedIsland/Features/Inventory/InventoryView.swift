import SwiftUI

/// Binder (void storage: safe, unusable) and Deck (carried: usable, at risk).
struct InventoryView: View {
    @Environment(\.dismiss) private var dismiss
    let model: InventoryModel
    @State private var zone: Zone = .deck

    var body: some View {
        NavigationStack {
            Group {
                if let inventory = model.inventory {
                    content(inventory)
                } else if model.loading {
                    ProgressView()
                } else {
                    ContentUnavailableView(
                        "Couldn't load your cards",
                        systemImage: "rectangle.stack.badge.minus",
                        description: Text(model.errorMessage ?? "")
                    )
                }
            }
            .navigationTitle("Binder & Deck")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
            }
            .task { await model.load() }
            .refreshable { await model.load() }
        }
    }

    @ViewBuilder
    private func content(_ inventory: Inventory) -> some View {
        List {
            Section {
                Picker("Zone", selection: $zone) {
                    ForEach(Zone.allCases, id: \.self) { Text($0.title).tag($0) }
                }
                .pickerStyle(.segmented)
                DeckSummary(inventory: inventory)
                Text(zone == .deck
                     ? "Cards you carry. Usable in battle and trades, and at risk if you lose."
                     : "Cards in the void. Safe from theft, but you can't use them.")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
            if let error = model.errorMessage {
                Section { Text(error).foregroundStyle(.red) }
            }
            let keys = inventory.keyCards(in: zone)
            let commons = inventory.commons(in: zone)
            if keys.isEmpty && commons.isEmpty {
                Section { Text("Nothing here yet.").foregroundStyle(.secondary) }
            }
            if !keys.isEmpty {
                Section("Key cards") {
                    ForEach(keys) { card in
                        KeyCardRow(card: card, canMove: canMove(inventory, card.slotCost)) {
                            Task { await model.move(.keyCard(instanceId: card.instanceId, to: zone.other)) }
                        }
                    }
                }
            }
            if !commons.isEmpty {
                Section("Commons") {
                    ForEach(commons) { stack in
                        CommonRow(stack: stack, canMove: canMove(inventory, stack.slotCost)) {
                            Task { await model.move(.common(cardId: stack.cardId, to: zone.other, qty: 1)) }
                        }
                    }
                }
            }
        }
        .disabled(model.moving)
    }

    private func canMove(_ inventory: Inventory, _ slotCost: Int) -> Bool {
        if inventory.deck.frozen { return false }
        return zone == .deck || inventory.fitsInDeck(slotCost: slotCost)
    }
}

private struct DeckSummary: View {
    let inventory: Inventory

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text("Deck slots")
                Spacer()
                Text("\(inventory.deck.used) / \(inventory.deck.slots)").monospacedDigit()
            }
            ProgressView(value: Double(min(inventory.deck.used, inventory.deck.slots)),
                         total: Double(max(inventory.deck.slots, 1)))
            if inventory.deck.frozen {
                Label("Deck frozen for a battle", systemImage: "snowflake")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(.blue)
            }
        }
    }
}

private struct KeyCardRow: View {
    let card: Inventory.KeyCard
    let canMove: Bool
    let onMove: () -> Void

    var body: some View {
        HStack {
            Text(card.label).font(.headline.monospacedDigit()).foregroundStyle(card.tier.color)
            VStack(alignment: .leading) {
                Text(card.name)
                Text(card.tier.title).font(.caption).foregroundStyle(card.tier.color)
            }
            Spacer()
            MoveButton(to: card.zone.other, enabled: canMove, action: onMove)
        }
    }
}

private struct CommonRow: View {
    let stack: Inventory.Common
    let canMove: Bool
    let onMove: () -> Void

    var body: some View {
        HStack {
            VStack(alignment: .leading) {
                Text(stack.name)
                Text(stack.kind.replacingOccurrences(of: "_", with: " ").capitalized)
                    .font(.caption).foregroundStyle(.secondary)
            }
            Spacer()
            Text("×\(stack.qty)").monospacedDigit().foregroundStyle(.secondary)
            MoveButton(to: stack.zone.other, enabled: canMove, action: onMove)
        }
    }
}

private struct MoveButton: View {
    let to: Zone
    let enabled: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Label("To \(to.title)", systemImage: to == .deck ? "arrow.up.circle" : "arrow.down.circle")
                .labelStyle(.iconOnly)
                .font(.title2)
        }
        .buttonStyle(.borderless)
        .disabled(!enabled)
        .accessibilityLabel("Move to \(to.title)")
    }
}

extension Tier {
    var color: Color {
        switch self {
        case .mythic: .purple
        case .legendary: .orange
        case .epic: .blue
        case .rare: .green
        case .common: .secondary
        }
    }
}
