import SwiftUI
import WebKit

struct DraftModelComparison: View {
    let client: OwnwardClient
    let models: [String]
    let onSelect: (String) -> Void
    @Environment(AppSettings.self) private var settings
    @Environment(\.dismiss) private var dismiss
    @State private var page: DraftModelPage?
    @State private var failed = false

    var body: some View {
        NavigationStack {
            Group {
                if failed || !settings.canUseDraftPage(client) {
                    ContentUnavailableView {
                        Label(tr("暂时无法对比模型", "Model comparison unavailable"), systemImage: "exclamationmark.circle")
                    } actions: {
                        Button(tr("返回原列表", "Return to model list")) { dismiss() }
                    }
                } else if let page {
                    DraftComparisonWebView(page: page, select: { slug in
                        guard settings.canUseDraftPage(client) else { return }
                        onSelect(slug)
                        dismiss()
                    }, fail: { failed = true })
                } else {
                    ProgressView()
                }
            }
            .navigationTitle(tr("对比模型", "Compare models"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(tr("关闭", "Close")) { dismiss() }
                }
            }
        }
        .task {
            guard settings.canUseDraftPage(client) else { return }
            do {
                let fetched = try await DraftModelPage.load(client, models: models)
                guard !Task.isCancelled, settings.canUseDraftPage(client) else { return }
                page = fetched
            } catch {
                failed = true
            }
        }
    }
}

private struct DraftComparisonWebView: UIViewRepresentable {
    let page: DraftModelPage
    let select: (String) -> Void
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
        let parent: DraftComparisonWebView
        init(_ parent: DraftComparisonWebView) { self.parent = parent }

        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
            guard action.targetFrame?.isMainFrame == true, let url = action.request.url else { return .cancel }
            if action.navigationType == .other, url.absoluteString == "about:blank" { return .allow }
            if action.navigationType == .linkActivated, action.sourceFrame.isMainFrame, let slug = parent.page.selection(url) {
                parent.select(slug)
            }
            return .cancel
        }

        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { parent.fail() }
        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { parent.fail() }
        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { parent.fail() }
    }
}
