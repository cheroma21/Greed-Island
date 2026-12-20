import SwiftUI

/// Shown when the server requires App Attest (ATTEST_MODE=strict) and this install
/// hasn't registered a key yet.
struct AttestationView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        VStack(spacing: 20) {
            Image(systemName: "checkmark.shield")
                .font(.system(size: 56))
            Text("Verify this device")
                .font(.title2.bold())
            Text("With a real prize at stake, the game checks that it's running on a genuine iPhone with an unmodified app.")
                .multilineTextAlignment(.center)
                .foregroundStyle(.secondary)
            Button("Verify device") { Task { await model.attestDevice() } }
                .buttonStyle(.borderedProminent)
            if let error = model.errorMessage {
                Text(error).font(.footnote).foregroundStyle(.red).multilineTextAlignment(.center)
            }
        }
        .padding(32)
        .disabled(model.busy)
    }
}
