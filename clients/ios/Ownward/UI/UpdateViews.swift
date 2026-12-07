// iOS 非打扰三层更新组件：底部单次轻胶囊 / 「更多」页内联卡 / 轻量 Bottom Sheet。
// 遵循 Ownward 色板与无障碍约束：全部文案走 tr()、全部动画走 Motion.swift、Int 经 String() 包裹。
import SwiftUI

/// 挂载在 MainShell 外层的更新静默检查、底部单次轻胶囊与更新 Sheet 修饰器（拆出以保持 SwiftUI 类型检查轻快）。
struct UpdateShellOverlay: ViewModifier {
    let client: OwnwardClient
    let isAtTopLevel: Bool
    let hasVisibleApprovals: Bool
    let hasOpenModal: Bool
    @State private var showUpdatePill = false
    @Environment(AppSettings.self) private var settings
    @Environment(UpdateManager.self) private var updater
    @Environment(\.scenePhase) private var scenePhase

    private var canShowUpdatePill: Bool {
        IOSUpdatePolicy.shouldShowBottomPill(
            release: updater.release,
            localBuild: updater.localBuild,
            dismissedCode: updater.dismissedCode,
            promptedCode: updater.promptedCode,
            isTopLevel: isAtTopLevel,
            hasVisibleApprovals: hasVisibleApprovals,
            hasOpenModal: hasOpenModal || updater.sheetOpen
        )
    }

    private var pillTriggerKey: String {
        "\(canShowUpdatePill):\(updater.release?.versionCode ?? 0)"
    }

    func body(content: Content) -> some View {
        content
            .safeAreaInset(edge: .bottom, spacing: 0) {
                if showUpdatePill, isAtTopLevel, let rel = updater.release {
                    UpdateBottomPill(
                        release: rel,
                        onOpen: {
                            withOWAnimation(.snappy) { showUpdatePill = false }
                            updater.openSheet()
                        },
                        onDismiss: {
                            withOWAnimation(.snappy) { showUpdatePill = false }
                        }
                    )
                    .padding(.bottom, 8)
                    .transition(.move(edge: .bottom).combined(with: .opacity))
                }
            }
            .owAnimation(.snappy, value: showUpdatePill)
            .sheet(isPresented: Bindable(updater).sheetOpen) {
                UpdateSheet()
                    .environment(updater)
            }
            .task {
                try? await Task.sleep(for: .seconds(3))
                await updater.checkSilentlyIfDue(client: client)
                settings.updateAvailable = updater.showMoreBadge
            }
            .onChange(of: scenePhase) { _, phase in
                guard phase == .active else { return }
                Task {
                    await updater.checkSilentlyIfDue(client: client)
                    settings.updateAvailable = updater.showMoreBadge
                }
            }
            .onChange(of: updater.showMoreBadge, initial: true) { _, badge in
                settings.updateAvailable = badge
            }
            .task(id: pillTriggerKey) {
                guard canShowUpdatePill, let code = updater.release?.versionCode else { return }
                withOWAnimation(.snappy) { showUpdatePill = true }
                updater.markPrompted(code)
                try? await Task.sleep(for: .seconds(5))
                withOWAnimation(.snappy) { showUpdatePill = false }
            }
    }
}

/// 第 1 层：顶层空闲且无审批条时，每构建号最多展示一次的 5 秒底部轻胶囊。
struct UpdateBottomPill: View {
    let release: AppRelease
    let onOpen: () -> Void
    let onDismiss: () -> Void

    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: "arrow.up.circle")
                .font(.system(size: 17, weight: .medium))
                .foregroundStyle(OW.accent)
            Text(tr("发现新版本 v\(release.versionName)", "Update available: v\(release.versionName)"))
                .font(.owBodyS.weight(.medium))
                .foregroundStyle(OW.text)
                .lineLimit(1)
            Spacer(minLength: 4)
            Button(tr("查看", "View")) {
                Haptics.tap()
                onOpen()
            }
            .font(.owBodyS.weight(.semibold))
            .foregroundStyle(OW.accent)
            Button {
                Haptics.tap()
                onDismiss()
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(OW.textDim)
                    .frame(width: 26, height: 26)
            }
            .accessibilityLabel(tr("关闭", "Dismiss"))
        }
        .padding(.leading, 14)
        .padding(.trailing, 8)
        .padding(.vertical, 10)
        .background(OW.surface2, in: RoundedRectangle(cornerRadius: OWRadius.l, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: OWRadius.l, style: .continuous)
                .stroke(OW.outline, lineWidth: 1)
        )
        .shadow(color: .black.opacity(0.14), radius: 8, y: 3)
        .padding(.horizontal, 16)
        .contentShape(Rectangle())
        .onTapGesture {
            Haptics.tap()
            onOpen()
        }
    }
}

