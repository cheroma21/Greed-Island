import XCTest
@testable import GreedIsland

final class ServerConfigTests: XCTestCase {
    func testReadsURLAndKeyFromInfoDictionary() {
        let config = ServerConfig(infoDictionary: [
            "GameServerURL": "https://game.example.com:7350",
            "GameServerKey": "client-key",
        ])
        XCTAssertEqual(config.baseURL, URL(string: "https://game.example.com:7350"))
        XCTAssertEqual(config.serverKey, "client-key")
    }

    func testFallsBackToDefaultsWhenMissing() {
        let config = ServerConfig(infoDictionary: [:])
        XCTAssertEqual(config.baseURL, ServerConfig.defaultURL)
        XCTAssertEqual(config.serverKey, ServerConfig.defaultServerKey)
    }

    func testFallsBackToDefaultWhenUnsubstituted() {
        // An unset build setting leaves an empty string in Info.plist.
        XCTAssertEqual(ServerConfig(infoDictionary: ["GameServerURL": ""]).baseURL, ServerConfig.defaultURL)
        XCTAssertEqual(ServerConfig(infoDictionary: ["GameServerURL": "not a url"]).baseURL, ServerConfig.defaultURL)
        XCTAssertEqual(ServerConfig(infoDictionary: ["GameServerKey": " "]).serverKey, ServerConfig.defaultServerKey)
    }

    func testHealthcheckURL() {
        let client = ServerStatusClient(baseURL: URL(string: "http://localhost:7350")!)
        XCTAssertEqual(client.healthcheckURL.absoluteString, "http://localhost:7350/healthcheck")
    }
}
