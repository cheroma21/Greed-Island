import SwiftUI

/// Players next to you, friends and requests, ghost mode, and block/report.
struct PeopleView: View {
    @Bindable var model: SocialModel
    /// Opens a trade with a player proven next to you.
    var trade: (String) -> Void = { _ in }
    /// Challenges a player proven next to you to a PvP battle.
    var challenge: (String) -> Void = { _ in }
    /// The friend whose next battle you offered to join remotely, if any.
    var remoteOfferTo: String?
    /// Offers to join a friend's next battle remotely (nil leader id withdraws).
    var offerRemote: (String?) -> Void = { _ in }
    @State private var confirmingChallenge: NearbyPlayer?
    @State private var addName = ""
    @State private var reporting: ReportTarget?

    struct ReportTarget: Identifiable {
        let userId: String
        let username: String
        var id: String { userId }
    }

    var body: some View {
        NavigationStack {
            List {
                Section {
                    Toggle(isOn: Binding(get: { model.ghost }, set: { on in Task { await model.setGhost(on) } })) {
                        Label("Ghost mode", systemImage: "eye.slash")
                    }
                } footer: {
                    Text("In ghost mode friends can't see you on the map, nobody nearby can find you, and nobody can challenge you to a battle.")
                }

                if !model.partyInvites.isEmpty {
                    Section("Party invitations") {
                        ForEach(model.partyInvites) { inv in
                            VStack(alignment: .leading, spacing: 6) {
                                Text("\(inv.invitedBy) invited you to \(inv.leader)\u{2019}s party (\(inv.size) so far)")
                                HStack {
                                    Button("Join") { Task { await model.join(partyId: inv.partyId) } }
                                        .buttonStyle(.borderedProminent)
                                    Button("No thanks") { Task { await model.decline(partyId: inv.partyId) } }
                                        .buttonStyle(.bordered)
                                }
                                Text("Stay next to them: joining needs your phones to find each other.")
                                    .font(.caption).foregroundStyle(.secondary)
                            }
                        }
                    }
                }

                if let party = model.party {
                    PartySection(party: party, me: model.userId, isLeader: model.isLeader,
                                 kick: { id in Task { await model.kick(userId: id) } },
                                 leave: { Task { await model.leaveParty() } })
                }

                Section {
                    radioStatus
                    if model.nearby.isEmpty {
                        Text("Nobody found yet. Keep the app open next to the other player's phone.")
                            .foregroundStyle(.secondary)
                    }
                    ForEach(model.nearby) { player in
                        NearbyRow(
                            player: player,
                            invite: canInvite(player) ? { Task { await model.invite(userId: player.userId) } } : nil,
                            trade: player.together && !model.ghost ? { trade(player.userId) } : nil,
                            challenge: player.together && !model.ghost ? { confirmingChallenge = player } : nil
                        )
                            .contextMenu { actions(userId: player.userId, username: player.username, isFriend: player.friend) }
                            .swipeActions { swipe(userId: player.userId, username: player.username) }
                    }
                } header: {
                    Text("Next to you")
                }

                if !model.requests.isEmpty {
                    Section("Friend requests") {
                        ForEach(model.requests) { f in
                            HStack {
                                Text(f.username)
                                Spacer()
                                Button("Accept") { Task { await model.addFriend(userId: f.id) } }
                                    .buttonStyle(.borderedProminent)
                                Button("Decline") { Task { await model.removeFriend(userId: f.id) } }
                                    .buttonStyle(.bordered)
                            }
                        }
                    }
                }

                Section("Friends") {
                    if model.acceptedFriends.isEmpty {
                        Text("Add friends to see each other on the map.").foregroundStyle(.secondary)
                    }
                    ForEach(model.acceptedFriends) { f in
                        HStack {
                            Text(f.username)
                            Spacer()
                            if model.positions.contains(where: { $0.userId == f.id }) {
                                Image(systemName: "mappin.circle").foregroundStyle(.secondary)
                                    .accessibilityLabel("On the map")
                            }
                            if remoteOfferTo == f.id {
                                Button("Offered", systemImage: "checkmark") { offerRemote(nil) }
                                    .font(.caption)
                                    .buttonStyle(.borderedProminent)
                                    .accessibilityHint("Withdraws your offer to join their next battle")
                            } else {
                                Button("Join their battle") { offerRemote(f.id) }
                                    .font(.caption)
                                    .buttonStyle(.bordered)
                                    .accessibilityHint("They can bring you into their next battle with a remote party card")
                            }
                        }
                        .swipeActions { swipe(userId: f.id, username: f.username) }
                        .contextMenu { actions(userId: f.id, username: f.username, isFriend: true) }
                    }
                    ForEach(model.invited) { f in
                        HStack {
                            Text(f.username)
                            Spacer()
                            Text("Request sent").font(.caption).foregroundStyle(.secondary)
                        }
                        .swipeActions {
                            Button("Cancel", role: .destructive) { Task { await model.removeFriend(userId: f.id) } }
                        }
                    }
                    HStack {
                        TextField("Add by username", text: $addName)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .onSubmit(sendRequest)
                        Button("Add", action: sendRequest).disabled(addName.trimmingCharacters(in: .whitespaces).isEmpty)
                    }
                }

                if !model.blocked.isEmpty {
                    Section("Blocked") {
                        ForEach(model.blocked) { f in
                            HStack {
                                Text(f.username)
                                Spacer()
                                Button("Unblock") { Task { await model.removeFriend(userId: f.id) } }
                            }
                        }
                    }
                }
            }
            .navigationTitle("People")
            .navigationBarTitleDisplayMode(.inline)
            .refreshable {
                await model.refreshFriends()
                await model.refreshNearby()
            }
            .task { await model.refreshFriends() }
            .safeAreaInset(edge: .bottom) { messages }
            .confirmationDialog(
                "Challenge \(confirmingChallenge?.username ?? "")?",
                isPresented: Binding(get: { confirmingChallenge != nil }, set: { if !$0 { confirmingChallenge = nil } }),
                titleVisibility: .visible
            ) {
                Button("Challenge") {
                    if let player = confirmingChallenge { challenge(player.userId) }
                    confirmingChallenge = nil
                }
            } message: {
                Text("Both Decks lock until they answer. The loser hands the winner one item they used in the fight.")
            }
            .sheet(item: $reporting) { target in
                ReportSheet(username: target.username) { reason, note in
                    await model.report(userId: target.userId, reason: reason, note: note)
                }
            }
        }
    }

