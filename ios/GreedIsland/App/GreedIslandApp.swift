import SwiftUI

@main
struct GreedIslandApp: App {
    @State private var model = AppModel(config: ServerConfig(infoDictionary: Bundle.main.infoDictionary ?? [:]))

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(model)
        }
    }
}

struct RootView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        Group {
            switch model.phase {
            case .launching:
                ProgressView()
            case .signedOut:
                SignInView()
            case .needsPhone:
                PhoneVerificationView()
            case .needsAttestation:
                AttestationView()
            case .ready:
                GameMapView()
            case let .failed(message):
                ContentUnavailableView {
                    Label("Can't reach the game", systemImage: "wifi.exclamationmark")
                } description: {
                    Text(message)
                } actions: {
                    Button("Try again") { Task { await model.refreshAccount() } }
                }
            }
        }
        .task { await model.start() }
    }
}