/// 第 2 层：「更多」页顶部的内联更新行（点 × 跳过当前构建号）。
struct UpdateMoreRow: View {
    let release: AppRelease
    let mandatory: Bool
    let onOpen: () -> Void
    let onDismiss: () -> Void

    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: "arrow.up.circle")
                .font(.system(size: 20))
                .foregroundStyle(OW.accent)
                .frame(width: 28)
            VStack(alignment: .leading, spacing: 2) {
                Text(tr("发现新版本 v\(release.versionName)", "New version v\(release.versionName)"))
                    .font(.owBodyM.weight(.medium))
                    .foregroundStyle(OW.text)
                Text(tr("构建 \(String(release.versionCode)) · 点击查看更新说明", "Build \(String(release.versionCode)) · Tap for details"))
                    .font(.owLabelS)
                    .foregroundStyle(OW.textDim)
                    .lineLimit(1)
            }
            Spacer(minLength: 4)
            Button(tr("更新", "Update")) {
                Haptics.tap()
                onOpen()
            }
            .font(.owBodyS.weight(.semibold))
            .foregroundStyle(OW.accent)
            if !mandatory {
                Button {
                    Haptics.tap()
                    onDismiss()
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(OW.textDim)
                        .frame(width: 28, height: 28)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(tr("跳过此版本", "Skip version"))
            }
        }
        .padding(.vertical, 4)
        .contentShape(Rectangle())
        .onTapGesture {
            Haptics.tap()
            onOpen()
        }
    }
}

/// 第 3 层：轻量 Bottom Sheet（取代系统 Alert）。
struct UpdateSheet: View {
    @Environment(UpdateManager.self) private var updater
    @Environment(\.openURL) private var openURL
    @State private var fallbackHint: String?

    var body: some View {
        if let rel = updater.release {
            NavigationStack {
                VStack(alignment: .leading, spacing: 14) {
                    HStack(spacing: 8) {
                        Image(systemName: "arrow.up.circle")
                            .font(.system(size: 22))
                            .foregroundStyle(OW.accent)
                        Text(tr("发现新版本", "Update Available"))
                            .font(.owTitle)
                            .foregroundStyle(OW.text)
                    }

                    Text("v\(AppVersion.name) (\(String(AppVersion.build))) → v\(rel.versionName) (\(String(rel.versionCode)))")
                        .font(.owMono)
                        .foregroundStyle(OW.textDim)

                    if !rel.notes.isEmpty {
                        ScrollView {
                            Text(rel.notes)
                                .font(.owBodyS)
                                .foregroundStyle(OW.text)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(12)
                        }
                        .frame(maxHeight: 180)
                        .background(OW.surface2, in: RoundedRectangle(cornerRadius: OWRadius.s, style: .continuous))
                    }

                    if let hint = fallbackHint {
                        Text(hint)
                            .font(.owBodyS)
                            .foregroundStyle(OW.textDim)
                    }

                    Spacer(minLength: 4)

                    HStack(spacing: 12) {
                        if !updater.mandatory {
                            Button(tr("跳过此版本", "Skip Version")) {
                                Haptics.tap()
                                updater.dismissCurrent()
                            }
                            .font(.owBodyM)
                            .foregroundStyle(OW.textDim)
                        }
                        Spacer()
                        Button {
                            Haptics.tap()
                            if let s = rel.url, let u = URL(string: s) {
                                openURL(u)
                                if !updater.mandatory { updater.closeSheet() }
                            } else {
                                fallbackHint = tr("请通过 TestFlight 或 Xcode 安装新版本", "Install the new version via TestFlight or Xcode")
                            }
                        } label: {
                            Text(rel.url != nil ? tr("前往更新", "Update Now") : tr("查看安装方式", "How to Update"))
                                .font(.owBodyM.weight(.semibold))
                                .padding(.horizontal, 16)
                                .padding(.vertical, 10)
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(OW.accent)
                    }
                }
                .padding(20)
                .background(OW.bg)
                .navigationBarTitleDisplayMode(.inline)
            }
            .presentationDetents([.medium, .large])
            .interactiveDismissDisabled(updater.mandatory)
        }
    }
}
