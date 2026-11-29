// 界面语言。文案一律就地写 tr(中文, English) 两套（没有单独的 .strings 表：一句话两种说法挨在一起，改一处不会忘另一处）。
// 选哪套：设置页「语言」选了中文 / English 就用它；选「跟随系统」（默认）时口径对齐 web/i18n.js 的 auto——
// 首选语言里有任一中文就用中文，否则英文（android ui/Lang.kt 同口径）。
// 覆盖面由 OwnwardTests/LangCoverageTests.swift 盯着：Ownward/ 下不在 tr( 里的中文字面量，除了白名单
// （OwnwardTests/LangAllowlist.txt：V3 之前的旧页文案 + 协议串，只许减不许加）一律红。
import Foundation
import Synchronization

enum UILang: String, Sendable, Equatable, CaseIterable {
    case zh, en

    static func resolve(_ preferred: [String]) -> UILang {
        preferred.contains { $0.lowercased().hasPrefix("zh") } ? .zh : .en
    }

    /// 设置页的选择：zh / en 照办；auto、空、认不出的值都按系统首选语言
    static func resolve(choice: String?, preferred: [String]) -> UILang {
        if let choice, let lang = UILang(rawValue: choice) { return lang }
        return resolve(preferred)
    }

    static let choiceKey = "ownward.lang"
    /// 设置页三个选项的存值（auto = 跟随系统）
    static let choices = ["auto", "zh", "en"]

    /// 单测钉语言用（`@Suite(.lang(.zh))`）：只影响当前 Task 树，不碰真偏好，测试之间互不串
    @TaskLocal static var forced: UILang?

    private static let stored = Mutex(resolve(choice: UserDefaults.standard.string(forKey: choiceKey),
                                              preferred: Locale.preferredLanguages))

    static var current: UILang { forced ?? stored.withLock { $0 } }

    static func choice(_ defaults: UserDefaults = .standard) -> String {
        defaults.string(forKey: choiceKey).flatMap { choices.contains($0) ? $0 : nil } ?? "auto"
    }

    /// 设置页改语言：写偏好、立即换当前语言（调用方负责重建视图树，已经画出来的字不会自己变）
    static func setChoice(_ choice: String, defaults: UserDefaults = .standard, preferred: [String] = Locale.preferredLanguages) {
        let c = choices.contains(choice) ? choice : "auto"
        if c == "auto" { defaults.removeObject(forKey: choiceKey) } else { defaults.set(c, forKey: choiceKey) }
        let lang = resolve(choice: c, preferred: preferred)
        stored.withLock { $0 = lang }
    }

    /// 选项在设置页上怎么写：语言名用它自己的文字（English 永远写 English），「跟随系统」随当前语言
    static func choiceLabel(_ choice: String) -> String {
        switch choice {
        case "zh": "中文"
        case "en": "English"
        default: tr("跟随系统", "System")
        }
    }
}

func tr(_ zh: String, _ en: String) -> String { UILang.current == .zh ? zh : en }
