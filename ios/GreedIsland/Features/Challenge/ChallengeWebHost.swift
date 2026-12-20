import SwiftUI
import WebKit

/// Shows a decrypted web bundle in a locked-down web view:
/// - served from memory through a private URL scheme, never written to disk;
/// - no network: a content rule list blocks every load outside the bundle, and the
///   page's Content-Security-Policy allows only inline code and data: assets;
/// - no navigation away from the bundle, no persistent storage, no new windows;
/// - the only way out is the `gi` message handler (ChallengeBridgeHandler).
struct ChallengeWebHost: UIViewRepresentable {
    let html: Data
    let handler: ChallengeBridgeHandler

    func makeCoordinator() -> Coordinator { Coordinator(handler: handler) }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.setURLSchemeHandler(BundleSchemeHandler(html: html), forURLScheme: BundleSchemeHandler.scheme)
        config.userContentController.addScriptMessageHandler(context.coordinator, contentWorld: .page, name: "gi")
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        config.allowsInlineMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = []
        config.dataDetectorTypes = []
        let web = WKWebView(frame: .zero, configuration: config)
        web.navigationDelegate = context.coordinator
        web.allowsLinkPreview = false
        web.scrollView.contentInsetAdjustmentBehavior = .always
        context.coordinator.load(into: web)
        return web
    }

    func updateUIView(_ web: WKWebView, context: Context) {}

    static func dismantleUIView(_ web: WKWebView, coordinator: Coordinator) {
        web.stopLoading()
        web.configuration.userContentController.removeAllScriptMessageHandlers()
        web.configuration.userContentController.removeAllContentRuleLists()
    }

    @MainActor
    final class Coordinator: NSObject, WKScriptMessageHandlerWithReply, WKNavigationDelegate {
        private let handler: ChallengeBridgeHandler

        init(handler: ChallengeBridgeHandler) {
            self.handler = handler
        }

        /// Blocks every load, then allows only the bundle's own scheme and inline data.
        static let offlineRules = """
        [
          {"trigger": {"url-filter": ".*"}, "action": {"type": "block"}},
          {"trigger": {"url-filter": "^gi-bundle:"}, "action": {"type": "ignore-previous-rules"}},
          {"trigger": {"url-filter": "^data:"}, "action": {"type": "ignore-previous-rules"}},
          {"trigger": {"url-filter": "^blob:"}, "action": {"type": "ignore-previous-rules"}},
          {"trigger": {"url-filter": "^about:"}, "action": {"type": "ignore-previous-rules"}}
        ]
        """

        func load(into web: WKWebView) {
            Task { @MainActor in
                do {
                    let list: WKContentRuleList? = try await WKContentRuleListStore.default()
                        .compileContentRuleList(forIdentifier: "gi-offline-v1", encodedContentRuleList: Self.offlineRules)
                    guard let list else { throw BundleError.cannotDecrypt }
                    web.configuration.userContentController.add(list)
                    web.load(URLRequest(url: BundleSchemeHandler.url))
                } catch {
                    // Fail closed: without the network block the bundle doesn't load.
                    web.loadHTMLString("<p style='font:17px -apple-system;padding:2em'>This challenge couldn't be opened.</p>", baseURL: nil)
                }
            }
        }

        func userContentController(
            _ userContentController: WKUserContentController,
            didReceive message: WKScriptMessage
        ) async -> (Any?, String?) {
            guard message.frameInfo.isMainFrame,
                  message.frameInfo.securityOrigin.protocol == BundleSchemeHandler.scheme
            else { return (nil, "not allowed") }
            return await handler.handle(message.body)
        }

        func webView(
            _ webView: WKWebView,
            decidePolicyFor navigationAction: WKNavigationAction
        ) async -> WKNavigationActionPolicy {
            let url = navigationAction.request.url
            return url == BundleSchemeHandler.url || url?.scheme == "about" ? .allow : .cancel
        }

        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
            webView.load(URLRequest(url: BundleSchemeHandler.url))
        }
    }
}

/// Serves the bundle from memory at gi-bundle://challenge/index.html.
final class BundleSchemeHandler: NSObject, WKURLSchemeHandler {
    static let scheme = "gi-bundle"
    static let url = URL(string: "gi-bundle://challenge/index.html")!
    static let contentSecurityPolicy = [
        "default-src 'none'",
        "script-src 'unsafe-inline'",
        "style-src 'unsafe-inline'",
        "img-src data: blob:",
        "media-src data: blob:",
        "font-src data:",
        "connect-src 'none'",
        "frame-src 'none'",
        "form-action 'none'",
        "base-uri 'none'",
    ].joined(separator: "; ")

    private let html: Data

    init(html: Data) {
        self.html = html
    }

    func webView(_ webView: WKWebView, start task: any WKURLSchemeTask) {
        guard task.request.url == Self.url else {
            task.didFailWithError(URLError(.fileDoesNotExist))
            return
        }
        let response = HTTPURLResponse(url: Self.url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: [
            "Content-Type": "text/html; charset=utf-8",
            "Content-Security-Policy": Self.contentSecurityPolicy,
            "Cache-Control": "no-store",
        ])!
        task.didReceive(response)
        task.didReceive(html)
        task.didFinish()
    }

    func webView(_ webView: WKWebView, stop task: any WKURLSchemeTask) {}
}
