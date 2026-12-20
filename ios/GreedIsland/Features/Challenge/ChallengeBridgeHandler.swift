import Foundation
import UIKit

/// Answers bridge calls from a web bundle using the session model. Kept free of WebKit
/// so it can be tested directly.
@MainActor
final class ChallengeBridgeHandler {
    private let model: ChallengeModel
    private let onClose: () -> Void
    private let haptic: @MainActor (String) -> Void

    init(model: ChallengeModel, onClose: @escaping () -> Void, haptic: @escaping @MainActor (String) -> Void = { Haptics.play($0) }) {
        self.model = model
        self.onClose = onClose
        self.haptic = haptic
    }

    /// Returns (reply, nil) or (nil, error message), as WebKit expects.
    func handle(_ body: Any) async -> (Any?, String?) {
        do {
            switch try BridgeRequest.parse(body) {
            case .info:
                guard let s = model.session else { return (nil, "no challenge is open") }
                return (try BridgeReply.object(BridgeInfo(s)), nil)
            case let .submit(submission):
                let result = try await model.submit(submission)
                return (try BridgeReply.object(BridgeSubmitReply(result)), nil)
            case .checkIn:
                return (try BridgeReply.object(try await model.checkIn()), nil)
            case let .haptic(kind):
                haptic(kind)
                return (nil, nil)
            case .close:
                onClose()
                return (nil, nil)
            }
        } catch {
            return (nil, error.localizedDescription)
        }
    }
}

enum Haptics {
    @MainActor
    static func play(_ kind: String) {
        switch kind {
        case "success": UINotificationFeedbackGenerator().notificationOccurred(.success)
        case "warning": UINotificationFeedbackGenerator().notificationOccurred(.warning)
        case "error": UINotificationFeedbackGenerator().notificationOccurred(.error)
        case "medium": UIImpactFeedbackGenerator(style: .medium).impactOccurred()
        case "heavy": UIImpactFeedbackGenerator(style: .heavy).impactOccurred()
        case "selection": UISelectionFeedbackGenerator().selectionChanged()
        default: UIImpactFeedbackGenerator(style: .light).impactOccurred()
        }
    }
}
