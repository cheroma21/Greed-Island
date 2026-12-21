import SwiftUI

/// The battle screen: monsters (or the PvP opponent) on top, allies and the player's
/// status and log in the middle, and the command menu (Attack, Cards, Defend, Flee) at
/// the bottom. While someone else takes their turn it shows whose turn it is.
struct BattleView: View {
    @Bindable var model: BattleModel
    let onClose: () -> Void

    @State private var pickingCard = false
    @State private var pendingCard: BattleState.Card?

    var body: some View {
        VStack(spacing: 0) {
            if let state = model.state {
                EnemyRow(state: state, picking: pendingCard != nil) { target in
                    if let card = pendingCard {
                        pendingCard = nil
                        Task { await model.act(.card(ref: card.ref, target: target.id)) }
                    }
                }
                .frame(maxHeight: .infinity)

                if !state.allies.isEmpty {
                    AlliesRow(allies: state.allies)
                }

                BattleLog(lines: model.log)
                    .frame(height: 140)

                if let you = state.you {
                    PlayerBar(combatant: you, round: state.round)
                }
                if let error = model.errorMessage {
                    Text(error).font(.footnote).foregroundStyle(.red).padding(.horizontal)
                }
                if model.result == nil, let who = state.waitingOn {
                    WaitingBanner(name: who, deadline: model.turnDeadline)
                }
                if let result = model.result {
                    ResultPanel(result: result, onClose: onClose)
                } else if pendingCard != nil {
                    Button("Cancel") { pendingCard = nil }
                        .buttonStyle(.bordered)
                        .padding()
                    Text("Choose a target").font(.footnote).foregroundStyle(.secondary)
                } else {
                    CommandMenu(state: state, enabled: model.canAct, pickingCard: $pickingCard) { action in
                        Task { await model.act(action) }
                    }
                }
            } else if model.busy {
                ProgressView("Starting battle…").frame(maxHeight: .infinity)
            } else {
                VStack(spacing: 16) {
                    Text(model.errorMessage ?? "No battle.")
                    Button("Back to map", action: onClose).buttonStyle(.borderedProminent)
                }
                .frame(maxHeight: .infinity)
            }
        }
        .background(LinearGradient(
            colors: [(model.state?.isPvP == true ? Color.red : .indigo).opacity(0.35), .black.opacity(0.85)],
            startPoint: .top,
            endPoint: .bottom
        ))
        .onAppear { model.startPolling() }
        .onDisappear { model.stopPolling() }
        .foregroundStyle(.white)
        .sheet(isPresented: $pickingCard) {
            if let state = model.state {
                CardPicker(cards: state.yourCards, mp: state.you?.mp ?? 0) { card in
                    pickingCard = false
                    if card.needsEnemyTarget && state.enemies.count > 1 {
                        pendingCard = card
                    } else {
                        Task { await model.act(.card(ref: card.ref, target: nil)) }
                    }
                }
                .presentationDetents([.medium])
            }
        }
    }
}

private struct EnemyRow: View {
    let state: BattleState
    let picking: Bool
    let onPick: (BattleState.Combatant) -> Void

    var body: some View {
        HStack(spacing: 20) {
            ForEach(state.combatants.filter(\.isMonster)) { enemy in
                Button { onPick(enemy) } label: {
                    VStack(spacing: 6) {
                        MonsterSprite(name: enemy.name, alive: enemy.active, person: state.isPvP)
                        Text("\(enemy.name) · Lv \(enemy.level)").font(.caption.bold())
                        HPBar(fraction: enemy.hpFraction).frame(width: 90)
                        StatusIcons(statuses: enemy.statuses)
                    }
                }
                .buttonStyle(.plain)
                .disabled(!picking || !enemy.active)
                .overlay {
                    if picking && enemy.active {
                        RoundedRectangle(cornerRadius: 12).stroke(.yellow, lineWidth: 2).padding(-6)
                    }
                }
                .accessibilityLabel("\(enemy.name), \(enemy.hp) of \(enemy.maxHp) HP")
            }
        }
        .padding()
    }
}

