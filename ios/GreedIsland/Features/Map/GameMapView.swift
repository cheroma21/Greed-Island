import CoreLocation
import MapKit
import SwiftUI

/// The world map with the player's avatar. Uses MapKit until the Mapbox account exists;
/// everything map-specific stays inside this file so swapping renderers is local.
struct GameMapView: View {
    @Environment(AppModel.self) private var model
    @State private var camera: MapCameraPosition = .userLocation(fallback: .region(Self.batonRouge))
    @State private var showingCards = false
    @State private var showingBattle = false
    @State private var selected: Selection?
    @State private var showingChallengeList = false
    @State private var showingChallenge = false
    @State private var showingPeople = false
    @State private var showingTrade = false
    @State private var showingShops = false
    @State private var talkingTo: Npc?
    @State private var finaleScreen = FinaleScreen.closed

    /// `changing` covers the moment screens take to close, so nothing else opens then.
    enum FinaleScreen { case closed, changing, open }

    /// A monster or lair the player tapped, waiting for "Fight".
    enum Selection: Identifiable, Equatable {
        case spawn(NearbyWorld.Spawn)
        case lair(NearbyWorld.Lair)

        var id: String {
            switch self {
            case let .spawn(s): return s.id
            case let .lair(l): return l.id
            }
        }
    }

    static let batonRouge = MKCoordinateRegion(
        center: CLLocationCoordinate2D(latitude: 30.4515, longitude: -91.1871),
        span: MKCoordinateSpan(latitudeDelta: 0.05, longitudeDelta: 0.05)
    )

