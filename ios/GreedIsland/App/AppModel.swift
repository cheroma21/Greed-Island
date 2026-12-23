import Foundation
import Observation
import UIKit

struct AccountResponse: Decodable, Equatable, Sendable {
    let userId: String
    let phoneVerified: Bool
    let attestationRequired: Bool
    let attested: Bool
    /// Optional so older servers (and test fixtures) without it still decode.
    let ghost: Bool?
}

/// Drives onboarding: sign in → verify phone → attest device → play.
@MainActor
@Observable
final class AppModel {
    enum Phase: Equatable {
        case launching
        case signedOut
        case needsPhone
        case needsAttestation
        case ready
        case failed(String)
    }

    private(set) var phase: Phase = .launching
    var busy = false
    var errorMessage: String?

    let client: NakamaClient
    let attestService: AppAttestService
    let location: LocationService
    let inventory: InventoryModel
    let spawns: SpawnsModel
    let battle: BattleModel
    let challenges: ChallengesModel
    let challenge: ChallengeModel
    let social: SocialModel
    let trade: TradeModel
    let duel: DuelModel
    let shops: ShopsModel
    let npcs: NpcsModel
    let finale: FinaleModel

    init(config: ServerConfig) {
        let client = NakamaClient(config: config)
        let attest = AppAttestService()
        self.client = client
        self.attestService = attest
        self.location = LocationService(client: client, signer: attest)
        self.inventory = InventoryModel(client: client, signer: attest)
        self.spawns = SpawnsModel(client: client)
        self.battle = BattleModel(client: client, signer: attest)
        self.challenges = ChallengesModel(client: client)
        self.challenge = ChallengeModel(client: client, signer: attest)
        self.social = SocialModel(client: client, signer: attest)
        self.trade = TradeModel(client: client, signer: attest)
        self.duel = DuelModel(client: client, signer: attest)
        self.shops = ShopsModel(client: client, signer: attest)
        self.npcs = NpcsModel(client: client, signer: attest)
        self.finale = FinaleModel(client: client, signer: attest)
    }

    /// Chooses the next screen from the server's view of the account.
    static func phase(for account: AccountResponse) -> Phase {
        if !account.phoneVerified { return .needsPhone }
        if account.attestationRequired && !account.attested { return .needsAttestation }
        return .ready
    }

    func start() async {
        guard await client.isSignedIn else {
            phase = .signedOut
            return
        }
        await refreshAccount()
    }

    func refreshAccount() async {
        do {
            let account = try await client.rpc("account_get", payload: EmptyPayload(), as: AccountResponse.self)
            phase = Self.phase(for: account)
            social.applyAccount(userId: account.userId, ghost: account.ghost ?? false)
        } catch let error as NakamaError where error.isUnauthenticated {
            phase = .signedOut
        } catch {
            phase = .failed(error.localizedDescription)
        }
    }

    func signInWithApple(identityToken: String) async {
        await perform { try await self.client.authenticateApple(identityToken: identityToken) }
    }

    /// Simulator/dev builds only; the server refuses device login unless ALLOW_DEV_AUTH is on.
    func devSignIn() async {
        let id = UIDevice.current.identifierForVendor?.uuidString ?? UUID().uuidString
        await perform { try await self.client.authenticateDevice(id: "dev-\(id)") }
    }

    private struct PhoneStartResponse: Decodable { let sentTo: String }
    private struct PhoneConfirmResponse: Decodable { let phoneVerified: Bool }

    /// Returns the masked number the code was sent to.
    func startPhoneVerification(phone: String) async -> String? {
        busy = true
        defer { busy = false }
        do {
            errorMessage = nil
            return try await client.rpc("phone_start", payload: ["phone": phone], as: PhoneStartResponse.self).sentTo
        } catch {
            errorMessage = error.localizedDescription
            return nil
        }
    }

    func confirmPhone(phone: String, code: String) async {
        await perform {
            _ = try await self.client.rpc(
                "phone_confirm",
                payload: ["phone": phone, "code": code],
                as: PhoneConfirmResponse.self
            )
        }
    }

    func attestDevice() async {
        await perform { try await self.attestService.attest(using: self.client) }
    }

    func signOut() async {
        location.stop()
        spawns.stop()
        challenges.stop()
        battle.reset()
        challenge.reset()
        social.reset()
        trade.reset()
        duel.reset()
        shops.reset()
        npcs.reset()
        finale.reset()
        await client.signOut()
        await attestService.forgetKey()
        phase = .signedOut
    }

    /// Runs an action, then re-reads the account to route to the next step.
    private func perform(_ action: @escaping () async throws -> Void) async {
        busy = true
        defer { busy = false }
        do {
            errorMessage = nil
            try await action()
            await refreshAccount()
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}
