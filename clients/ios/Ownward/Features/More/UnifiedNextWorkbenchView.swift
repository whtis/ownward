// iOS 新一代跨端统一工作台容器（加载主机 /next 标准 React 界面，支持一键切回旧原生版与断网安全逃生）。
import SwiftUI
import UIKit
import WebKit

struct UnifiedNextWorkbenchView: View {
    let client: OwnwardClient
    let profileId: String
    var pendingWebPath: String? = nil
    var onConsumedPendingWebPath: () -> Void = {}
    let onExitToLegacy: (UnifiedExitTarget) -> Void

    @Environment(\.openURL) private var openURL
    @State private var session: UnifiedHandshakeSession?
    @State private var errorMessage: String?
    @State private var reloadRevision = 0
    @State private var isWebReady = false

    var body: some View {
        ZStack {
            OW.bg.ignoresSafeArea()
            if let errorMessage {
                VStack(spacing: 18) {
                    Image(systemName: "exclamationmark.triangle")
                        .font(.system(size: 36, weight: .medium))
                        .foregroundStyle(OW.warn)
                    Text(tr("无法打开新版统一工作台", "Could Not Load Unified Workbench"))
                        .font(.owTitleM.weight(.semibold))
                        .foregroundStyle(OW.text)
                    Text(errorMessage)
                        .font(.owBodyS)
                        .foregroundStyle(OW.textSecondary)
                        .multilineTextAlignment(.center)
                        .padding(.horizontal, 28)
                    HStack(spacing: 12) {
                        Button {
                            Haptics.tap()
                            self.errorMessage = nil
                            self.session = nil
                            reloadRevision += 1
                        } label: {
                            Text(tr("重试连接", "Retry"))
                                .font(.owBody.weight(.medium))
                                .padding(.horizontal, 18)
                                .padding(.vertical, 10)
                                .background(OW.surface1, in: RoundedRectangle(cornerRadius: OWRadius.m))
                        }
                        .buttonStyle(.plain)

                        Button {
                            Haptics.tap()
                            onExitToLegacy(UnifiedExitTarget(tab: "more"))
                        } label: {
                            Text(tr("切回旧原生版", "Switch to Legacy Native"))
                                .font(.owBody.weight(.semibold))
                                .foregroundStyle(.white)
                                .padding(.horizontal, 18)
                                .padding(.vertical, 10)
                                .background(OW.accent, in: RoundedRectangle(cornerRadius: OWRadius.m))
                        }
                        .buttonStyle(.plain)
                    }
                }
            } else if let session {
                ZStack(alignment: .topTrailing) {
                    UnifiedNextWebContainer(
                        handshake: session,
                        profileId: profileId,
                        pendingWebPath: pendingWebPath,
                        onConsumedPendingWebPath: onConsumedPendingWebPath,
                        onWebReady: { isWebReady = true },
                        onExitToLegacy: onExitToLegacy,
                        onOpenExternal: { url in openURL(url) },
                        onFail: { msg in self.errorMessage = msg }
                    )
                    .ignoresSafeArea(edges: .bottom)

                    if !isWebReady {
                        Button {
                            Haptics.tap()
                            onExitToLegacy(UnifiedExitTarget(tab: "more"))
                        } label: {
                            Text(tr("切回旧原生版", "Legacy Native"))
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(OW.text)
                                .padding(.horizontal, 12)
                                .padding(.vertical, 7)
                                .background(OW.surface2, in: Capsule())
                        }
                        .buttonStyle(.plain)
                        .padding(.top, 8)
                        .padding(.trailing, 12)
                    }
                }
                .task(id: "\(session.entryURL.absoluteString)|\(reloadRevision)") {
                    try? await Task.sleep(for: .seconds(15))
                    guard !Task.isCancelled, !isWebReady, errorMessage == nil else { return }
                    errorMessage = tr("新版工作台首屏加载超时，请重试或切回旧原生版。", "Unified workbench timed out loading. Retry or switch back to native UI.")
                }
            } else {
                VStack(spacing: 14) {
                    ProgressView()
                    Text(tr("正在连接新版统一工作台…", "Connecting to Unified Workbench…"))
                        .font(.owBodyS)
                        .foregroundStyle(OW.textSecondary)
                    Button {
                        Haptics.tap()
                        onExitToLegacy(UnifiedExitTarget(tab: "more"))
                    } label: {
                        Text(tr("返回旧原生版", "Back to Native UI"))
                            .font(.owBodyS)
                            .foregroundStyle(OW.accent)
                    }
                    .padding(.top, 6)
                }
            }
        }
        .task(id: "\(profileId)|\(client.base)|\(reloadRevision)") {
            errorMessage = nil
            session = nil
            isWebReady = false
            do {
                let hs = try await UnifiedNextHandshake.authenticate(
                    baseURL: client.base,
                    token: client.token,
                    english: UILang.current == .en
                )
                guard !Task.isCancelled else { return }
                session = hs
            } catch {
                guard !Task.isCancelled else { return }
                errorMessage = error.localizedDescription
            }
        }
    }
}