    var body: some View {
        let location = model.location
        let social = model.social
        ZStack(alignment: .top) {
            Map(position: $camera, interactionModes: [.zoom, .rotate, .pitch]) {
                // Activity heat sits under everything else. Thin areas are never shown.
                if let heat = social.heat {
                    ForEach(heat.zones) { zone in
                        MapCircle(center: CLLocationCoordinate2D(latitude: zone.lat, longitude: zone.lng), radius: heat.radiusMeters)
                            .foregroundStyle(HeatStyle.color(zone.level).opacity(0.22))
                    }
                }
                ForEach(social.positions) { friend in
                    Annotation(friend.username, coordinate: CLLocationCoordinate2D(latitude: friend.lat, longitude: friend.lng)) {
                        FriendMarker()
                    }
                }
                if let coordinate = location.coordinate {
                    Annotation("You", coordinate: coordinate, anchor: .center) {
                        AvatarMarker()
                    }
                    .annotationTitles(.hidden)
                }
                ForEach(model.spawns.world?.spawns ?? []) { spawn in
                    Annotation(spawn.name, coordinate: CLLocationCoordinate2D(latitude: spawn.lat, longitude: spawn.lng)) {
                        Button { selected = .spawn(spawn) } label: {
                            SpawnMarker(rank: spawn.rank, inRange: spawn.inRange)
                        }
                        .accessibilityLabel("\(spawn.name), level \(spawn.level), \(Int(spawn.distanceM)) meters away")
                    }
                }
                ForEach(model.spawns.world?.lairs ?? []) { lair in
                    Annotation(lair.name, coordinate: CLLocationCoordinate2D(latitude: lair.lat, longitude: lair.lng)) {
                        Button { selected = .lair(lair) } label: {
                            LairMarker(available: lair.availableAt == nil, inRange: lair.inRange)
                        }
                        .accessibilityLabel("\(lair.name) lair, \(Int(lair.distanceM)) meters away")
                    }
                }
                ForEach(model.npcs.npcs) { npc in
                    Annotation(npc.name, coordinate: CLLocationCoordinate2D(latitude: npc.lat, longitude: npc.lng)) {
                        Button { talkingTo = npc } label: { NpcMarker(inRange: npc.inRange) }
                            .accessibilityLabel(npc.inRange ? "Talk to \(npc.name)" : "\(npc.name), too far away to talk")
                    }
                }
            }
            .mapStyle(.standard(elevation: .realistic, emphasis: .muted, pointsOfInterest: .excludingAll, showsTraffic: false))
            .mapControls { MapCompass() }
            .ignoresSafeArea()

            VStack(alignment: .leading, spacing: 0) {
                if location.speedLocked {
                    SpeedLockBanner()
                } else if location.authorization == .denied || location.authorization == .restricted {
                    Banner(text: "Location is off. Turn it on in Settings to play.", systemImage: "location.slash")
                }
                FinalePill(model: model.finale) { openFinale() }.padding(.leading).padding(.top, 8)
                LiveEventPills(events: model.spawns.world?.events ?? [])
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .overlay(alignment: .bottomLeading) {
            Button { showingCards = true } label: {
                Image(systemName: "rectangle.stack.fill")
                    .font(.title)
                    .padding(14)
                    .background(.ultraThinMaterial, in: Circle())
            }
            .accessibilityLabel("Binder and Deck")
            .padding()
        }
        .modifier(PlacesLayer(model: model, showingShops: $showingShops, talkingTo: $talkingTo))
        .modifier(FinaleLayer(
            model: model,
            screen: finaleScreen,
            busy: showingBattle || showingTrade || showingChallenge,
            open: { openFinale(byItself: true) },
            close: { closeFinale() }
        ))
        .overlay(alignment: .topTrailing) {
            Button { showingPeople = true } label: {
                Image(systemName: social.ghost ? "eye.slash.circle.fill" : "person.2.circle.fill")
                    .font(.largeTitle)
                    .overlay(alignment: .topTrailing) {
                        if !social.nearby.isEmpty || !social.requests.isEmpty || !social.partyInvites.isEmpty {
                            Text("\(social.nearby.count + social.requests.count + social.partyInvites.count)")
                                .font(.caption2.bold())
                                .padding(4)
                                .background(.red, in: Circle())
                                .foregroundStyle(.white)
                        }
                    }
            }
            .accessibilityLabel(social.ghost ? "People, ghost mode on" : "People")
            .padding()
            .padding(.top, 60)
        }
        .sheet(isPresented: $showingPeople) {
            PeopleView(
                model: social,
                trade: { userId in
                    showingPeople = false
                    showingTrade = true
                    Task { await model.trade.open(with: userId) }
                },
                challenge: { userId in
                    showingPeople = false
                    Task { await model.duel.challenge(userId) }
                },
                remoteOfferTo: model.duel.remote.offer?.leaderId,
                offerRemote: { leaderId in
                    Task {
                        if let leaderId { await model.duel.offerToJoin(leaderId) } else { await model.duel.withdrawOffer() }
                    }
                }
            )
            .presentationDetents([.medium, .large])
        }
        .fullScreenCover(isPresented: $showingTrade) {
            TradeView(model: model.trade, inventory: model.inventory) {
                showingTrade = false
                model.trade.reset()
                model.trade.startWatching()
            }
            .safeAreaInset(edge: .top, spacing: 0) { FinaleJoinBar(model: model.finale) { openFinale() } }
        }
        .onChange(of: model.trade.isOpen) { _, open in
            // Someone opened a trade with you: show it.
            if open && !showingTrade && finaleScreen == .closed {
                closePlaces()
                showingTrade = true
            }
        }
        .sheet(isPresented: $showingCards) {
            InventoryView(model: model.inventory)
        }
        .sheet(item: $selected) { selection in
            let partySize = social.isLeader ? (social.party?.members.count ?? 1) : 1
            EncounterSheet(selection: selection, partySize: partySize, remote: model.duel.remote) { target, withParty, remote in
                selected = nil
                showingBattle = true
                Task { await model.battle.start(target, withParty: withParty, remote: remote) }
            }
            .presentationDetents(partySize > 1 || model.duel.remote.canBringFriends ? [.medium] : [.height(220)])
        }
        .sheet(item: Binding(
            get: { showingBattle || showingTrade || finaleScreen != .closed ? nil : model.duel.challenge },
            set: { _ in }
        )) { challenge in
            DuelView(
                challenge: challenge,
                busy: model.duel.busy,
                errorMessage: model.duel.errorMessage,
                accept: {
                    Task {
                        guard let response = await model.duel.accept() else { return }
                        model.battle.show(response)
                        // Let the challenge sheet finish closing before the battle opens.
                        try? await Task.sleep(for: .milliseconds(400))
                        showingBattle = true
                    }
                },
                cancel: { Task { await model.duel.cancel() } }
            )
            .presentationDetents([.medium])
            .interactiveDismissDisabled()
        }
        .fullScreenCover(isPresented: $showingBattle) {
            BattleView(model: model.battle) {
                showingBattle = false
                model.battle.reset()
                Task {
                    await model.spawns.refresh()
                    await model.inventory.load()
                }
            }
            .safeAreaInset(edge: .top, spacing: 0) { FinaleJoinBar(model: model.finale, inFight: true) { openFinale() } }
        }
        .overlay(alignment: .bottom) {
            ChallengeButton(
                count: model.challenges.here.count,
                openTitle: showingChallenge ? nil : model.challenge.session?.title
            ) {
                if model.challenge.isOpen { showingChallenge = true } else { showingChallengeList = true }
            }
            .padding(.bottom, 24)
        }
        .sheet(isPresented: $showingChallengeList) {
            ChallengeListSheet(challenges: model.challenges.here) { challenge in
                showingChallengeList = false
                showingChallenge = true
                Task { await model.challenge.start(challengeId: challenge.challengeId) }
            }
            .presentationDetents([.medium, .large])
        }
        .fullScreenCover(isPresented: $showingChallenge) {
            ChallengeView(model: model.challenge) {
                showingChallenge = false
                // Closing mid-session keeps it open to resume; a finished one is cleared.
                if model.challenge.finalResult != nil || model.challenge.session == nil {
                    model.challenge.reset()
                }
                Task {
                    await model.challenges.refresh()
                    await model.inventory.load()
                }
            }
            .safeAreaInset(edge: .top, spacing: 0) { FinaleJoinBar(model: model.finale) { openFinale() } }
        }
        .overlay(alignment: .bottomTrailing) {
            Menu {
                Button("Recenter") { camera = .userLocation(fallback: .region(Self.batonRouge)) }
                Toggle("Ghost mode", isOn: Binding(get: { social.ghost }, set: { on in Task { await social.setGhost(on) } }))
                Button("Sign out", role: .destructive) { Task { await model.signOut() } }
            } label: {
                Image(systemName: "ellipsis.circle.fill").font(.largeTitle)
            }
            .padding()
        }
        .onAppear {
            location.requestPermission()
            location.start()
            model.spawns.start()
            model.challenges.start()
            model.shops.start()
            model.npcs.start()
            model.finale.start()
            social.start()
            model.trade.startWatching()
            // Opens a battle this player was pulled into: an accepted challenge, the
            // party leader's fight, or a friend's fight joined remotely.
            model.duel.startWatching {
                if !showingBattle && !showingChallenge && finaleScreen == .closed, await model.battle.resume() {
                    // The event may have opened while the server was answering.
                    guard finaleScreen == .closed else { return }
                    if closePlaces() {
                        // Let the shop or chat finish closing before the battle opens.
                        try? await Task.sleep(for: .milliseconds(400))
                    }
                    showingBattle = true
                }
            }
        }
        .onDisappear {
            // The finale keeps running: its own screen covers this one. Signing out stops it.
            model.shops.stop()
            model.npcs.stop()
            model.spawns.stop()
            model.challenges.stop()
            social.stop()
            model.trade.stopWatching()
            model.duel.stopWatching()
        }
        .task {
            // Reopen a battle left running when the app was closed.
            if await model.battle.resume() {
                if finaleScreen == .closed { showingBattle = true }
            } else if await model.challenge.resume() {
                if finaleScreen == .closed { showingChallenge = true }
            }
        }
    }

    /// Closes whatever is open, then shows the event. Battles, trades and challenges stay
    /// open on the server and can be picked up again after.
    /// `byItself`: not from a tap. A battle may have closed only just now, and a screen opened
    /// over one that is still closing can be lost.
    private func openFinale(byItself: Bool = false) {
        guard finaleScreen == .closed else { return }
        let wasOpen = closePlaces() || byItself || showingCards || showingPeople || showingChallengeList || selected != nil
            || showingBattle || showingTrade || showingChallenge || model.duel.challenge != nil
        finaleScreen = .changing
        showingCards = false
        showingPeople = false
        showingChallengeList = false
        selected = nil
        if showingBattle {
            showingBattle = false
            model.battle.reset()
        }
        if showingTrade {
            showingTrade = false
            model.trade.reset()
            model.trade.startWatching()
        }
        if showingChallenge {
            showingChallenge = false
            if model.challenge.finalResult != nil { model.challenge.reset() }
        }
        Task {
            if wasOpen { try? await Task.sleep(for: .milliseconds(600)) }
            finaleScreen = .open
        }
    }

    /// Goes back to the map, or to the battle or trade that was left for the event.
    private func closeFinale() {
        finaleScreen = .changing
        Task {
            // Let the event screen finish closing before anything else opens.
            try? await Task.sleep(for: .milliseconds(600))
            finaleScreen = .closed
            await model.inventory.load()
            let inBattle = await model.battle.resume()
            // The player may have gone back in, or on to something else, meanwhile.
            guard finaleScreen == .closed, !showingBattle, !showingTrade, !showingChallenge else { return }
            if inBattle || model.trade.isOpen {
                closePlaces()
                if inBattle { showingBattle = true } else { showingTrade = true }
            }
        }
    }

    /// Closes the shop and character screens. Returns whether one was open.
    @discardableResult
    private func closePlaces() -> Bool {
        let wasOpen = showingShops || talkingTo != nil
        showingShops = false
        talkingTo = nil
        return wasOpen
    }
}

/// The shop button, and the shop and character screens. Kept out of the map's body, which
/// is already large for the Swift type checker.
private struct PlacesLayer: ViewModifier {
    let model: AppModel
    @Binding var showingShops: Bool
    @Binding var talkingTo: Npc?

    func body(content: Content) -> some View {
        content
            .overlay(alignment: .bottomLeading) {
                if !model.shops.shops.isEmpty {
                    Button { showingShops = true } label: {
                        Image(systemName: "storefront.fill")
                            .font(.title2)
                            .padding(14)
                            .background(.ultraThinMaterial, in: Circle())
                    }
                    .accessibilityLabel("Shops in this neighborhood")
                    .padding()
                    // Sits above the Binder button.
                    .padding(.bottom, 68)
                }
            }
            .sheet(isPresented: $showingShops) {
                ShopView(model: model.shops) { Task { await model.inventory.load() } }
            }
            .sheet(item: $talkingTo) { npc in
                NpcChatView(model: model.npcs, tapped: npc) { Task { await model.inventory.load() } }
            }
    }
}

/// The event screen. Opens by itself when the event starts, unless the player is in the
/// middle of something that could cost them.
private struct FinaleLayer: ViewModifier {
    let model: AppModel
    let screen: GameMapView.FinaleScreen
    /// In a battle, trade or challenge.
    let busy: Bool
    let open: () -> Void
    let close: () -> Void

    @Environment(\.scenePhase) private var scenePhase
    /// The start it last opened for, so leaving doesn't bring it straight back.
    @State private var openedFor: Date?

    func body(content: Content) -> some View {
        content
            .fullScreenCover(isPresented: Binding(
                get: { screen == .open },
                set: { if !$0, screen == .open { close() } }
            )) {
                FinaleView(model: model.finale) { close() }
            }
            .onChange(of: model.finale.isLive && !busy, initial: true) { _, ready in
                guard ready, let start = model.finale.status?.startsAt, openedFor != start else { return }
                openedFor = start
                open()
            }
            .onChange(of: scenePhase) { _, phase in
                if phase == .active { model.finale.start() }
            }
    }
}

/// Names the live events the player is standing in and when they end.
private struct LiveEventPills: View {
    let events: [LiveEvent]

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(events.filter { $0.isLive() }, id: \.self) { event in
                Label("\(event.name) · until \(event.endsLabel())", systemImage: "party.popper.fill")
                    .font(.footnote.weight(.semibold))
                    .lineLimit(2)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 14))
            }
        }
        .padding(.leading)
        // Leaves room for the People button.
        .padding(.trailing, 80)
        .padding(.top, 8)
    }
}

