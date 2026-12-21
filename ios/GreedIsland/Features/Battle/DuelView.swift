import SwiftUI

/// A pending PvP challenge. The challenged player sees the challenger's Deck as tier
/// counts (never the cards) and accepts or declines; the challenger waits or withdraws.
/// Both Decks stay locked until it is answered or lapses.
struct DuelView: View {
    let challenge: PvPState.Challenge
    let busy: Bool
    let errorMessage: String?
    let accept: () -> Void
    let cancel: () -> Void

    var body: some View {
        VStack(spacing: 16) {
            Text(challenge.role == .challenged
                 ? "\(challenge.opponent.username) challenges you"
                 : "Waiting for \(challenge.opponent.username)")
                .font(.title2.bold())
                .multilineTextAlignment(.center)

            HStack(alignment: .top, spacing: 24) {
                FighterColumn(title: "You", fighter: challenge.you)
                FighterColumn(title: challenge.opponent.username, fighter: challenge.opponent)
            }

            if let expires = challenge.expiresDate {
                TimelineView(.periodic(from: .now, by: 1)) { context in
                    let left = max(0, Int(expires.timeIntervalSince(context.date).rounded()))
                    Text("Lapses in \(left / 60):\(String(format: "%02d", left % 60))")
                        .font(.footnote.monospacedDigit())
                        .foregroundStyle(.secondary)
                }
            }

            Text("Levels are pulled toward each other and nobody can flee. The loser hands the winner one item they used in the fight. Your Deck is locked until this is answered.")
                .font(.caption)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)

            if let errorMessage {
                Text(errorMessage).font(.footnote).foregroundStyle(.red)
            }

            HStack {
                if challenge.role == .challenged {
                    Button("Decline", role: .cancel, action: cancel).buttonStyle(.bordered)
                    Button("Accept", action: accept).buttonStyle(.borderedProminent).tint(.red)
                } else {
                    Button("Withdraw challenge", role: .cancel, action: cancel).buttonStyle(.bordered)
                }
            }
            .disabled(busy)
        }
        .padding()
    }
}

private struct FighterColumn: View {
    let title: String
    let fighter: PvPState.Fighter

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title).font(.headline)
            Text("Level \(fighter.level)").font(.subheadline).foregroundStyle(.secondary)
            if fighter.tiers.total == 0 {
                Text("Empty Deck").font(.caption).foregroundStyle(.secondary)
            }
            ForEach(fighter.tiers.lines, id: \.tier) { line in
                Text("\(line.tier) ×\(line.count)").font(.caption.monospacedDigit())
            }
        }
        .frame(minWidth: 120, alignment: .leading)
        .accessibilityElement(children: .combine)
    }
}
