import SwiftUI

/// Where the player types the code partner staff show them.
struct StaffCodeField: View {
    @Binding var code: String

    var body: some View {
        VStack(spacing: 6) {
            TextField("Staff code", text: Binding(get: { code }, set: { code = StaffCode.clean($0) }))
                .keyboardType(.numberPad)
                .multilineTextAlignment(.center)
                .font(.title2.monospacedDigit())
                .textFieldStyle(.roundedBorder)
                .frame(maxWidth: 200)
            Text("Ask the staff here for their \(StaffCode.length)-digit code. It changes every minute.")
                .font(.footnote)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
        }
    }
}