private struct NpcMarker: View {
    let inRange: Bool

    var body: some View {
        Image(systemName: "bubble.left.circle.fill")
            .font(.system(size: 32))
            .foregroundStyle(.white, .teal)
            .opacity(inRange ? 1 : 0.55)
            .shadow(radius: inRange ? 4 : 0)
    }
}

private struct AvatarMarker: View {
    var body: some View {
        ZStack {
            Circle().fill(.orange.opacity(0.25)).frame(width: 44, height: 44)
            Circle().fill(.orange).frame(width: 22, height: 22)
                .overlay(Circle().stroke(.white, lineWidth: 3))
        }
    }
}

private struct FriendMarker: View {
    var body: some View {
        Image(systemName: "person.circle.fill")
            .font(.system(size: 28))
            .foregroundStyle(.white, .blue)
            .shadow(radius: 3)
    }
}

private enum HeatStyle {
    static func color(_ level: HeatZones.Zone.Level) -> Color {
        switch level {
        case .low: return .yellow
        case .medium: return .orange
        case .high: return .red
        }
    }
}

private struct SpawnMarker: View {
    let rank: String
    let inRange: Bool

    var body: some View {
        Image(systemName: rank == "boss" ? "flame.circle.fill" : rank == "elite" ? "star.circle.fill" : "pawprint.circle.fill")
            .font(.system(size: 30))
            .foregroundStyle(.white, rank == "normal" ? .green : rank == "elite" ? .purple : .red)
            .opacity(inRange ? 1 : 0.55)
            .shadow(radius: inRange ? 4 : 0)
    }
}

