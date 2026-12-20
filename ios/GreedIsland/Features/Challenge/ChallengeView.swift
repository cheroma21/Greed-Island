import SwiftUI

/// The full-screen challenge: a header with time, attempts and chain check-ins, then the
/// web bundle or native module. Closing keeps the session open to resume later.
struct ChallengeView: View {
    @Bindable var model: ChallengeModel
    /// Called to dismiss. The caller resets the model once the session is over.
    let onClose: () -> Void

    @State private var confirmingGiveUp = false

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                if let session = model.session {
                    ChallengeHeader(model: model, session: session)
                    Divider()
                    content(for: session)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if model.busy {
                    ProgressView("Opening challenge…").frame(maxHeight: .infinity)
                } else {
                    ContentUnavailableView(
                        "No challenge open",
                        systemImage: "sparkles",
                        description: Text(model.errorMessage ?? "")
                    )
                }
            }
            .navigationTitle(model.session?.title ?? "Challenge")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close", action: onClose)
                }
                if model.session != nil, model.finalResult == nil {
                    ToolbarItem(placement: .primaryAction) {
                        Menu {
                            Button("Give up", role: .destructive) { confirmingGiveUp = true }
                        } label: {
                            Image(systemName: "ellipsis.circle")
                        }
                    }
                }
            }
            .confirmationDialog("Give up this challenge?", isPresented: $confirmingGiveUp, titleVisibility: .visible) {
                Button("Give up", role: .destructive) {
                    Task {
                        await model.abandon()
                        if model.session == nil { onClose() }
                    }
                }
            } message: {
                Text("You'll have to wait before trying it again.")
            }
        }
        .overlay {
            if let result = model.finalResult {
                ChallengeResultView(result: result, done: onClose)
            }
        }
    }

    @ViewBuilder
    private func content(for session: ChallengeSession) -> some View {
        if session.delivery == "web" {
            if let html = model.html {
                ChallengeWebHost(html: html, handler: ChallengeBridgeHandler(model: model, onClose: onClose))
            } else {
                ContentUnavailableView(
                    "Couldn't open this challenge",
                    systemImage: "exclamationmark.triangle",
                    description: Text(model.errorMessage ?? "")
                )
            }
        } else if session.grader.kind == "steps" {
            StepsFinishView(model: model)
        } else {
            switch session.nativeModule {
            case "echo":
                EchoView(model: model, session: session)
            default:
                ContentUnavailableView(
                    "Update needed",
                    systemImage: "arrow.down.app",
                    description: Text("Update Greed Island to play this challenge.")
                )
            }
        }
    }
}

/// Time left, attempts left and the next chain step with its check-in button.
private struct ChallengeHeader: View {
    @Bindable var model: ChallengeModel
    let session: ChallengeSession
    @State private var stepMessage: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                if let expires = session.expiresDate {
                    TimelineView(.periodic(from: .now, by: 1)) { context in
                        Label(Self.remaining(until: expires, now: context.date), systemImage: "timer")
                            .monospacedDigit()
                    }
                }
                Spacer()
                Label("\(session.attemptsLeft) left", systemImage: "arrow.counterclockwise")
                    .accessibilityLabel("\(session.attemptsLeft) attempts left")
            }
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(.secondary)

            if let next = session.nextStep {
                HStack {
                    VStack(alignment: .leading) {
                        Text("Step \(session.stepsDone + 1) of \(session.steps.count)")
                            .font(.caption).foregroundStyle(.secondary)
                        Text(next).font(.headline)
                    }
                    Spacer()
                    Button("Check in") {
                        Task {
                            do {
                                let r = try await model.checkIn()
                                stepMessage = "Checked in at \(r.checkedIn)."
                                Haptics.play("success")
                            } catch {
                                stepMessage = error.localizedDescription
                                Haptics.play("error")
                            }
                        }
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(model.busy)
                }
            } else if !session.steps.isEmpty {
                Label("All \(session.steps.count) steps checked in", systemImage: "checkmark.seal")
                    .font(.subheadline)
            }
            if let stepMessage {
                Text(stepMessage).font(.footnote).foregroundStyle(.secondary)
            }
        }
        .padding()
    }

    static func remaining(until end: Date, now: Date) -> String {
        let seconds = max(0, Int(end.timeIntervalSince(now)))
        if seconds == 0 { return "Time's up" }
        return String(format: "%d:%02d", seconds / 60, seconds % 60)
    }
}

/// A chain whose only test is reaching every step.
private struct StepsFinishView: View {
    @Bindable var model: ChallengeModel
    @State private var message: String?

    var body: some View {
        VStack(spacing: 16) {
            Image(systemName: "map").font(.system(size: 56)).foregroundStyle(.secondary)
            Text("Check in at every step, then finish.").multilineTextAlignment(.center)
            Button("Finish") {
                Task {
                    do {
                        let r = try await model.submit(Submission())
                        if r.outcome == "steps_missing" { message = "Check in at every step first." }
                    } catch {
                        message = error.localizedDescription
                    }
                }
            }
            .buttonStyle(.borderedProminent)
            .disabled(model.busy || model.session?.nextStep != nil)
            if let message { Text(message).font(.footnote).foregroundStyle(.secondary) }
        }
        .padding()
    }
}

/// Shown when a session passes (rewards) or fails (retry wait).
struct ChallengeResultView: View {
    let result: SubmitResult
    let done: () -> Void

    var body: some View {
        ZStack {
            Rectangle().fill(.ultraThinMaterial).ignoresSafeArea()
            VStack(spacing: 14) {
                if result.outcome == "passed" {
                    Image(systemName: "sparkles").font(.system(size: 56)).foregroundStyle(.yellow)
                    Text("Challenge complete").font(.title.bold())
                    if let rewards = result.rewards {
                        if let key = rewards.keyCard {
                            Text("\(key.label) \(key.name)").font(.title3.weight(.semibold))
                            Text("\(key.tier.capitalized) Key card added to your Binder")
                                .foregroundStyle(.secondary)
                        } else if rewards.soldOut {
                            Text("Every copy of this card is claimed right now. Your completion still counts.")
                                .multilineTextAlignment(.center)
                                .foregroundStyle(.secondary)
                        }
                        RewardsList(rewards: rewards)
                    }
                } else {
                    Image(systemName: "xmark.octagon").font(.system(size: 56)).foregroundStyle(.red)
                    Text("Out of attempts").font(.title.bold())
                    if let minutes = result.retryMinutes, minutes > 0 {
                        Text("You can try again in \(minutes) min.").foregroundStyle(.secondary)
                    }
                }
                Button("Done", action: done)
                    .buttonStyle(.borderedProminent)
                    .padding(.top, 8)
            }
            .padding(28)
        }
        .onAppear { Haptics.play(result.outcome == "passed" ? "success" : "error") }
    }
}

private struct RewardsList: View {
    let rewards: ChallengeRewards

    var body: some View {
        VStack(spacing: 4) {
            if rewards.xp > 0 { Text("+\(rewards.xp) XP") }
            if rewards.levelUp { Text("Level \(rewards.level)!").bold() }
            if rewards.currency > 0 { Text("+\(rewards.currency) coins") }
            ForEach(rewards.loot, id: \.cardId) { item in
                Text("\(item.name) ×\(item.qty)")
            }
        }
        .font(.callout)
    }
}
