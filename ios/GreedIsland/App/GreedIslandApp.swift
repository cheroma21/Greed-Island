import SwiftUI

@main
struct GreedIslandApp: App {
    private let config = ServerConfig(infoDictionary: Bundle.main.infoDictionary ?? [:])

    var body: some Scene {
        WindowGroup {
            ContentView(config: config)
        }
    }
}
