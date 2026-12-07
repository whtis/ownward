import Foundation
import Testing
@testable import Ownward

struct UpdateManagerTests {
    private let sample = AppRelease(
        ok: true,
        versionName: "4.8.0",
        versionCode: 202612081,
        notes: "Silent auto-update",
        url: "https://testflight.apple.com/join/example",
        forceUpdate: false,
        force_update: false,
        minRequiredBuild: 0
    )

    @Test func 静默检查12小时节流() {
        let t0 = Date(timeIntervalSince1970: 1_700_000_000)
        #expect(IOSUpdatePolicy.shouldAutoCheck(lastCheckAt: nil, now: t0))
        #expect(!IOSUpdatePolicy.shouldAutoCheck(lastCheckAt: t0, now: t0.addingTimeInterval(11 * 3600)))
        #expect(IOSUpdatePolicy.shouldAutoCheck(lastCheckAt: t0, now: t0.addingTimeInterval(12 * 3600)))
    }

    @Test func 底部轻胶囊每构建号最多展示一次且让位给审批条() {
        let local = 202612061
        #expect(IOSUpdatePolicy.shouldShowBottomPill(
            release: sample, localBuild: local, dismissedCode: 0, promptedCode: 0,
            isTopLevel: true, hasVisibleApprovals: false, hasOpenModal: false
        ))
        #expect(!IOSUpdatePolicy.shouldShowBottomPill(
            release: sample, localBuild: local, dismissedCode: 0, promptedCode: 0,
            isTopLevel: true, hasVisibleApprovals: true, hasOpenModal: false
        ))
        #expect(!IOSUpdatePolicy.shouldShowBottomPill(
            release: sample, localBuild: local, dismissedCode: 0, promptedCode: sample.versionCode,
            isTopLevel: true, hasVisibleApprovals: false, hasOpenModal: false
        ))
        #expect(!IOSUpdatePolicy.shouldShowMoreBadge(sample, localBuild: local, dismissedCode: sample.versionCode))
    }

    @Test func 强制更新不隐藏角标() {
        let mandatory = AppRelease(
            ok: true, versionName: "4.8.0", versionCode: 202612081,
            notes: "Required", url: nil, forceUpdate: false, force_update: false, minRequiredBuild: 202612070
        )
        #expect(mandatory.isMandatory(localBuild: 202612061))
        #expect(!mandatory.isMandatory(localBuild: 202612070))
        #expect(IOSUpdatePolicy.shouldShowMoreBadge(mandatory, localBuild: 202612061, dismissedCode: mandatory.versionCode))
    }
}
