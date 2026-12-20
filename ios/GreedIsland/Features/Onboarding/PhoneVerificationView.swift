import SwiftUI

/// One account per person: every player verifies a US phone number by text code.
struct PhoneVerificationView: View {
    @Environment(AppModel.self) private var model
    @State private var phone = ""
    @State private var code = ""
    @State private var sentTo: String?

    var body: some View {
        Form {
            Section {
                TextField("Phone number", text: $phone)
                    .keyboardType(.phonePad)
                    .textContentType(.telephoneNumber)
                Button(sentTo == nil ? "Text me a code" : "Send a new code") {
                    Task { sentTo = await model.startPhoneVerification(phone: phone) ?? sentTo }
                }
                .disabled(phone.filter(\.isNumber).count < 10)
            } header: {
                Text("Verify your phone")
            } footer: {
                Text("One account per person. We store only a one-way hash of your number.")
            }

            if let sentTo {
                Section("Code sent to \(sentTo)") {
                    TextField("6-digit code", text: $code)
                        .keyboardType(.numberPad)
                        .textContentType(.oneTimeCode)
                    Button("Verify") {
                        Task { await model.confirmPhone(phone: phone, code: code) }
                    }
                    .disabled(code.count < 4)
                }
            }

            if let error = model.errorMessage {
                Section { Text(error).foregroundStyle(.red) }
            }

            Section {
                Button("Sign out", role: .destructive) { Task { await model.signOut() } }
            }
        }
        .disabled(model.busy)
    }
}
