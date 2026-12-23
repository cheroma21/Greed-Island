import Foundation
import UserNotifications

/// Reminders set on this phone, so they arrive with the app closed. They say no more
/// about the event than the server's announcement does.
protocol EventReminding: Sendable {
    /// Asks permission the first time. Returns whether reminders are allowed.
    func allow() async -> Bool
    /// Replaces any reminders already set. Nil clears them.
    func schedule(startsAt: Date?) async
}

struct LocalEventReminder: EventReminding {
    private static let ids = ["event-soon", "event-now"]

    func allow() async -> Bool {
        (try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound])) ?? false
    }

    func schedule(startsAt: Date?) async {
        let center = UNUserNotificationCenter.current()
        center.removePendingNotificationRequests(withIdentifiers: Self.ids)
        guard let startsAt else { return }
        let reminders = [
            (Self.ids[0], startsAt.addingTimeInterval(-600), "The special event begins in 10 minutes. Open the app to take part."),
            (Self.ids[1], startsAt, "The special event is starting now. Open the app to take part."),
        ]
        for (id, date, text) in reminders where date.timeIntervalSinceNow > 1 {
            let content = UNMutableNotificationContent()
            content.body = text
            content.sound = .default
            let trigger = UNTimeIntervalNotificationTrigger(timeInterval: date.timeIntervalSinceNow, repeats: false)
            try? await center.add(UNNotificationRequest(identifier: id, content: content, trigger: trigger))
        }
    }
}
