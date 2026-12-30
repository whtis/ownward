import SwiftUI
import WebKit

struct HostInfoSheet: View {
    let client: OwnwardClient
    let kind: HostInfoKind
    let provider: String?
    var tier: String? = nil
    let title: String
    @Environment(AppSettings.self) private var settings
    @Environment(\.dismiss) private var dismiss
    @State private var page: HostInfoPage?
    @State private var failed = false

    var body: some View {
        NavigationStack {
            Group {
                if failed || !settings.canUseDraftPage(client) {
                    ContentUnavailableView {
                        Label(tr("暂时无法加载详情", "Details unavailable"), systemImage: "exclamationmark.circle")
                    } actions: {
                        Button(tr("返回", "Back")) { dismiss() }
                    }
                } else if let page {
                    HostReadOnlyWebView(page: page, fail: { failed = true })
                } else {
                    ProgressView()
                }
            }
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(tr("关闭", "Close")) { dismiss() }
                }
            }
        }
        .task {
            guard settings.canUseDraftPage(client) else {
                failed = true
                return
            }
            do {
                let fetched = try await HostInfoPage.load(client, kind: kind, provider: provider, tier: tier)
                guard !Task.isCancelled, settings.canUseDraftPage(client) else { return }
                page = fetched
            } catch {
                failed = true
            }
        }
    }
}

private struct HostReadOnlyWebView: UIViewRepresentable {
    let page: HostInfoPage
    let fail: () -> Void

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.defaultWebpagePreferences.allowsContentJavaScript = false
        let view = WKWebView(frame: .zero, configuration: config)
        view.allowsLinkPreview = false
        view.navigationDelegate = context.coordinator
        view.loadHTMLString(page.html, baseURL: nil)
        return view
    }

    func updateUIView(_ view: WKWebView, context: Context) {}

    static func dismantleUIView(_ view: WKWebView, coordinator: Coordinator) {
        view.stopLoading()
        view.navigationDelegate = nil
    }

    @MainActor final class Coordinator: NSObject, WKNavigationDelegate {
        let parent: HostReadOnlyWebView
        init(_ parent: HostReadOnlyWebView) { self.parent = parent }

        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
            guard action.targetFrame?.isMainFrame == true, let url = action.request.url else { return .cancel }
            if action.navigationType == .other, url.absoluteString == "about:blank" { return .allow }
            return .cancel
        }

        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { parent.fail() }
        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { parent.fail() }
        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { parent.fail() }
    }
}
