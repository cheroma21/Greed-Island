import AuthenticationServices
import SwiftUI

struct SignInView: View {
    @Environment(AppModel.self) private var model
    @State private var serverOnline: Bool?

    var body: some View {
        VStack(spacing: 20) {
            Spacer()
            Text("Greed Island")
                .font(.largeTitle.bold())
            Text("Baton Rouge")
                .foregroundStyle(.secondary)
            Spacer()

            SignInWithAppleButton(.signIn) { request in
                request.requestedScopes = []
            } onCompletion: { result in
                handle(result)
            }
            .signInWithAppleButtonStyle(.black)
            .frame(height: 50)

            #if DEBUG
            Button("Dev sign-in (Simulator)") {
                Task { await model.devSignIn() }
            }
            .font(.footnote)
            #endif

            if let error = model.errorMessage {
                Text(error).font(.footnote).foregroundStyle(.red)
            }
            serverStatus
        }
        .padding(24)
        .disabled(model.busy)
        .task {
            serverOnline = await ServerStatusClient(baseURL: model.client.config.baseURL).isReachable()
        }
    }

    @ViewBuilder private var serverStatus: some View {
        switch serverOnline {
        case .none: Label("Checking server…", systemImage: "antenna.radiowaves.left.and.right")
                .font(.caption).foregroundStyle(.secondary)
        case .some(true): Label("Server online", systemImage: "checkmark.circle.fill")
                .font(.caption).foregroundStyle(.green)
        case .some(false): Label("Server unreachable", systemImage: "xmark.octagon.fill")
                .font(.caption).foregroundStyle(.red)
        }
    }

    private func handle(_ result: Result<ASAuthorization, Error>) {
        switch result {
        case let .success(authorization):
            guard
                let credential = authorization.credential as? ASAuthorizationAppleIDCredential,
                let tokenData = credential.identityToken,
                let token = String(data: tokenData, encoding: .utf8)
            else {
                model.errorMessage = "Sign in with Apple didn't return a token."
                return
            }
            Task { await model.signInWithApple(identityToken: token) }
        case let .failure(error):
            if (error as? ASAuthorizationError)?.code != .canceled {
                model.errorMessage = error.localizedDescription
            }
        }
    }
}
