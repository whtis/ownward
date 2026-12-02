// Drives the actual window while the rollback daemon stays healthy throughout.
import Cocoa

@main
enum UpgradeRetry {
    @MainActor static func main() {
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        let delegate = AppDelegate()
        AppDelegate.shared = delegate
        let window = delegate.openWindow(configuration: Web.configuration(logger: nil), url: Config.base)
        window.window?.orderBack(nil)
        Task { @MainActor in
            do {
                for _ in 0..<100 {
                    if case .failed = DesktopSetup.shared.phase { break }
                    try await Task.sleep(for: .milliseconds(100))
                }
                // Stay failed across two 2-second health polls to the old daemon.
                try await Task.sleep(for: .seconds(5))
                guard case .failed = DesktopSetup.shared.phase else { throw Failure.dismissed }
                let selector = #"document.querySelector('a[href="ownward-setup:retry"]')"#
                let clicked = try await window.webView.evaluateJavaScript("(()=>{const a=\(selector); if(!a) return false; a.click(); return true})()")
                guard clicked as? Bool == true else { throw Failure.noRetry }
                for _ in 0..<100 {
                    let body = try? await window.webView.evaluateJavaScript("document.body.innerText")
                    if (body as? String)?.contains("fixture-workbench") == true {
                        print("Upgrade failure persisted across probes; clicking Retry restored the workbench.")
                        exit(0)
                    }
                    try await Task.sleep(for: .milliseconds(100))
                }
                throw Failure.noWorkbench
            } catch {
                print("Desktop retry regression: \(error)")
                exit(1)
            }
        }
        app.run()
    }
    enum Failure: Error { case dismissed, noRetry, noWorkbench }
}
