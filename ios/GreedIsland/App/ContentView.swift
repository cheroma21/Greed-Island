import SwiftUI

/// Phase 0 placeholder screen: shows whether the game server is reachable.
struct ContentView: View {
    enum Status: Equatable {
        case checking, online, offline
    }

    let config: ServerConfig
    @State private var status: Status = .checking

    var body: some View {
        VStack(spacing: 16) {
            Text("Greed Island")
                .font(.largeTitle.bold())
            Text("Baton Rouge")
                .foregroundStyle(.secondary)
            Label(statusText, systemImage: statusIcon)
                .padding(.top, 24)
            Button("Check again") {
                Task { await check() }
            }
            .disabled(status == .checking)
        }
        .padding()
        .task { await check() }
    }

    private var statusText: String {
        switch status {
        case .checking: "Connecting…"
        case .online: "Server online"
        case .offline: "Server unreachable"
        }
    }

    private var statusIcon: String {
        switch status {
        case .checking: "antenna.radiowaves.left.and.right"
        case .online: "checkmark.circle.fill"
        case .offline: "xmark.octagon.fill"
        }
    }

    private func check() async {
        status = .checking
        let reachable = await ServerStatusClient(baseURL: config.baseURL).isReachable()
        status = reachable ? .online : .offline
    }
}

#Preview {
    ContentView(config: ServerConfig(baseURL: ServerConfig.defaultURL))
}