private final class WeakUnifiedScriptProxy: NSObject, WKScriptMessageHandler {
    weak var target: WKScriptMessageHandler?
    init(_ target: WKScriptMessageHandler) { self.target = target }
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        target?.userContentController(userContentController, didReceive: message)
    }
}

private struct UnifiedNextWebContainer: UIViewRepresentable {
    let handshake: UnifiedHandshakeSession
    let profileId: String
    let pendingWebPath: String?
    let onConsumedPendingWebPath: () -> Void
    let onWebReady: () -> Void
    let onExitToLegacy: (UnifiedExitTarget) -> Void
    let onOpenExternal: (URL) -> Void
    let onFail: (String) -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(self)
    }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        let store: WKWebsiteDataStore = profileId.isEmpty
            ? .nonPersistent()
            : WKWebsiteDataStore(forIdentifier: UnifiedNextLogic.dataStoreIdentifier(for: profileId))
        config.websiteDataStore = store
        config.defaultWebpagePreferences.allowsContentJavaScript = true
        config.allowsInlineMediaPlayback = true
        let proxy = WeakUnifiedScriptProxy(context.coordinator)
        config.userContentController.add(proxy, name: "ownwardNextReady")
        config.userContentController.add(proxy, name: "ownwardDownload")

        let webView = WKWebView(frame: .zero, configuration: config)
        webView.allowsBackForwardNavigationGestures = true
        webView.allowsLinkPreview = false
        webView.isOpaque = false
        webView.backgroundColor = .clear
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.customUserAgent = "OwnwardIOS/\(AppVersion.name) Mobile Safari"
        webView.navigationDelegate = context.coordinator
        webView.uiDelegate = context.coordinator
        context.coordinator.webView = webView

        let cookies = handshake.cookies
        let entryURL = handshake.entryURL
        Task { @MainActor in
            for cookie in cookies {
                await store.httpCookieStore.setCookie(cookie)
            }
            var request = URLRequest(url: entryURL, cachePolicy: .reloadRevalidatingCacheData, timeoutInterval: 20)
            request.httpShouldHandleCookies = true
            webView.load(request)
        }
        return webView
    }

    func updateUIView(_ uiView: WKWebView, context: Context) {
        context.coordinator.parent = self
        context.coordinator.flushPendingWebPathIfReady()
    }

    static func dismantleUIView(_ uiView: WKWebView, coordinator: Coordinator) {
        uiView.stopLoading()
        uiView.configuration.userContentController.removeScriptMessageHandler(forName: "ownwardNextReady")
        uiView.configuration.userContentController.removeScriptMessageHandler(forName: "ownwardDownload")
        uiView.navigationDelegate = nil
        uiView.uiDelegate = nil
    }

    @MainActor
    final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler, WKDownloadDelegate {
        var parent: UnifiedNextWebContainer
        weak var webView: WKWebView?
        private var ready = false
        private var downloadDestinations: [ObjectIdentifier: URL] = [:]

        init(_ parent: UnifiedNextWebContainer) {
            self.parent = parent
        }

        private static func topPresenter() -> UIViewController? {
            let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
            let win = scenes.flatMap(\.windows).first(where: \.isKeyWindow) ?? scenes.flatMap(\.windows).first
            var vc = win?.rootViewController
            while let presented = vc?.presentedViewController { vc = presented }
            return vc
        }

        private static func sanitizeFileName(_ raw: String) -> String {
            let clean = raw.replacingOccurrences(of: "/", with: "_")
                .replacingOccurrences(of: "\\", with: "_")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            return clean.isEmpty ? "ownward-export" : clean
        }

        private static func presentShareSheet(for fileURL: URL) {
            guard let presenter = topPresenter() else { return }
            let sheet = UIActivityViewController(activityItems: [fileURL], applicationActivities: nil)
            if let pop = sheet.popoverPresentationController {
                pop.sourceView = presenter.view
                pop.sourceRect = CGRect(x: presenter.view.bounds.midX, y: 64, width: 1, height: 1)
            }
            presenter.present(sheet, animated: true)
        }

        func flushPendingWebPathIfReady() {
            guard ready, let path = parent.pendingWebPath, !path.isEmpty, let wv = webView else { return }
            parent.onConsumedPendingWebPath()
            guard let data = try? JSONSerialization.data(withJSONObject: [path]),
                  let arr = String(data: data, encoding: .utf8) else { return }
            let lit = String(arr.dropFirst().dropLast())
            wv.evaluateJavaScript("window.__ownwardNavigate && window.__ownwardNavigate(\(lit))", completionHandler: nil)
        }

        func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
            guard message.frameInfo.isMainFrame,
                  let frameURL = message.frameInfo.request.url ?? webView?.url,
                  UnifiedNextLogic.sameOrigin(frameURL, parent.handshake.origin) else { return }
            if message.name == "ownwardNextReady" {
                ready = true
                parent.onWebReady()
                flushPendingWebPathIfReady()
                return
            }
            if message.name == "ownwardDownload", let dict = message.body as? [String: Any] {
                let name = Self.sanitizeFileName((dict["name"] as? String) ?? "ownward-export")
                let body = (dict["body"] as? String) ?? ""
                let isBase64 = (dict["isBase64"] as? Bool) ?? false
                let fileData: Data? = isBase64 ? Data(base64Encoded: body) : body.data(using: .utf8)
                guard let fileData else { return }
                let dir = FileManager.default.temporaryDirectory.appendingPathComponent("ownward_exports", isDirectory: true)
                try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
                let dst = dir.appendingPathComponent(name)
                try? FileManager.default.removeItem(at: dst)
                if (try? fileData.write(to: dst, options: .atomic)) != nil {
                    Self.presentShareSheet(for: dst)
                }
            }
        }

        func webView(
            _ webView: WKWebView,
            decidePolicyFor navigationAction: WKNavigationAction
        ) async -> WKNavigationActionPolicy {
            guard let url = navigationAction.request.url else { return .cancel }
            let isMain = navigationAction.targetFrame?.isMainFrame ?? true
            if navigationAction.shouldPerformDownload && UnifiedNextLogic.sameOrigin(url, parent.handshake.origin) {
                return .download
            }
            switch UnifiedNextLogic.classifyNavigation(target: url, hostOrigin: parent.handshake.origin, isMainFrame: isMain) {
            case .exitToLegacy(let target):
                Haptics.selection()
                parent.onExitToLegacy(target)
                return .cancel
            case .allowInWebView:
                return .allow
            case .openExternal(let extURL):
                if isMain || navigationAction.navigationType == .linkActivated {
                    parent.onOpenExternal(extURL)
                }
                return .cancel
            case .cancel:
                return .cancel
            }
        }

        func webView(
            _ webView: WKWebView,
            decidePolicyFor navigationResponse: WKNavigationResponse
        ) async -> WKNavigationResponsePolicy {
            if navigationResponse.isForMainFrame,
               let http = navigationResponse.response as? HTTPURLResponse,
               http.statusCode >= 400 {
                parent.onFail(tr("加载新版工作台失败（HTTP \(String(http.statusCode))），请重试或切回旧原生版。", "Unified workbench returned HTTP \(String(http.statusCode)). Retry or switch back to native UI."))
                return .cancel
            }
            if !navigationResponse.canShowMIMEType {
                return .download
            }
            if let http = navigationResponse.response as? HTTPURLResponse,
               let disp = http.value(forHTTPHeaderField: "Content-Disposition"),
               disp.lowercased().contains("attachment") {
                return .download
            }
            return .allow
        }

        func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
            download.delegate = self
        }

        func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
            download.delegate = self
        }

        func download(
            _ download: WKDownload,
            decideDestinationUsing response: URLResponse,
            suggestedFilename: String,
            completionHandler: @escaping @MainActor (URL?) -> Void
        ) {
            let dir = FileManager.default.temporaryDirectory.appendingPathComponent("ownward_exports", isDirectory: true)
            try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            let dst = dir.appendingPathComponent(Self.sanitizeFileName(suggestedFilename))
            try? FileManager.default.removeItem(at: dst)
            downloadDestinations[ObjectIdentifier(download)] = dst
            completionHandler(dst)
        }

        func downloadDidFinish(_ download: WKDownload) {
            if let dst = downloadDestinations.removeValue(forKey: ObjectIdentifier(download)) {
                Self.presentShareSheet(for: dst)
            }
        }

        func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
            downloadDestinations.removeValue(forKey: ObjectIdentifier(download))
        }

        func webView(
            _ webView: WKWebView,
            createWebViewWith configuration: WKWebViewConfiguration,
            for navigationAction: WKNavigationAction,
            windowFeatures: WKWindowFeatures
        ) -> WKWebView? {
            if let url = navigationAction.request.url {
                switch UnifiedNextLogic.classifyNavigation(target: url, hostOrigin: parent.handshake.origin, isMainFrame: true) {
                case .exitToLegacy(let target):
                    parent.onExitToLegacy(target)
                case .allowInWebView:
                    if url.path.hasPrefix("/api/") {
                        webView.load(URLRequest(url: url))
                    } else {
                        parent.onOpenExternal(url)
                    }
                case .openExternal(let extURL):
                    parent.onOpenExternal(extURL)
                case .cancel:
                    break
                }
            }
            return nil
        }

        func webView(
            _ webView: WKWebView,
            runJavaScriptAlertPanelWithMessage message: String,
            initiatedByFrame frame: WKFrameInfo,
            completionHandler: @escaping @MainActor () -> Void
        ) {
            guard frame.isMainFrame, let presenter = Self.topPresenter() else {
                completionHandler()
                return
            }
            let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: tr("好", "OK"), style: .default) { _ in completionHandler() })
            presenter.present(alert, animated: true)
        }

        func webView(
            _ webView: WKWebView,
            runJavaScriptConfirmPanelWithMessage message: String,
            initiatedByFrame frame: WKFrameInfo,
            completionHandler: @escaping @MainActor (Bool) -> Void
        ) {
            guard frame.isMainFrame, let presenter = Self.topPresenter() else {
                completionHandler(false)
                return
            }
            let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: tr("取消", "Cancel"), style: .cancel) { _ in completionHandler(false) })
            alert.addAction(UIAlertAction(title: tr("确认", "Confirm"), style: .default) { _ in completionHandler(true) })
            presenter.present(alert, animated: true)
        }

        func webView(
            _ webView: WKWebView,
            runJavaScriptTextInputPanelWithPrompt prompt: String,
            defaultText: String?,
            initiatedByFrame frame: WKFrameInfo,
            completionHandler: @escaping @MainActor (String?) -> Void
        ) {
            guard frame.isMainFrame, let presenter = Self.topPresenter() else {
                completionHandler(nil)
                return
            }
            let alert = UIAlertController(title: nil, message: prompt, preferredStyle: .alert)
            alert.addTextField { tf in tf.text = defaultText }
            alert.addAction(UIAlertAction(title: tr("取消", "Cancel"), style: .cancel) { _ in completionHandler(nil) })
            alert.addAction(UIAlertAction(title: tr("确定", "OK"), style: .default) { _ in
                completionHandler(alert.textFields?.first?.text)
            })
            presenter.present(alert, animated: true)
        }

        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
            parent.onFail(tr("页面进程已中断，请点重试恢复。", "Web content process terminated. Tap Retry to reload."))
        }

        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            let ns = error as NSError
            if ns.domain == NSURLErrorDomain && ns.code == NSURLErrorCancelled { return }
            parent.onFail(error.userMessage)
        }
    }
}