private struct LairMarker: View {
    let available: Bool
    let inRange: Bool

    var body: some View {
        Image(systemName: "building.columns.circle.fill")
            .font(.system(size: 34))
            .foregroundStyle(.white, available ? .red : .gray)
            .opacity(inRange ? 1 : 0.6)
    }
}

/// Details of a tapped monster or lair, with Fight when it is close enough. A party
/// leader can bring the party; with a remote party card, up to two friends who offered.
private struct EncounterSheet: View {
    let selection: GameMapView.Selection
    /// The party's size when this player leads one, else 1.
    let partySize: Int
    let remote: RemoteState
    let onFight: (BattleTarget, Bool, [String]) -> Void

    @State private var bringParty = true
    @State private var picked: Set<String> = []

    private func fight(_ target: BattleTarget) {
        onFight(target, partySize > 1 && bringParty, remote.ready.map(\.userId).filter(picked.contains))
    }

    var body: some View {
        VStack(spacing: 12) {
            switch selection {
            case let .spawn(spawn):
                Text(spawn.name).font(.title2.bold())
                Text("Level \(spawn.level) · \(spawn.rank.capitalized) · \(Int(spawn.distanceM)) m away")
                    .foregroundStyle(.secondary)
                fightButton(enabled: spawn.inRange, hint: "Get closer to fight") { fight(.spawn(spawn.spawnId)) }
            case let .lair(lair):
                Text(lair.name).font(.title2.bold())
                Text("\(lair.monsterName) · Level \(lair.level) · \(Int(lair.distanceM)) m away")
                    .foregroundStyle(.secondary)
                if lair.availableAt != nil {
                    Text("Empty for now. Come back later.").foregroundStyle(.secondary)
                } else {
                    fightButton(enabled: lair.inRange, hint: "Get closer to fight") { fight(.lair(lair.lairId)) }
                }
            }
            if partySize > 1 {
                Toggle("Bring my party (members here with you)", isOn: $bringParty)
            }
            if remote.canBringFriends {
                VStack(alignment: .leading, spacing: 6) {
                    Text("Remote friends (\(remote.usesLeft) uses left today, spends a remote party card)")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    ForEach(remote.ready) { friend in
                        Toggle("\(friend.username) · Lv \(friend.level)", isOn: Binding(
                            get: { picked.contains(friend.userId) },
                            set: { on in
                                if on && picked.count < 2 { picked.insert(friend.userId) } else if !on { picked.remove(friend.userId) }
                            }
                        ))
                    }
                }
            }
            Text("Your Deck is locked during the fight. Cards you use may be spent, win or lose.")
                .font(.caption)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
        }
        .padding()
    }

