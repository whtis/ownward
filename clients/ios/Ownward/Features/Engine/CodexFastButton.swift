import SwiftUI

struct CodexFastButton: View {
    let client: OwnwardClient
    let engine: ActiveEngineSpec?
    @Environment(\.scenePhase) private var scenePhase
    private var store: CodexFastStore { client.codexFast }

    var body: some View {
        if engine?.provider == "codex" {
            Toggle(isOn: Binding(get: { store.catalog?.isOn == true }, set: { _ in
                Task { await store.toggle(model: engine?.model) }
            })) {
                HStack(spacing: 4) {
                    Image(systemName: "bolt")
                    Text(tr("默认 Fast", "Default Fast")).lineLimit(1)
                    Text(store.saving ? "…" : store.catalog?.effective == nil ? "?" : store.catalog?.isOn == true ? "✓" : "−")
                        .accessibilityHidden(true)
                }
                .font(.owLabelS)
                .foregroundStyle(store.catalog?.isOn == true ? OW.accent : OW.textDim)
                .padding(.horizontal, 8).frame(minHeight: 44)
                .background(store.catalog?.isOn == true ? OW.accent.opacity(0.12) : OW.surface2, in: RoundedRectangle(cornerRadius: 10))
            }
            .toggleStyle(.button).buttonStyle(.plain).fixedSize(horizontal: true, vertical: false)
            .disabled(store.saving || store.catalog?.canToggle(model: engine?.model) != true)
            .accessibilityLabel(tr("新会话默认 Fast", "Fast for new conversations"))
            .accessibilityValue(store.saving ? tr("正在保存", "Saving") : store.catalog?.effective == nil ? tr("状态未知", "Unknown") : store.catalog?.isOn == true ? tr("已开启", "On") : tr("已关闭", "Off"))
            .accessibilityHint(tr("用于新会话和分叉，已有会话保留原档位。Fast 可能增加用量。", "Applies to new conversations and forks. Existing conversations keep their tier. Fast may increase usage."))
            .task(id: ObjectIdentifier(client)) { await store.refresh() }
            .onChange(of: scenePhase) { _, phase in if phase == .active { Task { await store.refresh() } } }
        }
    }
}

struct CodexFastMessage: View {
    let client: OwnwardClient
    var body: some View {
        if let message = client.codexFast.error {
            Text(tr("Fast 设置：", "Fast settings: ") + message).font(.owLabelS).foregroundStyle(OW.danger)
                .padding(.horizontal, 16).accessibilityAddTraits(.updatesFrequently)
        }
    }
}
