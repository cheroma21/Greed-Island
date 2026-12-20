import XCTest
@testable import GreedIsland

final class ServerConfigTests: XCTestCase {
    func testReadsURLFromInfoDictionary() {
        let config = ServerConfig(infoDictionary: ["GameServerURL": "https://game.example.com:7350"])
        XCTAssertEqual(config.baseURL, URL(string: "https://game.example.com:7350"))
    }

    func testFallsBackToDefaultWhenMissing() {
        XCTAssertEqual(ServerConfig(infoDictionary: [:]).baseURL, ServerConfig.defaultURL)
    }

    func testFallsBackToDefaultWhenUnsubstituted() {
        // An unset build setting leaves an empty string in Info.plist.
        XCTAssertEqual(ServerConfig(infoDictionary: ["GameServerURL": ""]).baseURL, ServerConfig.defaultURL)
        XCTAssertEqual(ServerConfig(infoDictionary: ["GameServerURL": "not a url"]).baseURL, ServerConfig.defaultURL)
    }

    func testHealthcheckURL() {
        let client = ServerStatusClient(baseURL: URL(string: "http://localhost:7350")!)
        XCTAssertEqual(client.healthcheckURL.absoluteString, "http://localhost:7350/healthcheck")
    }
}
