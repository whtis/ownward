// 仅在测试进程内向自己的窗口派发鼠标事件。无需辅助功能权限，不移动系统指针。
import Cocoa

@main
enum DraftModelPick {
    @MainActor static func main() {
        let app = NSApplication.shared
        let previousApp = NSWorkspace.shared.frontmostApplication
        let restoreAndExit: (Int32) -> Never = { code in
            if let previousApp, previousApp.processIdentifier != ProcessInfo.processInfo.processIdentifier {
                previousApp.activate()
            }
            exit(code)
        }
        app.setActivationPolicy(.regular)
        let delegate = AppDelegate()
        AppDelegate.shared = delegate
        let controller = delegate.openWindow(configuration: Web.configuration(logger: nil),
                                             url: Config.url("/?tab=work&item=assistant"))
        guard let window = controller.window else { restoreAndExit(1) }
        Task { @MainActor in
            app.activate(ignoringOtherApps: true)
            window.makeKeyAndOrderFront(nil)
            let web = controller.webView
            let find = #"""
              (() => {
                const frame = document.querySelector('iframe[srcdoc]');
                const item = frame?.contentDocument?.querySelector('[data-pick=gpt-mini]');
                if (!item) return null;
                item.scrollIntoView({block: 'center'});
                const f = frame.getBoundingClientRect(), a = item.getBoundingClientRect();
                return [f.left + a.left + 20, f.top + a.top + 20];
              })()
              """#
            let selected = #"""
              (() => {
                const label = document.querySelector('.nx-composer-models .nx-etp-trigger')?.innerText;
                return !!label && label.includes('GPT Mini') && label.includes('low')
                  && !document.querySelector('.nx-etp-pop');
              })()
              """#
            var clicked = false
            for _ in 0..<90 {
                try? await Task.sleep(for: .milliseconds(100))
                if clicked {
                    if (try? await web.evaluateJavaScript(selected)) as? Bool == true {
                        print("PASS WKWebView: GPT Mini / low")
                        restoreAndExit(0)
                    }
                } else if let xy = (try? await web.evaluateJavaScript(find)) as? [NSNumber], xy.count == 2 {
                    // 等待 WebKit 提交滚动与布局后再激活测试窗口并点按。
                    if !app.isActive || !window.isKeyWindow {
                        app.activate(ignoringOtherApps: true)
                        window.orderFrontRegardless()
                        window.makeKeyAndOrderFront(nil)
                    }
                    try? await Task.sleep(for: .milliseconds(250))
                    guard let current = (try? await web.evaluateJavaScript(find)) as? [NSNumber],
                          current == xy else { continue }
                    let y = xy[1].doubleValue
                    let point = NSPoint(x: xy[0].doubleValue, y: web.isFlipped ? y : web.bounds.height - y)
                    guard web.bounds.contains(point) else { restoreAndExit(1) }
                    let visible = try? await web.evaluateJavaScript("document.visibilityState === 'visible'")
                    guard visible as? Bool == true, window.isKeyWindow, app.isActive else {
                        print("UNTESTED: WKWebView is hidden or the test window cannot receive input (visible=\(String(describing: visible)) key=\(window.isKeyWindow) active=\(app.isActive))")
                        restoreAndExit(77)
                    }
                    window.makeFirstResponder(web)
                    for kind in [NSEvent.EventType.mouseMoved, .leftMouseDown, .leftMouseUp] {
                        guard let event = NSEvent.mouseEvent(with: kind, location: web.convert(point, to: nil),
                            modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                            windowNumber: window.windowNumber, context: nil, eventNumber: 1,
                            clickCount: 1, pressure: kind == .leftMouseDown ? 1 : 0) else { restoreAndExit(1) }
                        window.sendEvent(event)
                        try? await Task.sleep(for: .milliseconds(100))
                    }
                    clicked = true
                }
            }
            print(clicked ? "Failed to apply selected model" : "Missing model link")
            restoreAndExit(1)
        }
        app.run()
    }
}
