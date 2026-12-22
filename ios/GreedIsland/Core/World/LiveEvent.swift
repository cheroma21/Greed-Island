import Foundation

/// A live event the player is standing in (part of `spawns_nearby`). The server never
/// announces upcoming ones.
struct LiveEvent: Decodable, Equatable, Hashable, Sendable {
    let name: String
    let endsAt: String

    var endsDate: Date? { ISO8601DateFormatter.serverDate(endsAt) }

    /// False once its end time has passed, so an old answer doesn't keep it on screen.
    func isLive(at now: Date = Date()) -> Bool { endsDate.map { $0 > now } ?? false }

    /// "8:30 PM" today, or with the weekday when it ends on another day.
    func endsLabel(now: Date = Date(), calendar: Calendar = .current) -> String {
        guard let end = endsDate else { return "" }
        let sameDay = calendar.isDate(end, inSameDayAs: now)
        return end.formatted(sameDay ? .dateTime.hour().minute() : .dateTime.weekday().hour().minute())
    }
}
