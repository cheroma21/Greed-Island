import SwiftUI

/// Native showpiece "echo": watch a sequence of lit pads, then repeat it. The server
/// generated the sequence for this session and grades the repeat.
struct EchoView: View {
    @Bindable var model: ChallengeModel
    let session: ChallengeSession

    /// `code` comes after the repeat, so a slow round can't outlast the staff code.
    enum Phase: Equatable { case ready, showing, input, code, checking }

    @State private var phase: Phase = .ready
    @State private var lit: Int?
    @State private var entered: [Int] = []
    @State private var message: String?
    @State private var code = ""

    private static let colors: [Color] = [.red, .blue, .green, .yellow, .purple, .orange, .pink, .teal, .brown]

    private var sequence: [Int] { session.grader.sequence ?? [] }
    private var symbols: Int { min(max(session.grader.symbols ?? 4, 2), Self.colors.count) }
    private var showMillis: Int { min(max(session.nativeConfig?.showMillis ?? 700, 200), 3000) }
    private var dark: Bool { session.nativeConfig?.theme == "dark" }

    var body: some View {
        VStack(spacing: 20) {
            Text(prompt).font(.headline).multilineTextAlignment(.center).frame(minHeight: 44)
            LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 14), count: symbols <= 4 ? 2 : 3), spacing: 14) {
                ForEach(0 ..< symbols, id: \.self) { i in
                    Button { tap(i) } label: {
                        RoundedRectangle(cornerRadius: 18)
                            .fill(Self.colors[i].opacity(lit == i ? 1 : 0.35))
                            .aspectRatio(1, contentMode: .fit)
                            .overlay(RoundedRectangle(cornerRadius: 18).stroke(.white.opacity(lit == i ? 0.9 : 0), lineWidth: 4))
                            .scaleEffect(lit == i ? 1.05 : 1)
                            .animation(.easeOut(duration: 0.12), value: lit)
                    }
                    .buttonStyle(.plain)
                    .disabled(phase != .input)
                    .accessibilityLabel("Pad \(i + 1)")
                }
            }
            .padding(.horizontal)
            HStack(spacing: 6) {
                ForEach(0 ..< sequence.count, id: \.self) { i in
                    Circle().fill(i < entered.count ? Color.primary : Color.secondary.opacity(0.3)).frame(width: 10, height: 10)
                }
            }
            if phase == .ready {
                Button(entered.isEmpty && message == nil ? "Start" : "Watch again") { Task { await play() } }
                    .buttonStyle(.borderedProminent)
                    .disabled(sequence.isEmpty || model.session?.nextStep != nil)
            }
            if phase == .code {
                StaffCodeField(code: $code)
                Button("Finish") { Task { await submit() } }
                    .buttonStyle(.borderedProminent)
                    .disabled(code.count < StaffCode.length)
            }
            if let message { Text(message).font(.footnote).foregroundStyle(.secondary) }
        }
        .padding()
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(dark ? Color.black : Color.clear)
        .environment(\.colorScheme, dark ? .dark : .light)
    }

    private var prompt: String {
        switch phase {
        case .ready: return model.session?.nextStep != nil ? "Check in at every step first." : "Watch the pads light up, then repeat them."
        case .showing: return "Watch…"
        case .input: return "Your turn: \(entered.count) of \(sequence.count)"
        case .code: return "Now enter the staff code."
        case .checking: return "Checking…"
        }
    }

    private func play() async {
        phase = .showing
        entered = []
        message = nil
        try? await Task.sleep(for: .milliseconds(400))
        for n in sequence {
            lit = n
            Haptics.play("light")
            try? await Task.sleep(for: .milliseconds(showMillis))
            lit = nil
            try? await Task.sleep(for: .milliseconds(150))
        }
        phase = .input
    }

    private func tap(_ i: Int) {
        guard phase == .input else { return }
        Haptics.play("selection")
        entered.append(i)
        lit = i
        Task {
            try? await Task.sleep(for: .milliseconds(150))
            if lit == i { lit = nil }
        }
        if entered.count == sequence.count {
            if session.grader.needsStaffCode { phase = .code } else { Task { await submit() } }
        }
    }

    private func submit() async {
        let needsCode = session.grader.needsStaffCode
        phase = .checking
        do {
            let r = try await model.submit(Submission(sequence: entered, staffCode: needsCode ? code : nil))
            message = r.hint
            if !r.isFinal { Haptics.play("error") }
            // The code may have changed by the next try, and a stale one costs an attempt.
            code = ""
            if r.outcome == "staff_code" {
                // The repeat wasn't graded, so only the code has to be entered again.
                phase = .code
                return
            }
        } catch {
            message = error.localizedDescription
            if needsCode {
                phase = .code
                return
            }
        }
        entered = []
        phase = .ready
    }
}
