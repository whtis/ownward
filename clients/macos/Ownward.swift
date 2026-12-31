// Ownward 桌面版（macOS）：一个原生窗口装本机 daemon 的 web 工作台（web/）。
//
// 只做壳：界面和功能只有 web/ 一份。2026-08 撤掉 SwiftUI 客户端的教训是另写一套界面会和 web 越走越远（ROADMAP 开头），
// 所以这里不画任何业务界面，只补浏览器标签页给不了的：独立窗口与 Dock 图标、原生菜单与快捷键、
// 文件选择 / 下载 / 新窗口 / 外链交给系统、daemon 没起来时等它、标题栏跟随页面主题色。
//
// 地址：--url 参数 > `defaults write ai.ownward.desktop url <地址>` > http://127.0.0.1:4517（dashboard.port 默认值）
// 构建：clients/macos/build.sh（swiftc 单文件，零依赖）。验证用的无界面截图：Ownward --snapshot out.png [--path /?tab=today] [--size 1440x900] [--wait 4] [--eval <js>]
import Cocoa
import WebKit

// MARK: - 配置

enum Config {
    static let args = CommandLine.arguments
    static func arg(_ name: String) -> String? {
        guard let i = args.firstIndex(of: name), i + 1 < args.count else { return nil }
        return args[i + 1]
    }

    // The LaunchAgent owns its config root and optional overlay. Read only the
    // dashboard port so a Finder relaunch can reconnect to a source installation.
    static let servicePort: Int = {
        let env = ProcessInfo.processInfo.environment
        let home = env["HOME"] ?? NSHomeDirectory()
        let label = env["OWNWARD_DAEMON_LABEL"] ?? "ai.ownward.v4.daemon"
        let plist = URL(fileURLWithPath: home).appendingPathComponent("Library/LaunchAgents/\(label).plist")
        guard let job = NSDictionary(contentsOf: plist) as? [String: Any],
              let vars = job["EnvironmentVariables"] as? [String: String],
              let source = job["WorkingDirectory"] as? String else {
            return Int(env["OWNWARD_DASHBOARD_PORT"] ?? "") ?? 4517
        }
        let configRoot = vars["OWNWARD_CONFIG_ROOT"] ?? source
        let local = URL(fileURLWithPath: configRoot).appendingPathComponent("config.json").path
        for file in [vars["OWNWARD_CONFIG_OVERLAY"], vars["OWNWARD_V4_OVERLAY"], local].compactMap({ $0 }) {
            guard let data = try? Data(contentsOf: URL(fileURLWithPath: (file as NSString).expandingTildeInPath)),
                  let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
                  let dashboard = json["dashboard"] as? [String: Any],
                  let port = dashboard["port"] as? Int, (1...65535).contains(port) else { continue }
            return port
        }
        return 4517
    }()

    static var base: URL { ConnectionEndpointBox.shared.current().baseURL }
    static var isRemote: Bool { ConnectionEndpointBox.shared.current().isRemote }

    static func url(_ path: String) -> URL {
        ConnectionEndpointBox.shared.current().url(path)
    }

    static let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "dev"
    static let build = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "0"

    /// 授权和原生桥严格比较协议、主机名与有效端口。
    static func sameOrigin(_ u: URL) -> Bool {
        ConnectionLogic.sameOrigin(u, base)
    }

    static let workbenchPaths: Set<String> = [
        "", "/", "/index.html",
        "/library", "/library/", "/notes", "/notes/",
        "/next", "/next/", "/next/library", "/next/library/", "/next/notes", "/next/notes/"
    ]

    static func isWorkbench(_ u: URL) -> Bool {
        sameOrigin(u) && workbenchPaths.contains(u.path)
    }

    static func adaptRoute(_ path: String, forCurrent curURL: URL?) -> String {
        guard let curPath = curURL?.path, (curPath == "/next" || curPath.hasPrefix("/next/")) else {
            return path
        }
        if path.hasPrefix("/?") { return "/next" + path.dropFirst() }
        if path == "/library" || path.hasPrefix("/library?") { return "/next" + path }
        if path == "/notes" || path.hasPrefix("/notes?") { return "/next/library" + path.dropFirst(6) }
        return path
    }
}

// MARK: - 共用的 WebKit 配置