/// Placeholder art until monster sprites exist: a shape tinted from the name.
private struct MonsterSprite: View {
    let name: String
    let alive: Bool
    var person = false

    var body: some View {
        // Stable across launches (hashValue is randomized per process).
        let hue = Double(name.unicodeScalars.reduce(0) { ($0 * 31 + Int($1.value)) % 360 }) / 360
        Image(systemName: person ? "person.crop.circle.fill" : "pawprint.circle.fill")
            .resizable()
            .scaledToFit()
            .frame(width: 84, height: 84)
            .foregroundStyle(Color(hue: hue, saturation: 0.6, brightness: 0.9))
            .opacity(alive ? 1 : 0.25)
            .scaleEffect(alive ? 1 : 0.8)
            .animation(.easeOut(duration: 0.4), value: alive)
    }
}

/// Party members and remote friends fighting alongside you.
private struct AlliesRow: View {
    let allies: [BattleState.Combatant]

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 14) {
                ForEach(allies) { ally in
                    VStack(alignment: .leading, spacing: 3) {
                        Text("\(ally.name) · Lv \(ally.level)").font(.caption.bold())
                        HPBar(fraction: ally.hpFraction).frame(width: 80)
                        if ally.fled {
                            Text("Fled").font(.caption2).foregroundStyle(.secondary)
                        } else if !ally.alive {
                            Text("Knocked out").font(.caption2).foregroundStyle(.secondary)
                        }
                    }
                    .opacity(ally.active ? 1 : 0.5)
                    .accessibilityElement(children: .combine)
                    .accessibilityLabel("\(ally.name), \(ally.hp) of \(ally.maxHp) HP")
                }
            }
            .padding(.horizontal)
        }
        .padding(.bottom, 6)
    }
}

/// "Waiting for Ana… 32 s": someone else's turn, with the time they have left.
private struct WaitingBanner: View {
    let name: String
    let deadline: Date?

    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { context in
            HStack {
                ProgressView().tint(.white)
                Text("Waiting for \(name)\u{2026}")
                if let deadline {
                    let left = max(0, Int(deadline.timeIntervalSince(context.date).rounded()))
                    Text("\(left) s").monospacedDigit().foregroundStyle(.secondary)
                }
            }
            .font(.footnote)
            .padding(.top, 4)
        }
    }
}

private struct HPBar: View {
    let fraction: Double

    var body: some View {
        GeometryReader { geo in
            ZStack(alignment: .leading) {
                Capsule().fill(.white.opacity(0.2))
                Capsule()
                    .fill(fraction > 0.5 ? .green : fraction > 0.2 ? .yellow : .red)
                    .frame(width: geo.size.width * max(0, min(1, fraction)))
            }
        }
        .frame(height: 8)
        .animation(.easeOut(duration: 0.3), value: fraction)
    }
}

private struct StatusIcons: View {
    let statuses: [BattleState.Combatant.Status]

    var body: some View {
        HStack(spacing: 4) {
            ForEach(statuses, id: \.type) { status in
                Text("\(BattleEvent.statusName(status.type)) \(status.turns)")
                    .font(.caption2)
                    .padding(.horizontal, 4)
                    .background(.white.opacity(0.15), in: Capsule())
            }
        }
    }
}

private struct BattleLog: View {
    let lines: [String]

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: 2) {
                    ForEach(Array(lines.enumerated()), id: \.offset) { index, line in
                        Text(line).font(.footnote).id(index)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(10)
            }
            .background(.black.opacity(0.35), in: RoundedRectangle(cornerRadius: 10))
            .padding(.horizontal)
            .onChange(of: lines.count) { _, count in
                withAnimation { proxy.scrollTo(count - 1, anchor: .bottom) }
            }
        }
    }
}

private struct PlayerBar: View {
    let combatant: BattleState.Combatant
    let round: Int

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text("You · Lv \(combatant.level)").font(.headline)
                Spacer()
                Text("Round \(round)").font(.caption).foregroundStyle(.secondary)
            }
            HStack {
                Text("HP \(combatant.hp)/\(combatant.maxHp)").font(.caption.monospacedDigit())
                HPBar(fraction: combatant.hpFraction)
            }
            HStack {
                Text("MP \(combatant.mp)/\(combatant.maxMp)").font(.caption.monospacedDigit())
                if combatant.shield > 0 { Label("\(combatant.shield)", systemImage: "shield.fill").font(.caption) }
                StatusIcons(statuses: combatant.statuses)
            }
        }
        .padding()
    }
}

