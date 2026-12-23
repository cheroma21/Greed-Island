import SwiftUI
import UIKit

/// The finale, full screen: the countdown, the live quiz, then the player's own result.
struct FinaleView: View {
    let model: FinaleModel
    let onClose: () -> Void

    @State private var confirmingLeave = false

    var body: some View {
        NavigationStack {
            TimelineView(.periodic(from: .now, by: 0.2)) { timeline in
                content(at: timeline.date)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
            .safeAreaInset(edge: .top) {
                if model.connectionLost {
                    Label("Connection lost. Trying again…", systemImage: "wifi.exclamationmark")
                        .font(.footnote.weight(.semibold))
                        .padding(8)
                        .frame(maxWidth: .infinity)
                        .background(.orange.opacity(0.25))
                }
            }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(model.isLive ? "Leave" : "Close") {
                        if model.isLive { confirmingLeave = true } else { close() }
                    }
                }
            }
            .confirmationDialog("Leave the event?", isPresented: $confirmingLeave, titleVisibility: .visible) {
                Button("Leave", role: .destructive) { close() }
            } message: {
                Text("The questions go on without you. You can come back from the map.")
            }
        }
        .onAppear { UIApplication.shared.isIdleTimerDisabled = true }
        .onDisappear { UIApplication.shared.isIdleTimerDisabled = false }
    }

    private func close() {
        model.markResultSeen()
        onClose()
    }

    @ViewBuilder
    private func content(at date: Date) -> some View {
        let now = model.clock.now(date)
        switch model.stage(at: date) {
        case .nothing:
            ContentUnavailableView("No event right now", systemImage: "calendar")
        case let .countdown(to: start):
            FinaleCountdown(model: model, now: now, start: start)
        case let .question(question, ordinal, closesAt):
            FinaleQuestionView(
                model: model,
                question: question,
                ordinal: ordinal,
                secondsLeft: closesAt.timeIntervalSince(now)
            )
            // A new question starts at the top, with nothing carried over from the last one.
            .id(ordinal)
        case let .between(next):
            FinaleBetween(model: model, seconds: next.timeIntervalSince(now))
        case .waiting:
            ProgressView("One moment…")
        case .scoring:
            ProgressView("That was the last question. Adding up the scores…")
        case .result:
            FinaleResultView(status: model.status)
        }
    }
}

private struct FinaleCountdown: View {
    let model: FinaleModel
    let now: Date
    let start: Date

    @State private var remindersOff = false

    var body: some View {
        ScrollView {
            VStack(spacing: 20) {
                Image(systemName: "hourglass").font(.system(size: 52)).foregroundStyle(.orange)
                    .accessibilityHidden(true)
                Text("A player has collected the 99th card")
                    .font(.title2.bold())
                    .multilineTextAlignment(.center)
                Text("A special event for all players begins in")
                    .foregroundStyle(.secondary)
                Text(Countdown.text(from: now, to: start))
                    .font(.system(size: 56, weight: .bold, design: .rounded))
                    .monospacedDigit()
                    .minimumScaleFactor(0.5)
                    .lineLimit(1)
                Text(start.formatted(.dateTime.weekday(.wide).month().day().hour().minute()))
                    .font(.headline)
                Text("You can take part from anywhere. Be in the app when it begins, somewhere with a good connection, with about an hour free.")
                    .font(.callout)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                if model.wantsReminder {
                    Label("You'll be reminded", systemImage: "bell.fill").foregroundStyle(.secondary)
                } else {
                    Button("Remind me", systemImage: "bell") {
                        Task { remindersOff = !(await model.remindMe()) }
                    }
                    .buttonStyle(.borderedProminent)
                }
                if remindersOff {
                    Text("Notifications are off for this app. You can turn them on in Settings.")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        .multilineTextAlignment(.center)
                }
            }
            .padding(28)
            .frame(maxWidth: .infinity)
        }
    }
}

private struct FinaleQuestionView: View {
    let model: FinaleModel
    let question: FinaleStatus.Question
    let ordinal: Int
    let secondsLeft: TimeInterval

    @AccessibilityFocusState private var promptFocused: Bool

    private var picked: Int? {
        model.answers[ordinal] ?? (model.sending?.ordinal == ordinal ? model.sending?.choice : nil)
    }