@MainActor
enum Web {
    /// 新窗口（主窗口、⌘N、页面里 target=_blank 的站内链接）都从这里拿配置：按当前连接模式 / 远程 Profile 隔离持久化数据
    static func configuration(logger: WKScriptMessageHandler?) -> WKWebViewConfiguration {
        let c = WKWebViewConfiguration()
        let cm = ConnectionManager.shared
        c.websiteDataStore = cm.currentWebsiteDataStore()
        c.applicationNameForUserAgent = "OwnwardDesktop/\(Config.version)"
        c.preferences.isElementFullscreenEnabled = true
        c.preferences.javaScriptCanOpenWindowsAutomatically = false
        let profilesJSON = jsonObjectLiteral(cm.bridgeProfilesPayload())
        let activeProfileIdLit = jsonLiteral(cm.isRemote ? (cm.activeProfile?.id ?? "") : "")
        let desktopScript = """
        (() => {
          if (location.origin !== new URL(\(jsonLiteral(cm.baseURL.absoluteString))).origin ||
              !["/", "/index.html", "/library", "/library/", "/notes", "/notes/", "/next", "/next/", "/next/library", "/next/library/", "/next/notes", "/next/notes/"].includes(location.pathname)) return;
          window.__ownwardDesktop = {
            isDesktop: true,
            mode: \(jsonLiteral(cm.mode.rawValue)),
            isRemote: \(cm.isRemote ? "true" : "false"),
            serverOrigin: \(jsonLiteral(cm.baseURL.absoluteString)),
            serverLabel: \(jsonLiteral(cm.serverLabel)),
            activeProfileId: \(activeProfileIdLit),
            canConnectRemote: \(cm.canConnectRemote ? "true" : "false"),
            profiles: \(profilesJSON),
            clientId: \(jsonLiteral(cm.clientId)),
            localNotificationsEnabled: \(cm.localNotificationsEnabled ? "true" : "false"),
            version: \(jsonLiteral(Config.version)),
            build: \(Int(Config.build) ?? 0),
            post: (action, payload) => {
              try {
                const msg = (payload && typeof payload === "object") ? Object.assign({ action }, payload) : { action };
                webkit.messageHandlers.ownwardDesktop.postMessage(msg);
              } catch (_) {}
            }
          };
        })();
        """
        c.userContentController.addUserScript(WKUserScript(source: desktopScript, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        if let logger { attachLogger(c, logger) }
        return c
    }

    private static func jsonLiteral(_ value: String) -> String {
        guard let data = try? JSONSerialization.data(withJSONObject: [value]),
              let arr = String(data: data, encoding: .utf8) else { return "\"\"" }
        return String(arr.dropFirst().dropLast())
    }

    static func jsonObjectLiteral(_ value: Any) -> String {
        guard let data = try? JSONSerialization.data(withJSONObject: value),
              let json = String(data: data, encoding: .utf8) else { return "[]" }
        return json
    }

    /// 截图模式：页面里的报错（脚本异常、未处理的 Promise、console.error、资源载不进来）转给原生打到 stdout
    static func attachLogger(_ c: WKWebViewConfiguration, _ logger: WKScriptMessageHandler) {
        let js = """
        (() => {
          const post = (m) => { try { webkit.messageHandlers.ownwardLog.postMessage(String(m)); } catch (_) {} };
          addEventListener("error", (e) => post(e.message ? "error: " + e.message : "resource: " + (e.target && (e.target.src || e.target.href) || "?")), true);
          addEventListener("unhandledrejection", (e) => post("rejection: " + (e.reason && e.reason.message || e.reason)));
          const ce = console.error.bind(console);
          console.error = (...a) => { post("console.error: " + a.map(String).join(" ")); ce(...a); };
        })();
        """
        c.userContentController.addUserScript(WKUserScript(source: js, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        c.userContentController.add(logger, name: "ownwardLog")
    }
}

// MARK: - 一个窗口

@MainActor
final class BrowserWindowController: NSWindowController, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate, WKScriptMessageHandler {
    let webView: WKWebView
    private var observers: [NSKeyValueObservation] = []
    private var retryTimer: Timer?
    /// 这个窗口要去的地址：daemon 连不上时，重试成功后回到这里（新窗口由 createWebViewWith 填）
    var pendingURL: URL?
    /// 主框架是否已载入同源工作台页面：未就绪或处于离线占位页时，route() 直接走 load() 而非 evaluateJavaScript
    private(set) var isPageReady = false
    private var downloads: [ObjectIdentifier: URL] = [:]
    var onClose: ((BrowserWindowController) -> Void)?
    var onFirstLoad: ((BrowserWindowController) -> Void)?

    /// configuration 由调用方给：新窗口必须用 WebKit 在 createWebViewWith 里递过来的那一份
    init(configuration: WKWebViewConfiguration, size: NSSize? = nil, autosave: Bool = false) {
        webView = WKWebView(frame: .zero, configuration: configuration)
        let frame = NSRect(origin: .zero, size: size ?? Self.defaultSize())
        let window = NSWindow(contentRect: frame, styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
        super.init(window: window)
        window.title = "Ownward"
        if ConnectionManager.shared.isRemote {
            window.subtitle = "远程 · \(ConnectionManager.shared.serverLabel)"
        }
        window.minSize = NSSize(width: 375, height: 520)
        window.titlebarAppearsTransparent = true
        window.backgroundColor = NSColor(srgbRed: 0x0c / 255, green: 0x11 / 255, blue: 0x18 / 255, alpha: 1)
        window.delegate = self
        window.contentView = webView
        window.isReleasedWhenClosed = false
        if autosave {
            window.center()
            window.setFrameAutosaveName("Ownward.main")
        } else if let key = NSApp.keyWindow {
            window.setFrameTopLeftPoint(NSPoint(x: key.frame.minX + 28, y: key.frame.maxY - 28))
        } else {
            window.center()
        }

        NotificationCenter.default.addObserver(self, selector: #selector(setupProgress), name: DesktopSetup.updated, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(pushUpdaterState), name: DesktopUpdater.stateChanged, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(handleNetworkRecovered), name: ConnectionManager.networkRecovered, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(handleAuthStateChanged), name: ConnectionManager.authStateChanged, object: nil)
        webView.configuration.userContentController.removeScriptMessageHandler(forName: "ownwardDesktop")
        webView.configuration.userContentController.add(self, name: "ownwardDesktop")
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.allowsBackForwardNavigationGestures = true
        webView.allowsMagnification = true
        if #available(macOS 13.3, *) { webView.isInspectable = true }   // Safari「开发」菜单里能连上调试
        let zoom = UserDefaults.standard.double(forKey: "zoom")
        if zoom > 0 { webView.pageZoom = zoom }

        observers.append(webView.observe(\.title, options: [.new]) { [weak self] wv, _ in
            MainActor.assumeIsolated { self?.window?.title = (wv.title?.isEmpty == false ? wv.title! : "Ownward") }
        })
        // 标题栏跟页面的 <meta name="theme-color">（皮肤切换会改它）：底色一致，标题字按亮暗换色
        observers.append(webView.observe(\.themeColor, options: [.initial, .new]) { [weak self] wv, _ in
            MainActor.assumeIsolated { self?.applyTheme(wv.themeColor) }
        })
    }

    required init?(coder: NSCoder) { fatalError("不用 storyboard") }

    static func defaultSize() -> NSSize {
        let vis = NSScreen.main?.visibleFrame.size ?? NSSize(width: 1440, height: 900)
        return NSSize(width: min(1440, vis.width * 0.9), height: min(900, vis.height * 0.9))
    }

    func load(_ url: URL) {
        pendingURL = url
        isPageReady = false
        let cm = ConnectionManager.shared
        let setup = DesktopSetup.shared
        if DesktopSetup.isLocal && (setup.holdsWorkbench || (setup.needsUpgrade && !setup.attemptedUpgrade)) {
            startRetry()
            setup.start()
            setupProgress()
            return
        }
        if cm.isRemote {
            switch cm.authState {
            case .expired(let msg):
                stopRetry()
                showOffline("需要重新验证远程令牌", detail: msg, retry: false, connectAction: true)
                return
            case .rateLimited(let msg):
                stopRetry()
                showOffline("远程主机已限流保护", detail: msg, retry: false, connectAction: true)
                return
            case .ok:
                break
            }
            if cm.needsCookieSyncForCurrentOrigin {
                showOffline("正在连接远程主机", detail: "\(cm.serverLabel) · \(cm.baseURL.absoluteString)", progress: true, connectAction: true)
                cm.ensureWebSessionSynced(into: webView.configuration.websiteDataStore) { [weak self] result in
                    guard let self else { return }
                    switch result {
                    case .success:
                        self.webView.load(URLRequest(url: url))
                    case .failure(let err):
                        if err.isAuthOrRateLimit {
                            self.stopRetry()
                            self.showOffline("远程验证未通过", detail: err.localizedDescription, retry: false, connectAction: true)
                        } else if case .atsRequiresHTTPS = err {
                            self.stopRetry()
                            self.showOffline("需要 HTTPS 连接", detail: err.localizedDescription, retry: false, connectAction: true)
                        } else if case .incompatibleServer = err {
                            self.stopRetry()
                            self.showOffline("远端主机版本过旧", detail: err.localizedDescription, retry: true, connectAction: true)
                        } else {
                            self.showOffline("无法连接远程主机 \(cm.serverLabel)", detail: err.localizedDescription, retry: true, connectAction: true)
                            self.startRetry()
                        }
                    }
                }
                return
            }
        }
        webView.load(URLRequest(url: url))
    }

    private func applyTheme(_ color: NSColor?) {
        guard let window else { return }
        guard let c = color?.usingColorSpace(.sRGB) else { return }
        window.backgroundColor = c
        let lum = 0.2126 * c.redComponent + 0.7152 * c.greenComponent + 0.0722 * c.blueComponent
        window.appearance = NSAppearance(named: lum < 0.5 ? .darkAqua : .aqua)
    }

    // MARK: 菜单动作（经响应链落到当前窗口）

    @objc func reloadPage(_ sender: Any?) {
        if retryTimer != nil, let u = pendingURL {
            if DesktopSetup.isLocal { DesktopSetup.shared.retry() }
            load(u)
        } else if !isPageReady, let u = pendingURL {
            load(u)
        } else {
            webView.reload()
        }
    }
    @objc func goBackPage(_ sender: Any?) { webView.goBack() }
    @objc func goForwardPage(_ sender: Any?) { webView.goForward() }
    @objc func zoomIn(_ sender: Any?) { setZoom(webView.pageZoom * 1.1) }
    @objc func zoomOut(_ sender: Any?) { setZoom(webView.pageZoom / 1.1) }
    @objc func zoomReset(_ sender: Any?) { setZoom(1) }
    private func setZoom(_ z: CGFloat) {
        let v = max(0.5, min(2.5, (z * 100).rounded() / 100))
        webView.pageZoom = v
        UserDefaults.standard.set(Double(v), forKey: "zoom")
    }
    /// 站内跳转不整页刷新：优先调前端 window.__ownwardNavigate（支持同路由重聚焦刷新），回退 pushState + popstate；页面未就绪时直接 load
    @objc func openSettings(_ sender: Any?) { route("/?tab=settings") }
    func route(_ path: String) {
        let effectivePath = Config.adaptRoute(path, forCurrent: webView.url)
        let targetURL = Config.url(effectivePath)
        pendingURL = targetURL
        guard isPageReady, let curURL = webView.url, Config.isWorkbench(curURL) else {
            load(targetURL)
            return
        }
        // 地址按 JSON 字符串字面量写进脚本（引号、反斜杠、换行都转义好）
        guard let data = try? JSONSerialization.data(withJSONObject: [effectivePath]), let arr = String(data: data, encoding: .utf8) else { load(targetURL); return }
        let lit = String(arr.dropFirst().dropLast())
        let js = """
        (() => {
          const p = \(lit);
          if (typeof window.__ownwardNavigate === "function") return Boolean(window.__ownwardNavigate(p));
          history.pushState(null, "", p);
          dispatchEvent(new PopStateEvent("popstate"));
          return true;
        })()
        """
        webView.evaluateJavaScript(js) { [weak self] result, err in
            let ok = (result as? Bool) ?? (result as? NSNumber)?.boolValue ?? false
            if err != nil || !ok {
                MainActor.assumeIsolated { self?.load(targetURL) }
            }
        }
    }
    @objc func openInBrowser(_ sender: Any?) {
        if let u = webView.url, Config.sameOrigin(u) { NSWorkspace.shared.open(u) } else { NSWorkspace.shared.open(Config.base) }
    }
    @objc func copyPageURL(_ sender: Any?) {
        guard let u = webView.url, Config.sameOrigin(u) else { return }
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(u.absoluteString, forType: .string)
    }

    func validateMenuItem(_ item: NSMenuItem) -> Bool {
        switch item.action {
        case #selector(goBackPage(_:)): return webView.canGoBack
        case #selector(goForwardPage(_:)): return webView.canGoForward
        default: return true
        }
    }

    // MARK: NSWindowDelegate

    func windowWillClose(_ notification: Notification) {
        retryTimer?.invalidate(); retryTimer = nil
        NotificationCenter.default.removeObserver(self)
        webView.configuration.userContentController.removeScriptMessageHandler(forName: "ownwardDesktop")
        onClose?(self)
    }

    // MARK: WKScriptMessageHandler（仅同源主框架可调原生桌面更新桥接）

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == "ownwardDesktop",
              message.webView === webView, message.frameInfo.isMainFrame,
              let current = webView.url, Config.isWorkbench(current),
              !ConnectionManager.shared.needsCookieSyncForCurrentOrigin,
              let reqURL = message.frameInfo.request.url,
              Config.isWorkbench(reqURL),
              let body = message.body as? [String: Any],
              let action = body["action"] as? String else { return }
        switch action {
        case "getState":
            pushUpdaterState()
        case "checkUpdate":
            DesktopUpdater.shared.checkForUpdates(userInitiated: true, presentUI: false)
        case "downloadUpdate":
            DesktopUpdater.shared.downloadAvailableUpdate(presentUI: false, restartOnReady: false)
        case "installUpdate", "restartAndInstall":
            DesktopUpdater.shared.restartAndInstall(presentUI: false)
        case "dismissUpdate":
            DesktopUpdater.shared.dismissCurrentUpdate()
        case "setPreferences":
            DesktopUpdater.shared.setPreferences(
                autoDownload: body["autoDownload"] as? Bool,
                installOnQuit: body["installOnQuit"] as? Bool
            )
        case "openConnectionSettings":
            let mode = body["mode"] as? String
            let profileId = body["profileId"] as? String
            AppDelegate.shared.openConnectionSettings(mode: mode, profileId: profileId)
        case "switchToLocal":
            ConnectionManager.shared.chooseLocalMode()
        case "switchToProfile":
            if let profileId = body["profileId"] as? String, !profileId.isEmpty {
                ConnectionManager.shared.switchToProfile(id: profileId) { [weak self] result in
                    switch result {
                    case .success:
                        break
                    case .failure(let err):
                        self?.pushUpdaterState()
                        ConnectPanelController.shared.presentSettings(
                            initialError: err.localizedDescription,
                            editingProfileId: err.isAuthOrRateLimit ? profileId : nil
                        )
                    }
                }
            }
        case "setLocalNotifications":
            if let enabled = body["enabled"] as? Bool {
                ConnectionManager.shared.localNotificationsEnabled = enabled
                pushUpdaterState()
            }
        case "authExpired":
            ConnectionManager.shared.reportAuthFailure(statusCode: 401)
        default:
            break
        }
    }

    func syncDesktopConnectionMetadata() {
        let cm = ConnectionManager.shared
        window?.subtitle = cm.isRemote ? "远程 · \(cm.serverLabel)" : ""
        if cm.isRemote && cm.authState == .ok && !isPageReady {
            load(pendingURL ?? Config.base)
            return
        }
        guard let url = webView.url, Config.isWorkbench(url) else { return }
        let json = DesktopUpdater.shared.statePayloadJSON()
        let js = """
        (() => {
          const d = \(json);
          if (window.__ownwardDesktop) {
            window.__ownwardDesktop.mode = d.mode;
            window.__ownwardDesktop.isRemote = d.isRemote;
            window.__ownwardDesktop.serverOrigin = d.serverOrigin;
            window.__ownwardDesktop.serverLabel = d.serverLabel;
            window.__ownwardDesktop.activeProfileId = d.activeProfileId;
            window.__ownwardDesktop.canConnectRemote = d.canConnectRemote;
            window.__ownwardDesktop.profiles = d.profiles;
            window.__ownwardDesktop.localNotificationsEnabled = d.localNotificationsEnabled;
          }
          window.dispatchEvent(new CustomEvent('ownward:desktop-update',{detail:d}));
        })();
        """
        webView.evaluateJavaScript(js) { _, _ in }
    }

    @objc private func pushUpdaterState() {
        guard let url = webView.url, Config.isWorkbench(url) else { return }
        let json = DesktopUpdater.shared.statePayloadJSON()
        webView.evaluateJavaScript("window.dispatchEvent(new CustomEvent('ownward:desktop-update',{detail:\(json)}));") { _, _ in }
    }

    // MARK: WKNavigationDelegate

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void) {
        if action.shouldPerformDownload { decisionHandler(.download); return }
        guard let url = action.request.url, let scheme = url.scheme?.lowercased() else { decisionHandler(.allow); return }
        if scheme == "ownward-setup" {
            decisionHandler(.cancel)
            let cmd = ((url as NSURL).resourceSpecifier ?? "").lowercased()
            if cmd == "connect" {
                AppDelegate.shared.openConnectionSettings(nil)
            } else if webView.url?.scheme == "about" {
                if ConnectionManager.shared.isRemote {
                    ConnectionManager.shared.clearAuthError()
                }
                reloadPage(nil)
            }
            return
        }
        if scheme == "about" || Config.sameOrigin(url) { decisionHandler(.allow); return }
        // blob: / data: 只给内嵌和下载用（下载在上面已经分走）：不许整页换成一段来路不明的 HTML，挂着 Ownward 的标题栏
        if scheme == "blob" || scheme == "data" { decisionHandler(action.targetFrame?.isMainFrame ?? true ? .cancel : .allow); return }
        // 别的地方（GitHub、飞书、邮件链接、mailto:）：主框架里点出去的交给默认浏览器 / 对应的 app；页面里嵌的子框架照常加载
        if action.targetFrame?.isMainFrame ?? true {
            NSWorkspace.shared.open(url)
            decisionHandler(.cancel)
        } else {
            decisionHandler(.allow)
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse, decisionHandler: @escaping @MainActor (WKNavigationResponsePolicy) -> Void) {
        if response.isForMainFrame,
           ConnectionManager.shared.isRemote,
           let http = response.response as? HTTPURLResponse,
           let url = http.url,
           Config.sameOrigin(url),
           http.statusCode == 401 || http.statusCode == 429 {
            decisionHandler(.cancel)
            stopRetry()
            ConnectionManager.shared.reportAuthFailure(statusCode: http.statusCode)
            let title = http.statusCode == 429 ? "远程主机已限流保护" : "需要重新验证远程令牌"
            let detail = http.statusCode == 429
                ? "验证失败次数过多，主机已暂停该设备请求（约 10 分钟），请稍后再试。"
                : "远程主机的访问令牌已失效或已更换，请重新输入访问令牌。"
            showOffline(title, detail: detail, retry: false, connectAction: true)
            return
        }
        decisionHandler(response.canShowMIMEType ? .allow : .download)
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) { download.delegate = self }
    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) { download.delegate = self }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard let url = webView.url, Config.sameOrigin(url) else { return }
        if DesktopSetup.isLocal && DesktopSetup.shared.holdsWorkbench {
            isPageReady = false
            startRetry()
            setupProgress()
            return
        }
        isPageReady = true
        stopRetry()
        DesktopSetup.shared.connected()
        pushUpdaterState()
        onFirstLoad?(self)
        onFirstLoad = nil
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { handleLoadError(error) }
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { handleLoadError(error) }

    /// daemon 没在跑（还没起来 / 正在 promote 重启 / 远端主机不可达）：画一页说明，按模式决定是否引导本机安装或探测重连
    private func handleLoadError(_ error: Error) {
        let e = error as NSError
        if e.domain == NSURLErrorDomain && e.code == NSURLErrorCancelled { return }
        if e.domain == "WebKitErrorDomain" && e.code == 102 { return }   // 帧加载被打断（转成下载等），不是连不上
        if e.domain == NSURLErrorDomain && e.code == NSURLErrorAppTransportSecurityRequiresSecureConnection {
            stopRetry()
            let err = ConnectionError.atsRequiresHTTPS(isTailscaleCGNAT: ConnectionLogic.isTailscaleCGNATIPv4(Config.base.host ?? ""))
            showOffline("需要 HTTPS 连接", detail: err.localizedDescription, retry: false, connectAction: true)
            return
        }
        let unreachable = e.domain == NSURLErrorDomain && [NSURLErrorCannotConnectToHost, NSURLErrorNetworkConnectionLost, NSURLErrorTimedOut, NSURLErrorCannotFindHost, NSURLErrorNotConnectedToInternet].contains(e.code)
        if unreachable && DesktopSetup.isLocal {
            startRetry()
            DesktopSetup.shared.start()
            setupProgress()
            return
        }
        if ConnectionManager.shared.isRemote {
            let label = ConnectionManager.shared.serverLabel
            showOffline(
                unreachable ? "无法连接远程主机 \(label)" : "远程页面加载失败：\(e.localizedDescription)",
                detail: "\(Config.base.absoluteString) · 正在等待网络恢复",
                retry: true,
                connectAction: true
            )
            startRetry()
            return
        }
        showOffline(
            unreachable ? "Ownward 没在运行，或正在重启" : "页面没载进来：\(e.localizedDescription)",
            detail: Config.base.absoluteString,
            connectAction: ConnectionManager.shared.canConnectRemote
        )
        startRetry()
    }

    @objc private func handleNetworkRecovered() {
        guard ConnectionManager.shared.isRemote else { return }
        guard case .ok = ConnectionManager.shared.authState else { return }
        if retryTimer != nil || !isPageReady {
            probe()
        }
    }

    @objc private func handleAuthStateChanged() {
        guard ConnectionManager.shared.isRemote else { return }
        switch ConnectionManager.shared.authState {
        case .ok:
            break
        case .expired(let msg):
            stopRetry()
            showOffline("需要重新验证远程令牌", detail: msg, retry: false, connectAction: true)
        case .rateLimited(let msg):
            stopRetry()
            showOffline("远程主机已限流保护", detail: msg, retry: false, connectAction: true)
        }
    }

    @objc private func setupProgress() {
        guard retryTimer != nil && DesktopSetup.isLocal else { return }
        let title = ConnectionManager.shared.hasLocalInstallation ? "正在启动本机 Ownward" : "正在初始化 Ownward"
        switch DesktopSetup.shared.phase {
        case .idle: break
        case .running(let step): showOffline(title, detail: step, progress: true)
        case .finished: showOffline("服务已启动", detail: "正在连接本机工作台…", progress: true)
        case .failed(let detail): showOffline("本机服务启动失败", detail: detail, retry: true, connectAction: ConnectionManager.shared.canConnectRemote)
        }
    }

    private func showOffline(_ title: String, detail: String, progress: Bool = false, retry: Bool = false, connectAction: Bool = false) {
        isPageReady = false
        func esc(_ s: String) -> String { s.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;") }
        var actions: [String] = []
        if retry { actions.append("<a class='btn' href='ownward-setup:retry'>重试</a>") }
        if connectAction { actions.append("<a class='btn' href='ownward-setup:connect'>连接与服务器…</a>") }
        let actionHTML = actions.isEmpty ? "" : "<p class='actions'>\(actions.joined(separator: " "))</p>"
        let html = """
        <!doctype html><meta charset="utf-8"><title>Ownward</title>
        <style>
          :root { color-scheme: light dark; --bg: #f5f3ee; --fg: #1d232b; --dim: #6b7380; --bd: #d6d1c7; --btn: #ffffff; }
          @media (prefers-color-scheme: dark) { :root { --bg: #0c1118; --fg: #e6e9ee; --dim: #8a93a0; --bd: #30343a; --btn: #1a1c20; } }
          html, body { height: 100%; margin: 0; background: var(--bg); color: var(--fg); font: 14px/1.6 -apple-system, "PingFang SC", sans-serif; }
          main { height: 100%; display: grid; place-content: center; text-align: center; gap: 8px; padding: 0 28px; max-width: 460px; margin: 0 auto; }
          h1 { font-size: 17px; font-weight: 600; margin: 0; } p { margin: 0; color: var(--dim); }
          code { font: 12px ui-monospace, Menlo, monospace; }
          .actions { margin-top: 8px; display: flex; gap: 10px; justify-content: center; flex-wrap: wrap; }
          .btn { display: inline-block; padding: 5px 14px; border-radius: 7px; border: 1px solid var(--bd); background: var(--btn); color: var(--fg); text-decoration: none; font-size: 13px; }
        </style>
        <main><h1>\(esc(title))</h1><p>\(esc(detail))</p>
        \(progress ? "<p><progress aria-label='初始化进度'></progress></p>" : "")
        \(actionHTML)
        </main>
        """
        webView.loadHTMLString(html, baseURL: nil)
    }

    private func startRetry() {
        guard retryTimer == nil else { return }
        retryTimer = Timer.scheduledTimer(withTimeInterval: 2, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.probe() }
        }
    }
    private func stopRetry() { retryTimer?.invalidate(); retryTimer = nil }

    private var mayReconnect: Bool {
        if DesktopSetup.isLocal && DesktopSetup.shared.holdsWorkbench { return false }
        if ConnectionManager.shared.isRemote, case .ok = ConnectionManager.shared.authState { return retryTimer != nil || !isPageReady }
        return retryTimer != nil
    }

    private func probe() {
        guard mayReconnect else { return }
        let snap = ConnectionEndpointBox.shared.current()
        var req = URLRequest(url: snap.url("/api/state"), cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 2.0)
        req.httpMethod = "GET"
        if let tok = snap.token, !tok.isEmpty {
            req.setValue("Bearer \(tok)", forHTTPHeaderField: "Authorization")
        }
        HostRequestPolicy.api.dataTask(with: req) { [weak self] _, resp, _ in
            guard let code = (resp as? HTTPURLResponse)?.statusCode, let self else { return }
            DispatchQueue.main.async { [self] in
                MainActor.assumeIsolated {
                    guard snap == ConnectionEndpointBox.shared.current() else { return }
                    if code == 401 || code == 429 {
                        self.stopRetry()
                        ConnectionManager.shared.reportAuthFailure(statusCode: code)
                        return
                    }
                    guard code == 200, self.mayReconnect else { return }
                    self.stopRetry()
                    self.load(self.pendingURL ?? Config.base)
                }
            }
        }.resume()
    }

    // MARK: WKUIDelegate

    /// target=_blank / window.open：站内的开一个新窗口（同一份登录态），站外的交给默认浏览器
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        guard let url = action.request.url else { return nil }
        guard Config.sameOrigin(url) else { NSWorkspace.shared.open(url); return nil }
        let wc = AppDelegate.shared.openWindow(configuration: configuration, url: nil)
        wc.pendingURL = url   // WebKit 自己去载；记下来，连不上时重试回到这一页
        return wc.webView
    }

    func webViewDidClose(_ webView: WKWebView) { window?.close() }

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor ([URL]?) -> Void) {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.canChooseFiles = true
        guard let window else { completionHandler(panel.runModal() == .OK ? panel.urls : nil); return }
        panel.beginSheetModal(for: window) { r in completionHandler(r == .OK ? panel.urls : nil) }
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor () -> Void) {
        let a = NSAlert(); a.messageText = message; a.addButton(withTitle: "好")
        sheet(a) { _ in completionHandler() }
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor (Bool) -> Void) {
        let a = NSAlert(); a.messageText = message; a.addButton(withTitle: "确定"); a.addButton(withTitle: "取消")
        sheet(a) { completionHandler($0 == .alertFirstButtonReturn) }
    }

    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor (String?) -> Void) {
        let a = NSAlert(); a.messageText = prompt; a.addButton(withTitle: "确定"); a.addButton(withTitle: "取消")
        let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 280, height: 24)); field.stringValue = defaultText ?? ""
        a.accessoryView = field
        sheet(a) { completionHandler($0 == .alertFirstButtonReturn ? field.stringValue : nil) }
    }

    private func sheet(_ a: NSAlert, _ done: @escaping (NSApplication.ModalResponse) -> Void) {
        if let window { a.beginSheetModal(for: window, completionHandler: done) } else { done(a.runModal()) }
    }

    // MARK: WKDownloadDelegate（导出 JSON、存图）：落到「下载」文件夹，重名加序号，完了在访达里选中

    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String, completionHandler: @escaping @MainActor (URL?) -> Void) {
        let dir = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask).first ?? URL(fileURLWithPath: NSHomeDirectory())
        let name = suggestedFilename.isEmpty ? "download" : suggestedFilename
        let stem = (name as NSString).deletingPathExtension, ext = (name as NSString).pathExtension
        var dest = dir.appendingPathComponent(name), n = 1
        while FileManager.default.fileExists(atPath: dest.path) {
            n += 1
            dest = dir.appendingPathComponent(ext.isEmpty ? "\(stem) \(n)" : "\(stem) \(n).\(ext)")
        }
        downloads[ObjectIdentifier(download)] = dest
        completionHandler(dest)
    }

    func downloadDidFinish(_ download: WKDownload) {
        if let dest = downloads.removeValue(forKey: ObjectIdentifier(download)) { NSWorkspace.shared.activateFileViewerSelecting([dest]) }
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        downloads.removeValue(forKey: ObjectIdentifier(download))
        let a = NSAlert(); a.messageText = "下载没完成"; a.informativeText = error.localizedDescription; a.addButton(withTitle: "好")
        sheet(a) { _ in }
    }
}

