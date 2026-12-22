import Foundation

// Server shapes for neighborhood shops. The server sets every price, decides which shops
// the player is standing in, and moves the cards and coins.

enum ShopSide: String, Codable, Sendable {
    case buy, sell
}

/// `shops_here`: shops of the neighborhood the player is verified to be in.
struct ShopsHere: Decodable, Equatable, Sendable {
    let currency: Int
    let shops: [Shop]
}

struct Shop: Decodable, Equatable, Sendable, Identifiable {
    struct Item: Decodable, Equatable, Sendable, Identifiable {
        let cardId: String
        let name: String
        let kind: String
        /// What the player pays, or nil if the shop doesn't sell it.
        let price: Int?
        /// What the shop pays, or nil if it doesn't buy it.
        let buyback: Int?
        /// How many more this player may buy today, or nil if there is no limit.
        let leftToday: Int?
        let inBinder: Int

        var id: String { cardId }

        func unitPrice(_ side: ShopSide) -> Int? { side == .buy ? price : buyback }

        /// The most worth offering in one trade. The server checks again.
        func maxQty(_ side: ShopSide, currency: Int) -> Int {
            guard let unit = unitPrice(side) else { return 0 }
            switch side {
            case .buy:
                let affordable = unit > 0 ? currency / unit : ShopTradeRequest.maxQty
                return max(0, min(ShopTradeRequest.maxQty, leftToday ?? ShopTradeRequest.maxQty, affordable))
            case .sell:
                return max(0, min(ShopTradeRequest.maxQty, inBinder))
            }
        }
    }

    let shopId: String
    let name: String
    let greeting: String
    let items: [Item]

    var id: String { shopId }
}

/// `shop_trade` body. `unitPrice` is the price on screen: if it changed since, the server
/// refuses instead of charging a different one.
struct ShopTradeRequest: Encodable, Equatable, Sendable {
    static let maxQty = 99

    let shopId: String
    let cardId: String
    let side: ShopSide
    let qty: Int
    let unitPrice: Int
}

struct ShopTradeResult: Decodable, Equatable, Sendable {
    let side: ShopSide
    let cardId: String
    let qty: Int
    let currency: Int
}
