// 单测钉界面语言：`@Suite(.lang(.zh))`。共享预期表（web / android / ios 一张表）写的是中文，
// 而模拟器 / CI 机器的系统语言多半是英文——不钉的话 tr() 走英文，整片红。
// （闭包参数显式 @concurrent：工程开了 NonisolatedNonsendingByDefault，不写就和 Testing 的协议签名对不上。）
// 用 TaskLocal（UILang.forced）而不是改全局偏好：只影响这个测试的 Task 树，并行跑的测试互不串。
import Testing
@testable import Ownward

struct LangTrait: SuiteTrait, TestTrait, TestScoping {
    let lang: UILang
    var isRecursive: Bool { true }

    func provideScope(for test: Test, testCase: Test.Case?, performing function: @concurrent @Sendable () async throws -> Void) async throws {
        try await UILang.$forced.withValue(lang) { try await function() }
    }
}

extension Trait where Self == LangTrait {
    static func lang(_ lang: UILang) -> Self { LangTrait(lang: lang) }
}