    private func canInvite(_ player: NearbyPlayer) -> Bool {
        guard player.together, model.canInvite else { return false }
        let inParty = model.party?.members.contains { $0.userId == player.userId } ?? false
        let invited = model.party?.invited.contains { $0.userId == player.userId } ?? false
        return !inParty && !invited
    }

    private func sendRequest() {
        let name = addName
        addName = ""
        Task { await model.addFriend(username: name) }
    }

    @ViewBuilder
    private var radioStatus: some View {
        switch model.proximity.radio {
        case .off:
            Label("Turn on Bluetooth to find players next to you.", systemImage: "antenna.radiowaves.left.and.right.slash")
        case .unauthorized:
            Label("Allow Bluetooth for Greed Island in Settings to find players next to you.", systemImage: "antenna.radiowaves.left.and.right.slash")
        case .unsupported:
            Label("This device can't search for players over Bluetooth.", systemImage: "antenna.radiowaves.left.and.right.slash")
        case .on, .unknown:
            EmptyView()
        }
    }

    @ViewBuilder
    private var messages: some View {
        if let error = model.errorMessage {
            Text(error).font(.footnote).foregroundStyle(.red).padding(8)
                .frame(maxWidth: .infinity).background(.bar)
        } else if let notice = model.notice {
            Text(notice).font(.footnote).padding(8)
                .frame(maxWidth: .infinity).background(.bar)
        }
    }

    @ViewBuilder
    private func actions(userId: String, username: String, isFriend: Bool) -> some View {
        if isFriend {
            Button("Remove friend", systemImage: "person.badge.minus") { Task { await model.removeFriend(userId: userId) } }
        } else {
            Button("Add friend", systemImage: "person.badge.plus") { Task { await model.addFriend(userId: userId) } }
        }
        Button("Report", systemImage: "exclamationmark.bubble") { reporting = ReportTarget(userId: userId, username: username) }
        Button("Block", systemImage: "hand.raised", role: .destructive) { Task { await model.block(userId: userId) } }
    }

    @ViewBuilder
    private func swipe(userId: String, username: String) -> some View {
        Button("Block", role: .destructive) { Task { await model.block(userId: userId) } }
        Button("Report") { reporting = ReportTarget(userId: userId, username: username) }
            .tint(.orange)
    }
}