    @ViewBuilder
    private func fightButton(enabled: Bool, hint: String, action: @escaping () -> Void) -> some View {
        Button("Fight", action: action)
            .buttonStyle(.borderedProminent)
            .disabled(!enabled)
        if !enabled { Text(hint).font(.footnote).foregroundStyle(.secondary) }
    }
}

/// "Challenge here" when the player stands at one, or "Continue" for an open session.
private struct ChallengeButton: View {
    let count: Int
    let openTitle: String?
    let action: () -> Void

    var body: some View {
        if openTitle != nil || count > 0 {
            Button(action: action) {
                Label(
                    openTitle.map { "Continue: \($0)" } ?? (count == 1 ? "Challenge here" : "\(count) challenges here"),
                    systemImage: "sparkles"
                )
                .font(.headline)
                .padding(.horizontal, 18)
                .padding(.vertical, 12)
                .background(.yellow, in: Capsule())
                .foregroundStyle(.black)
                .shadow(radius: 6)
            }
        }
    }
}

/// The challenges at this spot, each with Start or the reason it can't start yet.
private struct ChallengeListSheet: View {
    let challenges: [ChallengeSummary]
    let start: (ChallengeSummary) -> Void

    var body: some View {
        NavigationStack {
            List(challenges) { c in
                VStack(alignment: .leading, spacing: 6) {
                    Text(c.title).font(.headline)
                    if !c.intro.isEmpty { Text(c.intro).font(.subheadline).foregroundStyle(.secondary) }
                    HStack(spacing: 12) {
                        if c.steps > 0 { Label("\(c.steps) stops", systemImage: "map") }
                        if c.groupMin > 1 { Label("Party of \(c.groupMin)+", systemImage: "person.3") }
                        if c.daylightOnly { Label("Daylight", systemImage: "sun.max") }
                    }
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    if c.canStart {
                        Button("Start") { start(c) }.buttonStyle(.borderedProminent)
                    } else if let reason = c.reason {
                        Text(reason).font(.footnote).foregroundStyle(.secondary)
                    }
                }
                .padding(.vertical, 4)
            }
            .navigationTitle("Challenges here")
            .navigationBarTitleDisplayMode(.inline)
        }
    }
}

private struct SpeedLockBanner: View {
    var body: some View {
        Banner(text: "Moving too fast to play. Game paused until you slow down.", systemImage: "car.fill")
    }
}

private struct Banner: View {
    let text: String
    let systemImage: String

    var body: some View {
        Label(text, systemImage: systemImage)
            .font(.callout.weight(.semibold))
            .padding(12)
            .frame(maxWidth: .infinity)
            .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 12))
            .padding()
    }
}