    var body: some View {
        VStack(spacing: 0) {
            header.padding([.horizontal, .top])
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    Text(question.prompt)
                        .font(.title3.weight(.semibold))
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityAddTraits(.isHeader)
                        .accessibilityFocused($promptFocused)
                        .padding(.bottom, 6)
                    ForEach(Array(question.choices.enumerated()), id: \.offset) { index, choice in
                        choiceButton(index, choice)
                    }
                    footer.frame(maxWidth: .infinity)
                }
                .padding()
            }
        }
        .onAppear { promptFocused = true }
    }

    private var header: some View {
        let seconds = max(0, Int(secondsLeft.rounded(.up)))
        return VStack(spacing: 8) {
            HStack {
                Text("Question \(ordinal) of \(model.status?.questionCount ?? 100)")
                Spacer()
                Text("\(seconds) s")
                    .monospacedDigit()
                    .foregroundStyle(seconds <= 10 ? Color.red : Color.primary)
                    .accessibilityLabel("\(seconds) seconds left")
            }
            .font(.headline)
            ProgressView(value: min(max(secondsLeft, 0), 30), total: 30)
                .tint(seconds <= 10 ? Color.red : Color.orange)
                .accessibilityHidden(true)
        }
    }

    private func choiceButton(_ index: Int, _ choice: String) -> some View {
        let isPicked = picked == index
        return Button {
            Haptics.play("selection")
            Task { await model.answer(index) }
        } label: {
            HStack(spacing: 12) {
                Image(systemName: isPicked ? "largecircle.fill.circle" : "circle")
                Text(choice).multilineTextAlignment(.leading)
                Spacer(minLength: 0)
            }
            .padding(16)
            .background(
                isPicked ? AnyShapeStyle(Color.orange.opacity(0.25)) : AnyShapeStyle(.quaternary),
                in: RoundedRectangle(cornerRadius: 14)
            )
            .overlay(RoundedRectangle(cornerRadius: 14).stroke(isPicked ? Color.orange : Color.clear, lineWidth: 2))
        }
        .buttonStyle(.plain)
        .disabled(picked != nil)
        .opacity(picked == nil || isPicked ? 1 : 0.5)
        .accessibilityAddTraits(isPicked ? .isSelected : [])
    }

    @ViewBuilder
    private var footer: some View {
        if let error = model.errorMessage {
            Text(error).font(.footnote).foregroundStyle(.red)
        } else if model.answers[ordinal] != nil {
            Label("Answer received", systemImage: "checkmark").font(.footnote).foregroundStyle(.secondary)
        } else if picked != nil {
            Text("Sending…").font(.footnote).foregroundStyle(.secondary)
        } else {
            Text("Your first tap is your answer. Faster answers win ties.")
                .font(.footnote)
                .foregroundStyle(.secondary)
        }
    }
}

private struct FinaleBetween: View {
    let model: FinaleModel
    let seconds: TimeInterval

    var body: some View {
        let ordinal = model.status?.ordinal ?? 0
        let isLast = ordinal >= (model.status?.questionCount ?? 100)
        VStack(spacing: 16) {
            if model.answers[ordinal] != nil {
                Label("Answer received", systemImage: "checkmark.circle").font(.title3)
            } else if model.sending != nil {
                Text("Sending your answer…").font(.title3)
            } else {
                Label("No answer for question \(ordinal)", systemImage: "clock.badge.xmark").font(.title3)
            }
            if let error = model.errorMessage {
                Text(error).font(.footnote).foregroundStyle(.red)
            }
            Text(isLast ? "That was the last question." : "Next question in \(max(1, Int(seconds.rounded(.up))))")
                .monospacedDigit()
                .foregroundStyle(.secondary)
        }
        .multilineTextAlignment(.center)
        .padding()
    }
}

private struct FinaleResultView: View {
    let status: FinaleStatus?

    var body: some View {
        ScrollView {
            VStack(spacing: 18) {
                if status?.won == true {
                    Image(systemName: "crown.fill").font(.system(size: 72)).foregroundStyle(.yellow)
                        .accessibilityHidden(true)
                    Text("You won!").font(.largeTitle.bold())
                    Text("Card #100 is in your Binder.").font(.title3)
                    score
                    Text("Before the cash prize is paid, your ID and tax forms have to be checked. Keep this account and phone number.")
                        .font(.callout)
                        .foregroundStyle(.secondary)
                } else {
                    Image(systemName: "flag.checkered").font(.system(size: 60)).foregroundStyle(.orange)
                        .accessibilityHidden(true)
                    Text("The event is over").font(.title.bold())
                    score
                    Text("Card #100 went to another player. The game goes on: explore, battle and trade as before.")
                        .font(.callout)
                        .foregroundStyle(.secondary)
                }
            }
            .multilineTextAlignment(.center)
            .padding(28)
            .frame(maxWidth: .infinity)
        }
        .onAppear { if status?.won == true { Haptics.play("success") } }
    }

    @ViewBuilder
    private var score: some View {
        if let score = status?.score {
            Text("You got \(score) of \(status?.questionCount ?? 100) right.").font(.title3)
        } else {
            Text("You didn't take part.").foregroundStyle(.secondary)
        }
    }
}

/// The event on the map: time left, a way back in while it runs, or a new result.
struct FinalePill: View {
    let model: FinaleModel
    let open: () -> Void

    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { timeline in
            if let text = text(at: timeline.date) {
                Button(action: open) {
                    Label(text, systemImage: "hourglass")
                        .font(.footnote.weight(.bold))
                        .monospacedDigit()
                        .padding(.horizontal, 12)
                        .padding(.vertical, 10)
                        .background(.orange, in: Capsule())
                        .foregroundStyle(.black)
                }
            }
        }
    }

    private func text(at date: Date) -> String? {
        switch model.stage(at: date) {
        case .nothing: return nil
        case let .countdown(to: start):
            return "Special event in \(Countdown.text(from: model.clock.now(date), to: start))"
        case .result: return model.hasNewResult ? "The event is over: see your result" : nil
        case .question, .between, .waiting, .scoring: return "The special event is on: join"
        }
    }
}

/// Shown over a battle, trade or challenge when the event is on. Never closes them by
/// itself: a fight left running can cost cards.
struct FinaleJoinBar: View {
    let model: FinaleModel
    var inFight = false
    let join: () -> Void

    var body: some View {
        if model.isLive {
            Button(action: join) {
                VStack(spacing: 2) {
                    Label("The special event has started. Join now", systemImage: "hourglass")
                        .font(.footnote.weight(.bold))
                    if inFight { Text("This fight goes on without you.").font(.caption) }
                }
                    .padding(10)
                    .frame(maxWidth: .infinity)
                    .background(.orange)
                    .foregroundStyle(.black)
            }
        }
    }
}