private struct NearbyRow: View {
    let player: NearbyPlayer
    let invite: (() -> Void)?
    let trade: (() -> Void)?
    let challenge: (() -> Void)?

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                Text(player.username).font(.headline)
                if player.friend {
                    Image(systemName: "star.fill").foregroundStyle(.yellow).accessibilityLabel("Friend")
                }
                Spacer()
                Text("Lv \(player.level)").foregroundStyle(.secondary)
            }
            if player.together {
                HStack {
                    Label("Together", systemImage: "checkmark.seal.fill").font(.caption).foregroundStyle(.green)
                    Spacer()
                    if let trade {
                        Button("Trade", action: trade)
                            .font(.caption)
                            .buttonStyle(.bordered)
                    }
                    if let challenge {
                        Button("Challenge", action: challenge)
                            .font(.caption)
                            .buttonStyle(.bordered)
                            .tint(.red)
                    }
                    if let invite {
                        Button("Invite to party", action: invite)
                            .font(.caption)
                            .buttonStyle(.bordered)
                    }
                }
            } else if let reason = player.reason {
                Text(reason).font(.caption).foregroundStyle(.secondary)
            }
        }
        .accessibilityElement(children: .contain)
    }
}

private struct PartySection: View {
    let party: Party
    let me: String?
    let isLeader: Bool
    let kick: (String) -> Void
    let leave: () -> Void

    var body: some View {
        Section {
            if let challenge = party.challenge {
                Label("Playing: \(challenge.title)", systemImage: "sparkles")
                    .foregroundStyle(.orange)
            }
            ForEach(party.members) { m in
                HStack {
                    if m.leader {
                        Image(systemName: "crown.fill").foregroundStyle(.yellow).accessibilityLabel("Leader")
                    }
                    Text(m.userId == me ? "\(m.username) (you)" : m.username)
                    Spacer()
                    Text("Lv \(m.level)").foregroundStyle(.secondary)
                    if m.userId != me {
                        Image(systemName: m.together ? "checkmark.seal.fill" : "location.slash")
                            .foregroundStyle(m.together ? .green : .secondary)
                            .accessibilityLabel(m.together ? "With you" : (m.reason ?? "Not with you"))
                    }
                }
                .swipeActions {
                    if isLeader && m.userId != me {
                        Button("Remove", role: .destructive) { kick(m.userId) }
                    }
                }
            }
            ForEach(party.invited) { i in
                HStack {
                    Text(i.username).foregroundStyle(.secondary)
                    Spacer()
                    Text("Invited").font(.caption).foregroundStyle(.secondary)
                }
                .swipeActions {
                    if isLeader { Button("Cancel", role: .destructive) { kick(i.userId) } }
                }
            }
            Button(isLeader ? "Break up party" : "Leave party", role: .destructive, action: leave)
        } header: {
            Text("Your party (\(party.members.count)/\(party.maxSize))")
        } footer: {
            Text(isLeader
                 ? "You lead: you start group challenges and receive their Key card. Members with you get bonus loot. Invite players standing next to you."
                 : "The leader starts group challenges. Stay with them to share the bonus loot.")
        }
    }
}

private struct ReportSheet: View {
    let username: String
    let send: (ReportReason, String) async -> Bool
    @Environment(\.dismiss) private var dismiss
    @State private var reason: ReportReason = .harassment
    @State private var note = ""
    @State private var sending = false

    var body: some View {
        NavigationStack {
            Form {
                Picker("Reason", selection: $reason) {
                    ForEach(ReportReason.allCases) { Text($0.label).tag($0) }
                }
                Section {
                    TextField("What happened? (optional)", text: $note, axis: .vertical)
                        .lineLimit(3...6)
                        .onChange(of: note) { _, new in if new.count > 500 { note = String(new.prefix(500)) } }
                } footer: {
                    Text("Reports go to the moderators. \(username) isn't told who reported them. Block them too if you don't want to see them.")
                }
            }
            .navigationTitle("Report \(username)")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Send") {
                        sending = true
                        Task {
                            if await send(reason, note) { dismiss() }
                            sending = false
                        }
                    }
                    .disabled(sending)
                }
            }
        }
        .presentationDetents([.medium])
    }
}
