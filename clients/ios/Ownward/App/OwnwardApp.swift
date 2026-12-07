// Ownward iPhone 端：手机场景只做「人不在电脑前」的几件事——今日待办 / 审批回答、agent 会话续聊、AI 对话、看来源。
// 与 android/ 同一套 daemon API、同一套色板与交互语法；iOS 26 起步（Liquid Glass、tab 栏下滑收起）。
// ownward:// 深链（飞书卡片「在 App 打开」）：onOpenURL → parseAppLink → LinkInbox；没配服务器先进 Setup，配完 MainShell 再跳。
import SwiftUI

@main
struct OwnwardApp: App {
    @State private var settings = AppSettings()
    @State private var links = LinkInbox()
    @State private var updater = UpdateManager()

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(settings)
                .environment(links)
                .environment(updater)
                .tint(OW.accent)
                .onOpenURL { url in
                    if let route = parseAppLink(url) { links.pending = route }
                }
        }
    }
}