private struct CommandMenu: View {
    let state: BattleState
    let enabled: Bool
    @Binding var pickingCard: Bool
    let send: (BattleAction) -> Void

    var body: some View {
        let columns = [GridItem(.flexible()), GridItem(.flexible())]
        LazyVGrid(columns: columns, spacing: 10) {
            command("Attack", "bolt.fill") {
                // With one enemy the server picks it; with several, attack the weakest.
                let target = state.enemies.count > 1 ? state.enemies.min(by: { $0.hp < $1.hp })?.id : nil
                send(.attack(target: target))
            }
            command("Cards", "rectangle.stack.fill") { pickingCard = true }
                .disabled(state.yourCards.isEmpty)
            command("Defend", "shield.lefthalf.filled") { send(.defend) }
            command("Flee", "figure.run") { send(.flee) }
                .disabled(!state.canFlee)
        }
        .disabled(!enabled)
        .padding()
    }

    private func command(_ title: String, _ icon: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Label(title, systemImage: icon).frame(maxWidth: .infinity).padding(.vertical, 8)
        }
        .buttonStyle(.borderedProminent)
        .tint(.indigo)
    }
}

private struct CardPicker: View {
    let cards: [BattleState.Card]
    let mp: Int
    let pick: (BattleState.Card) -> Void

    var body: some View {
        NavigationStack {
            List(cards) { card in
                Button { pick(card) } label: {
                    HStack {
                        VStack(alignment: .leading) {
                            Text(card.name).font(.headline)
                            Text(detail(card)).font(.caption).foregroundStyle(.secondary)
                        }
                        Spacer()
                        Text("×\(card.qty)").monospacedDigit()
                    }
                }
                .disabled(card.mpCost > mp)
            }
            .navigationTitle("Cards")
            .navigationBarTitleDisplayMode(.inline)
        }
    }

    private func detail(_ card: BattleState.Card) -> String {
        var parts = [card.tier.capitalized]
        if card.mpCost > 0 { parts.append("\(card.mpCost) MP") }
        if card.spentOnUse { parts.append(card.key ? "Key card: returns to the pool when used" : "spent on use") }
        return parts.joined(separator: " · ")
    }
}

private struct ResultPanel: View {
    let result: BattleResult
    let onClose: () -> Void

    var body: some View {
        VStack(spacing: 10) {
            Text(BattleEvent.outcomeTitle(result.outcome)).font(.title.bold())
            if result.won {
                if result.xp > 0 || result.currency > 0 {
                    Text("+\(result.xp) XP · +\(result.currency) coins").font(.headline)
                }
                if result.levelUp { Text("Level up! You are now level \(result.level).").foregroundStyle(.yellow) }
                if let key = result.keyCard {
                    Label("\(key.label) \(key.name)", systemImage: "sparkles").font(.headline).foregroundStyle(.yellow)
                }
                ForEach(result.loot, id: \.cardId) { loot in
                    Text("\(loot.name) ×\(loot.qty)").font(.subheadline)
                }
            }
            if let won = result.wonItem {
                Label("You took \(won.name) from your opponent.", systemImage: "hand.raised.fill")
                    .font(.headline)
                    .foregroundStyle(.yellow)
            }
            if let lost = result.lostItem {
                Label("You handed over \(lost.name).", systemImage: "hand.raised")
                    .font(.headline)
                    .foregroundStyle(.orange)
            }
            if !result.spent.isEmpty {
                Text("Used up: " + result.spent.map { "\($0.name) ×\($0.qty)" }.joined(separator: ", "))
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            Button("Back to map", action: onClose).buttonStyle(.borderedProminent).padding(.top, 6)
        }
        .padding()
        .frame(maxWidth: .infinity)
        .background(.black.opacity(0.5))
    }
}