// MARK: - 应用

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuItemValidation {
    static var shared: AppDelegate!
    private var windows: [BrowserWindowController] = []
    private var petManager: OwnwardPetManager?
    private var notificationManager: DesktopNotificationManager?
    private var petMenuItem: NSMenuItem?
    private var updateMenuItem: NSMenuItem?
    private var connectionMenuItem: NSMenuItem?
    private var runtimeStarted = false
    private var activeConnectionKey = ""

    private func currentConnectionKey() -> String {
        let cm = ConnectionManager.shared
        return "\(cm.mode.rawValue)|\(cm.baseURL.absoluteString)|\(cm.activeProfile?.id ?? "")"
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        _ = ConnectionManager.shared   // 尽早初始化全局端点快照（兼容 --url / 迁移旧配置）
        NSApp.mainMenu = buildMenu()
        if Snapshot.requested { Snapshot.run(self); return }
        ConnectionManager.shared.startNetworkMonitoring()
        NotificationCenter.default.addObserver(self, selector: #selector(syncUpdateMenu), name: DesktopUpdater.stateChanged, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(handleConnectionStateChanged), name: ConnectionManager.stateChanged, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(syncConnectionAccessUI), name: DesktopSetup.updated, object: nil)

        // 尽早挂上 UNUserNotificationCenterDelegate，确保冷启动或窗口全关时点击系统通知不丢 didReceive 回调
        let nm = DesktopNotificationManager()
        nm.onOpenTarget = { [weak self] target in self?.openTarget(target) }
        nm.onAuthorizationChanged = { [weak self] granted in self?.petManager?.setNativeNotifyReady(granted) }
        notificationManager = nm
        nm.start()

        startWorkbenchRuntime()
    }

    private func startWorkbenchRuntime() {
        guard !runtimeStarted else { return }
        runtimeStarted = true
        activeConnectionKey = currentConnectionKey()

        openMainWindow()
        let pm = OwnwardPetManager()
        pm.onOpenRoute = { [weak self] path in self?.openRoute(path) }
        pm.onFeedData = { [weak self] data in self?.notificationManager?.handleFeedEvent(data) }
        pm.onEnabledChanged = { [weak self] on in self?.petMenuItem?.state = on ? .on : .off }
        pm.onCheckUpdate = { [weak self] in self?.handleMenuUpdateAction() }
        pm.onOpenConnectionSettings = { [weak self] in self?.openConnectionSettings(nil) }
        pm.start()
        petManager = pm
        notificationManager?.refreshAuthorization()
        notificationManager?.flushPendingTargetIfAny()
        petMenuItem?.state = pm.isPetEnabled ? .on : .off
        syncUpdateMenu()
        syncConnectionAccessUI()
        DesktopUpdater.shared.startBackgroundMonitoring()
        NSApp.activate()
    }

    @objc func openConnectionSettings(_ sender: Any?) {
        openConnectionSettings(mode: nil, profileId: nil)
    }

    func openConnectionSettings(mode: String?, profileId: String?) {
        guard ConnectionManager.shared.canConnectRemote else { return }
        if mode == "add" {
            ConnectPanelController.shared.presentSettings(openAddForm: true)
        } else if mode == "edit", let profileId, !profileId.isEmpty {
            ConnectPanelController.shared.presentSettings(editingProfileId: profileId)
        } else {
            ConnectPanelController.shared.presentSettings()
        }
    }

    @objc private func syncConnectionAccessUI() {
        connectionMenuItem?.isEnabled = ConnectionManager.shared.canConnectRemote
        petManager?.refreshConnectionMenu()
        ConnectPanelController.shared.refreshLocalInstallGate()
    }

    func validateMenuItem(_ menuItem: NSMenuItem) -> Bool {
        if menuItem.action == #selector(openConnectionSettings(_:)) {
            return ConnectionManager.shared.canConnectRemote
        }
        if menuItem.action == #selector(checkForUpdates(_:)) {
            switch DesktopUpdater.shared.phase {
            case .checking, .installing: return false
            default: return true
            }
        }
        return true
    }

    @objc private func handleConnectionStateChanged() {
        notificationManager?.syncEffectiveAuthorization()
        guard runtimeStarted else { return }
        let nextKey = currentConnectionKey()
        if nextKey != activeConnectionKey {
            activeConnectionKey = nextKey
            notificationManager?.resetForConnectionChange()
            let previousFrame = windows.first?.window?.frame
            let oldWindows = windows
            windows.removeAll()
            for wc in oldWindows {
                wc.onClose = nil
                wc.close()
            }
            let fresh = openMainWindow()
            if let previousFrame {
                fresh.window?.setFrame(previousFrame, display: true)
            }
            petManager?.reconnectForConnectionChange()
            ConnectPanelController.shared.refreshFromManager()
        } else {
            // 仅通知开关 / 备注改名 / 非活跃设备增删改等轻量配置变更，原地同步窗口与前端状态
            for wc in windows {
                wc.syncDesktopConnectionMetadata()
            }
            petManager?.refreshConnectionMenu()
            ConnectPanelController.shared.refreshFromManager()
            NotificationCenter.default.post(name: DesktopUpdater.stateChanged, object: DesktopUpdater.shared)
        }
    }

    func applicationDidBecomeActive(_ notification: Notification) {
        notificationManager?.refreshAuthorization()
    }

    func applicationWillTerminate(_ notification: Notification) {
        DesktopUpdater.shared.installOnQuitIfReady()
        petManager?.stop()
    }

    /// 支持 ownward:// 深链落地到主窗口（统一走 NotificationRouteResolver，覆盖 item / decision / assistant / room / today / 各 tab）
    func application(_ application: NSApplication, open urls: [URL]) {
        guard let u = urls.first else { return }
        if let route = NotificationRouteResolver.routeFromAppLink(u) {
            openRoute(route)
        }
    }

    func openTarget(_ target: NotificationNavigationTarget) {
        switch target {
        case .route(let path):
            openRoute(path)
        case .external(let url):
            NSWorkspace.shared.open(url)
        }
    }

    /// 站内跳转落地：覆盖应用在前台、后台、隐藏、最小化或所有窗口已关闭需重建的场景，拉起窗口并精准切到具体会话/事卡
    func openRoute(_ path: String) {
        NSApp.unhide(nil)
        if let wc = windows.first {
            if wc.window?.isMiniaturized == true {
                wc.window?.deminiaturize(nil)
            }
            wc.showWindow(nil)
            wc.window?.makeKeyAndOrderFront(nil)
            wc.route(path)
        } else {
            let wc = openWindow(configuration: Web.configuration(logger: nil), url: Config.url(path), autosave: true)
            wc.window?.makeKeyAndOrderFront(nil)
        }
        NSRunningApplication.current.activate(options: [.activateAllWindows])
        NSApp.activate()
    }

    @objc func toggleAchaiPet(_ sender: Any?) {
        petManager?.togglePetEnabled()
    }

    /// 关掉最后一个窗口不退出（和「信息」「备忘录」一样）；点 Dock 图标再开回来
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { Snapshot.requested }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if !flag { if let w = windows.first { w.showWindow(nil) } else { openMainWindow() } }
        return true
    }

    @discardableResult
    func openMainWindow() -> BrowserWindowController {
        let wc = openWindow(configuration: Web.configuration(logger: nil), url: Config.base, autosave: windows.isEmpty)
        return wc
    }

    @discardableResult
    func openWindow(configuration: WKWebViewConfiguration, url: URL?, size: NSSize? = nil, autosave: Bool = false) -> BrowserWindowController {
        let wc = BrowserWindowController(configuration: configuration, size: size, autosave: autosave)
        wc.onClose = { [weak self] c in self?.windows.removeAll { $0 === c } }
        windows.append(wc)
        if let url { wc.load(url) }
        if !Snapshot.requested { wc.showWindow(nil) }
        return wc
    }

    @objc func newWindow(_ sender: Any?) { openMainWindow() }

    @objc func checkForUpdates(_ sender: Any?) {
        handleMenuUpdateAction(forceCheckIfIdle: true)
    }

    private func handleMenuUpdateAction(forceCheckIfIdle: Bool = false) {
        switch DesktopUpdater.shared.phase {
        case .ready, .available:
            if let wc = windows.first, let url = wc.webView.url, Config.isWorkbench(url) {
                wc.showWindow(nil)
                wc.window?.deminiaturize(nil)
                NSApp.activate()
                wc.webView.evaluateJavaScript("window.dispatchEvent(new CustomEvent('ownward:open-update-popover'));") { _, _ in }
            } else {
                DesktopUpdater.shared.presentAvailableOrCheck()
            }
        case .downloading:
            if let wc = windows.first {
                wc.showWindow(nil)
                wc.route("/?tab=settings&item=general")
                NSApp.activate()
            }
        default:
            if forceCheckIfIdle {
                DesktopUpdater.shared.checkForUpdates(userInitiated: true, presentUI: true)
            } else {
                DesktopUpdater.shared.presentAvailableOrCheck()
            }
        }
    }

    @objc private func syncUpdateMenu() {
        switch DesktopUpdater.shared.phase {
        case .checking:
            updateMenuItem?.title = "正在检查更新…"
            updateMenuItem?.isEnabled = false
            petManager?.setAvailableUpdateLabel(nil)
        case .downloading(let rel, let progress):
            let pct = progress.map { " (\((Int(($0 * 100).rounded())))%)" } ?? ""
            updateMenuItem?.title = "正在后台下载 v\(rel.versionName)\(pct)…"
            updateMenuItem?.isEnabled = true
            petManager?.setAvailableUpdateLabel("正在下载 v\(rel.versionName)\(pct)")
        case .ready(let rel, _, let autoSwap):
            let title = autoSwap ? "重启并更新至 v\(rel.versionName)…" : "安装更新（v\(rel.versionName)）…"
            updateMenuItem?.title = title
            updateMenuItem?.isEnabled = true
            petManager?.setAvailableUpdateLabel(autoSwap ? "重启更新 v\(rel.versionName)" : "安装 v\(rel.versionName)")
        case .installing(let rel):
            updateMenuItem?.title = "正在安装 v\(rel.versionName)…"
            updateMenuItem?.isEnabled = false
            petManager?.setAvailableUpdateLabel(nil)
        case .available(let rel):
            updateMenuItem?.title = "有新版本可更新（v\(rel.versionName)）…"
            updateMenuItem?.isEnabled = true
            petManager?.setAvailableUpdateLabel("有新版本 v\(rel.versionName)")
        default:
            updateMenuItem?.title = "检查更新…"
            updateMenuItem?.isEnabled = true
            petManager?.setAvailableUpdateLabel(nil)
        }
    }

    @objc func showAbout(_ sender: Any?) {
        let cm = ConnectionManager.shared
        let connLine = cm.isRemote
            ? "模式：远程客户端（\(cm.serverLabel)）\n连接 \(Config.base.absoluteString)"
            : "模式：本机模式\n连接 \(Config.base.absoluteString)"
        NSApp.orderFrontStandardAboutPanel(options: [
            .applicationName: "Ownward",
            .applicationVersion: Config.version,
            .version: Config.build,
            .credits: NSAttributedString(string: "\(connLine)\n© \(Calendar.current.component(.year, from: Date())) Tis Wu. All rights reserved.",
                                         attributes: [.font: NSFont.systemFont(ofSize: 11), .foregroundColor: NSColor.secondaryLabelColor]),
        ])
    }

    // 快捷键避开 web 自己绑的 ⌘K / ⌘G / ⌘1 / ⌘J（web/src/shortcuts.ts），它们照常落到页面里
    private func buildMenu() -> NSMenu {
        let main = NSMenu()
        func sub(_ title: String, _ items: [NSMenuItem]) -> NSMenuItem {
            let m = NSMenu(title: title); items.forEach(m.addItem)
            let top = NSMenuItem(title: title, action: nil, keyEquivalent: ""); top.submenu = m
            return top
        }
        func item(_ title: String, _ action: Selector?, _ key: String = "", _ mods: NSEvent.ModifierFlags = .command, target: AnyObject? = nil) -> NSMenuItem {
            let i = NSMenuItem(title: title, action: action, keyEquivalent: key); i.keyEquivalentModifierMask = mods; i.target = target
            return i
        }
        let updateItem = item("检查更新…", #selector(checkForUpdates(_:)), target: self)
        updateMenuItem = updateItem
        let connItem = item("连接与服务器…", #selector(openConnectionSettings(_:)), ",", [.command, .shift], target: self)
        connItem.isEnabled = ConnectionManager.shared.canConnectRemote
        connectionMenuItem = connItem
        let app = sub("Ownward", [
            item("关于 Ownward", #selector(showAbout(_:)), target: self),
            updateItem,
            .separator(),
            connItem,
            item("设置…", #selector(BrowserWindowController.openSettings(_:)), ","),
            .separator(),
            item("隐藏 Ownward", #selector(NSApplication.hide(_:)), "h"),
            item("隐藏其他", #selector(NSApplication.hideOtherApplications(_:)), "h", [.command, .option]),
            item("全部显示", #selector(NSApplication.unhideAllApplications(_:))),
            .separator(),
            item("退出 Ownward", #selector(NSApplication.terminate(_:)), "q"),
        ])
        let file = sub("文件", [
            item("新建窗口", #selector(newWindow(_:)), "n", target: self),
            item("关闭窗口", #selector(NSWindow.performClose(_:)), "w"),
            .separator(),
            item("在浏览器中打开", #selector(BrowserWindowController.openInBrowser(_:)), "o", [.command, .option]),
            item("拷贝当前页地址", #selector(BrowserWindowController.copyPageURL(_:)), "c", [.command, .option]),
        ])
        let edit = sub("编辑", [
            item("撤销", Selector(("undo:")), "z"),
            item("重做", Selector(("redo:")), "z", [.command, .shift]),
            .separator(),
            item("剪切", #selector(NSText.cut(_:)), "x"),
            item("拷贝", #selector(NSText.copy(_:)), "c"),
            item("粘贴", #selector(NSText.paste(_:)), "v"),
            item("粘贴并匹配样式", #selector(NSTextView.pasteAsPlainText(_:)), "v", [.command, .option, .shift]),
            item("全选", #selector(NSText.selectAll(_:)), "a"),
        ])
        let petToggle = item("阿柴桌宠", #selector(toggleAchaiPet(_:)), "p", [.command, .option], target: self)
        petToggle.state = (petManager?.isPetEnabled ?? true) ? .on : .off
        petMenuItem = petToggle
        let view = sub("显示", [
            item("重新载入", #selector(BrowserWindowController.reloadPage(_:)), "r"),
            .separator(),
            petToggle,
            .separator(),
            item("实际大小", #selector(BrowserWindowController.zoomReset(_:)), "0"),
            item("放大", #selector(BrowserWindowController.zoomIn(_:)), "="),
            item("缩小", #selector(BrowserWindowController.zoomOut(_:)), "-"),
            .separator(),
            item("进入全屏幕", #selector(NSWindow.toggleFullScreen(_:)), "f", [.command, .control]),
        ])
        let go = sub("前往", [
            item("后退", #selector(BrowserWindowController.goBackPage(_:)), "["),
            item("前进", #selector(BrowserWindowController.goForwardPage(_:)), "]"),
        ])
        let window = sub("窗口", [
            item("最小化", #selector(NSWindow.performMiniaturize(_:)), "m"),
            item("缩放", #selector(NSWindow.performZoom(_:))),
            .separator(),
            item("前置全部窗口", #selector(NSApplication.arrangeInFront(_:))),
        ])
        [app, file, edit, view, go, window].forEach(main.addItem)
        NSApp.windowsMenu = window.submenu
        return main
    }
}

// MARK: - 截图模式（验证用：不进 Dock、不抢焦点，载完截一张 PNG、打印页面报错后退出）

@MainActor
final class Snapshot: NSObject, WKScriptMessageHandler {
    static let requested = Config.arg("--snapshot") != nil
    static var keep: Snapshot?
    var errors: [String] = []

    func userContentController(_ c: WKUserContentController, didReceive message: WKScriptMessage) { errors.append("\(message.body)") }

    static func run(_ app: AppDelegate) {
        let s = Snapshot(); keep = s
        let out = URL(fileURLWithPath: Config.arg("--snapshot")!)
        let dims = (Config.arg("--size") ?? "1440x900").split(separator: "x").compactMap { Double($0) }
        let size = NSSize(width: dims.first ?? 1440, height: dims.count > 1 ? dims[1] : 900)
        let wait = Double(Config.arg("--wait") ?? "4") ?? 4
        let wc = app.openWindow(configuration: Web.configuration(logger: s), url: Config.url(Config.arg("--path") ?? "/"), size: size)
        // 窗口要真的在屏幕上 WebKit 才会画；透明 + 不接鼠标，放到最底层，不打扰人
        wc.window?.alphaValue = 0.01
        wc.window?.ignoresMouseEvents = true
        wc.window?.level = .init(rawValue: Int(CGWindowLevelForKey(.desktopWindow)))
        wc.window?.orderBack(nil)
        Timer.scheduledTimer(withTimeInterval: 30, repeats: false) { _ in print("timeout"); exit(2) }
        wc.onFirstLoad = { c in
            Timer.scheduledTimer(withTimeInterval: wait, repeats: false) { _ in
                MainActor.assumeIsolated { s.finish(c, out) }
            }
        }
    }

    func finish(_ c: BrowserWindowController, _ out: URL) {
        let shoot = {
            c.webView.takeSnapshot(with: nil) { image, err in
                MainActor.assumeIsolated {
                    guard let image, let tiff = image.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff), let png = rep.representation(using: .png, properties: [:]) else {
                        print("snapshot failed: \(err?.localizedDescription ?? "?")"); exit(3)
                    }
                    try? png.write(to: out)
                    print("url: \(c.webView.url?.absoluteString ?? "-")")
                    print("errors: \(self.errors.isEmpty ? "none" : self.errors.joined(separator: " | "))")
                    print("wrote \(out.path)")
                    exit(0)
                }
            }
        }
        guard let js = Config.arg("--eval") else { shoot(); return }
        c.webView.evaluateJavaScript(js) { r, e in
            MainActor.assumeIsolated {
                print("eval: \(e.map { "error \($0.localizedDescription)" } ?? String(describing: r ?? "nil"))")
                shoot()
            }
        }
    }
}
