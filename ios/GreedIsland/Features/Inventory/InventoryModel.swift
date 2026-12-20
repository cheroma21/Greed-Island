import Foundation
import Observation

/// Loads the Binder and Deck and asks the server to move cards between them.
@MainActor
@Observable
final class InventoryModel {
    private(set) var inventory: Inventory?
    private(set) var loading = false
    private(set) var moving = false
    var errorMessage: String?

    @ObservationIgnored private let client: NakamaClient
    @ObservationIgnored private let signer: RequestSigning

    init(client: NakamaClient, signer: RequestSigning) {
        self.client = client
        self.signer = signer
    }

    func load() async {
        loading = true
        defer { loading = false }
        do {
            inventory = try await client.rpc("inventory_get", payload: EmptyPayload(), as: Inventory.self)
            errorMessage = nil
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    /// The server replies with the updated inventory, so the screen never guesses.
    func move(_ move: InventoryMove) async {
        moving = true
        defer { moving = false }
        do {
            inventory = try await client.attestedRPC("inventory_move", payload: move, signer: signer, as: Inventory.self)
            errorMessage = nil
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}
