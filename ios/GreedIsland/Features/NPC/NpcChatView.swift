import SwiftUI

/// A conversation with an AI character. Reading is possible from afar; talking needs the
/// player to be there, which the server checks again.
struct NpcChatView: View {
    @Environment(\.dismiss) private var dismiss
    @Bindable var model: NpcsModel
    /// The character as it was when tapped, used if it drops out of view.
    let tapped: Npc
    /// Called when a gift was granted, so the Binder is reloaded.
    let onGift: () -> Void

    @State private var draft = ""
    @FocusState private var typing: Bool

    private var npc: Npc? { model.npc(tapped.npcId) }
    private var lines: [NpcLine] { model.conversations[tapped.npcId] ?? [] }
    private var waiting: Bool { model.waitingOn == tapped.npcId }

    var body: some View {
        NavigationStack {
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 10) {
                        Text("AI character. Replies are made up on the spot, and the game's staff can read this chat.")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                        if !tapped.greeting.isEmpty {
                            NpcBubble(line: NpcLine(.character, tapped.greeting), name: tapped.name)
                        }
                        ForEach(lines) { line in
                            NpcBubble(line: line, name: tapped.name)
                        }
                        if waiting {
                            ProgressView().padding(.horizontal, 12).accessibilityLabel("\(tapped.name) is thinking")
                        }
                        Color.clear.frame(height: 1).id("end")
                    }
                    .padding()
                }
                .onChange(of: lines.count) { _, _ in withAnimation { proxy.scrollTo("end") } }
                .onAppear { proxy.scrollTo("end") }
            }
            .safeAreaInset(edge: .bottom) { composer }
            .navigationTitle(tapped.name)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
            }
        }
        .onAppear { model.errorMessage = nil }
    }

    private var composer: some View {
        VStack(alignment: .leading, spacing: 6) {
            if let error = model.errorMessage {
                Text(error).font(.footnote).foregroundStyle(.red)
            }
            if let status {
                Text(status).font(.footnote).foregroundStyle(.secondary)
            }
            HStack(alignment: .bottom) {
                TextField("Say something", text: $draft, axis: .vertical)
                    .textFieldStyle(.roundedBorder)
                    .lineLimit(1 ... 4)
                    .focused($typing)
                Button { send() } label: { Image(systemName: "arrow.up.circle.fill").font(.title) }
                    .accessibilityLabel("Send")
                    .disabled(!canSend)
            }
        }
        .padding()
        .background(.bar)
    }

    private var canSend: Bool {
        guard let npc, npc.inRange, npc.turnsLeft > 0, model.waitingOn == nil else { return false }
        return NpcTalkRequest.clean(draft) != nil
    }

    private var status: String? {
        guard let npc, npc.inRange else { return "Get closer to talk." }
        if npc.turnsLeft == 0 { return "\(npc.name) has nothing more to say to you today." }
        let over = draft.trimmingCharacters(in: .whitespacesAndNewlines).utf16.count - NpcTalkRequest.maxLength
        if over > 0 { return "Too long by \(over)." }
        return npc.turnsLeft <= 3 ? "\(npc.turnsLeft) left today." : nil
    }

    private func send() {
        let text = draft
        draft = ""
        Task {
            switch await model.say(text, to: tapped.npcId) {
            case .failed:
                // Give the text back, unless the player has started another message.
                if draft.isEmpty { draft = text }
            case .replied:
                break
            case .gifted:
                Haptics.play("success")
                onGift()
            }
        }
    }
}

private struct NpcBubble: View {
    let line: NpcLine
    let name: String

    var body: some View {
        let mine = line.speaker == .player
        VStack(alignment: mine ? .trailing : .leading, spacing: 4) {
            Text(line.text)
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .background(mine ? Color.accentColor.opacity(0.25) : Color.secondary.opacity(0.18), in: RoundedRectangle(cornerRadius: 14))
            if let gift = line.gift {
                Label("\(name) gave you \(gift.qty) × \(gift.name). It's in your Binder.", systemImage: "gift.fill")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(.orange)
            }
        }
        .frame(maxWidth: .infinity, alignment: mine ? .trailing : .leading)
        .accessibilityElement(children: .combine)
        .accessibilityLabel("\(mine ? "You" : name): \(line.text)\(line.gift.map { ". Gift: \($0.qty) \($0.name)" } ?? "")")
    }
}
