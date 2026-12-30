import SwiftUI

extension AgentState {
    // 历史界面的 agentProvider 缺字段时回退到 Claude，账号读数和分叉能力不能这样猜。
    var sessionProvider: String { if let providerId, !providerId.isEmpty { providerId } else { backend } }
    var quotaEngine: ActiveEngineSpec? {
        guard !stale, quotaUnavailable != true, !sessionProvider.isEmpty else { return nil }
        return ActiveEngineSpec(provider: sessionProvider, model: model ?? "", effort: effort ?? "")
    }
}

extension ActiveEngineSpec {
    var supportsQuota: Bool { ["claude", "codex", "agy"].contains(provider) }

    var quotaGroup: String? {
        guard provider == "agy" else { return nil }
        let name = model.lowercased().split(whereSeparator: { $0.isWhitespace || $0 == "-" }).first
        if name == "gemini" { return "Gemini" }
        if name == "claude" || name == "gpt" { return "Claude/GPT" }
        return nil
    }

    var quotaName: String {
        switch provider {
        case "claude": "Claude"
        case "codex": "Codex"
        case "agy": "AGY"
        default: provider
        }
    }

    static func roleDefault(state: StateSnapshot?, role: RoleDetailFull?) -> ActiveEngineSpec? {
        guard let state else { return nil }
        if let active = state.activeEngine, !active.provider.isEmpty { return active }
        guard let role else { return nil }
        if let draft = role.draftEngine, !draft.provider.isEmpty { return draft }
        if let p = role.engine, !p.isEmpty {
            return ActiveEngineSpec(provider: p, model: role.model ?? "", effort: role.effort ?? "")
        }
        let d = state.dispatchDefaults
        guard let p = d.provider, !p.isEmpty else { return nil }
        return ActiveEngineSpec(provider: p, model: d.model ?? "", effort: d.effort ?? "")
    }
}

extension UsageWindow {
    var quotaLabel: String {
        if seconds == 604_800 { return tr("周", "Week") }
        if seconds == 18_000 { return "5h" }
        if seconds > 0 && seconds % 86_400 == 0 { return tr("\(seconds / 86_400)天", "\(seconds / 86_400)d") }
        return label
    }

    var quotaPercent: String {
        guard let p = percent, (0...100).contains(p) else { return "—" }
        return p > 0 && p < 1 ? "<1%" : p > 99 && p < 100 ? ">99%" : "\(Int(p.rounded()))%"
    }

    func validQuotaWindow(agy: Bool, now: Date) -> Bool {
        guard (0...100).contains(percent ?? -1), !label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return false }
        if let resetsAt, (parseISODate(resetsAt) ?? .distantPast) <= now { return false }
        if agy { return (group == "Gemini" || group == "Claude/GPT") && [18_000, 604_800].contains(seconds) }
        return group == nil
    }
}

struct QuotaSnapshot: Equatable {
    let provider: String
    private(set) var usage: ProviderUsage?
    let failed: Bool
    let quotaGuidePage: String?

    var nextReset: Date? {
        usage?.windows.compactMap { $0.resetsAt.flatMap(parseISODate) }.min()
    }

    mutating func expire(at now: Date) {
        let agy = provider == "agy"
        usage?.windows.removeAll { !$0.validQuotaWindow(agy: agy, now: now) }
    }

    init(provider: String, response: ProvidersUsage?) {
        self.provider = provider
        failed = response == nil || response?.ok == false
        usage = failed ? nil : response?.usage(for: provider)
        quotaGuidePage = failed ? nil : response?.quotaGuidePage
    }
}

// 任务面板和输入区只消费同一份数据。切引擎时立即作废旧读数，AGY 未知型号只给分组入口。
struct QuotaReport {
    let engine: ActiveEngineSpec
    let usage: ProviderUsage?
    let windows: [UsageWindow]
    let message: String?
    let canShowGuide: Bool

    init?(engine: ActiveEngineSpec?, snapshot: QuotaSnapshot?, verifiedSession: Bool = false, now: Date = Date()) {
        guard let engine, engine.supportsQuota else { return nil }
        self.engine = engine
        let current = snapshot?.provider == engine.provider ? snapshot : nil
        let value = current?.usage
        // 角色续聊切到新派时即使同为 Codex，快照也会复用。按当前目标实时判断，不在请求发起时锁定账号。
        if engine.provider == "codex", value?.nonDefaultAccount == true, !verifiedSession { return nil }
        let agy = engine.provider == "agy"
        let valid = agy && value?.status != "ok" ? [] : (value?.windows ?? []).filter { $0.validQuotaWindow(agy: agy, now: now) }
        usage = value
        windows = valid
        canShowGuide = current?.quotaGuidePage == "v1"
        if current == nil { message = tr("加载中…", "Loading…") }
        else if current?.failed == true { message = tr("额度刷新失败", "Quota refresh failed") }
        else if valid.isEmpty { message = agy ? agyUsageLabel(value, now: now) : tr("暂无额度数据", "No quota data") }
        else { message = nil }
    }

    var summary: String {
        if let message { return "\(engine.quotaName)  \(message)" }
        if engine.provider == "agy", engine.quotaGroup == nil { return tr("AGY 模型组额度", "AGY group quotas") }
        let name = [engine.quotaName, engine.quotaGroup].compactMap { $0 }.joined(separator: " ")
        let selected = windows.filter { $0.group == engine.quotaGroup }
        guard !selected.isEmpty else { return name + "  " + tr("暂无额度数据", "No quota data") }
        let values = selected.map { "\($0.quotaLabel) \($0.quotaPercent)" }.joined(separator: " · ")
        return name + "  " + tr("已用 ", "Used ") + values
    }

    var detailText: String {
        if let message { return message }
        if engine.provider == "agy" { return agyUsageLabel(usage) }
        var filtered = usage
        filtered?.windows = windows
        return usageLabel(filtered, prefix: tr("已用 ", "Used ")) ?? tr("暂无额度数据", "No quota data")
    }

    var title: String {
        engine.quotaName + " " + (engine.provider == "agy" ? tr("模型组额度", "group quotas") : tr("账号额度", "account quota"))
    }
}

private struct QuotaPolling: ViewModifier {
    let client: OwnwardClient
    let engine: ActiveEngineSpec?
    @Binding var snapshot: QuotaSnapshot?
    @Environment(\.scenePhase) private var phase

    func body(content: Content) -> some View {
        let provider = phase == .active && engine?.supportsQuota == true ? engine?.provider : nil
        let reset = provider == nil ? nil : snapshot?.nextReset
        content.task(id: provider) {
            snapshot = nil
            guard let provider else { return }
            while !Task.isCancelled {
                let response = try? await (provider == "agy" ? client.agyUsage() : client.usage())
                guard !Task.isCancelled else { return }
                snapshot = QuotaSnapshot(provider: provider, response: response)
                do { try await Task.sleep(for: .seconds(60)) } catch { return }
            }
        }
        // 重置时间早于下一次请求时，就地移除该窗口，不提前拉取上游。
        .task(id: reset) {
            guard let reset else { return }
            do { try await Task.sleep(for: .seconds(max(0, reset.timeIntervalSinceNow))) } catch { return }
            guard !Task.isCancelled else { return }
            snapshot?.expire(at: max(reset, Date()))
        }
    }
}

extension View {
    func watchQuota(client: OwnwardClient, engine: ActiveEngineSpec?, snapshot: Binding<QuotaSnapshot?>) -> some View {
        modifier(QuotaPolling(client: client, engine: engine, snapshot: snapshot))
    }
}

struct LiveQuotaButton: View {
    let client: OwnwardClient
    let engine: ActiveEngineSpec?
    var timezone: String?
    var verifiedSession = false
    @State private var snapshot: QuotaSnapshot?

    var body: some View {
        QuotaButton(engine: engine, snapshot: snapshot, timezone: timezone, verifiedSession: verifiedSession, client: client)
            .watchQuota(client: client, engine: engine, snapshot: $snapshot)
    }
}

struct QuotaButton: View {
    let engine: ActiveEngineSpec?
    let snapshot: QuotaSnapshot?
    let timezone: String?
    let verifiedSession: Bool
    var client: OwnwardClient? = nil
    @Environment(AppSettings.self) private var settings
    @State private var showDetail = false
    @State private var showGuide = false

    var body: some View {
        if let report = QuotaReport(engine: engine, snapshot: snapshot, verifiedSession: verifiedSession) {
            Button { showDetail = true } label: {
                HStack(spacing: 5) {
                    Image(systemName: "gauge.with.dots.needle.50percent")
                    Text(report.summary).lineLimit(2).fixedSize(horizontal: false, vertical: true)
                    Image(systemName: "chevron.up").imageScale(.small)
                }
                .font(.owLabelS).monospacedDigit().foregroundStyle(OW.textDim)
                .frame(minHeight: 44).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(report.title)
            .accessibilityValue(report.summary)
            .sheet(isPresented: $showDetail) {
                NavigationStack {
                    List {
                        Section {
                            if let message = report.message {
                                Text(message).foregroundStyle(OW.textDim)
                            }
                            ForEach(Array(report.windows.enumerated()), id: \.offset) { _, window in
                                VStack(alignment: .leading, spacing: 8) {
                                    HStack {
                                        Text([window.group, window.quotaLabel].compactMap { $0 }.joined(separator: " · "))
                                        Spacer()
                                        Text(tr("已用 \(window.quotaPercent)", "\(window.quotaPercent) used"))
                                            .monospacedDigit().fontWeight(.medium)
                                    }
                                    ProgressView(value: window.percent ?? 0, total: 100)
                                        .tint(OW.textDim).accessibilityHidden(true)
                                    if let reset = window.resetsAt {
                                        let time = dateTimeLabel(reset, timezone: timezone)
                                        Text(tr("\(time) 重置", "Resets \(time)")).caption()
                                    }
                                }.padding(.vertical, 4)
                            }
                        } footer: {
                            if let iso = report.usage?.fetchedAt, !dateTimeLabel(iso, timezone: timezone).isEmpty {
                                let time = dateTimeLabel(iso, timezone: timezone)
                                Text(tr("服务端读取于 \(time)", "Last checked by server at \(time)"))
                            }
                        }
                        if report.canShowGuide, let activeClient = client ?? settings.client, settings.canUseDraftPage(activeClient) {
                            Section {
                                Button {
                                    showGuide = true
                                } label: {
                                    Label(tr("额度说明", "Quota guide"), systemImage: "info.circle")
                                        .frame(maxWidth: .infinity, alignment: .leading)
                                }
                            }
                        }
                    }
                    .navigationTitle(report.title).navigationBarTitleDisplayMode(.inline)
                    .toolbar {
                        ToolbarItem(placement: .confirmationAction) {
                            Button(tr("完成", "Done")) { showDetail = false }
                        }
                    }
                    .sheet(isPresented: $showGuide) {
                        if let activeClient = client ?? settings.client {
                            HostInfoSheet(
                                client: activeClient,
                                kind: .quotaGuide,
                                provider: report.engine.provider,
                                title: tr("额度说明", "Quota guide")
                            )
                        }
                    }
                }
                .presentationDetents([.medium, .large])
            }
        }
    }
}

extension ActiveEngineSpec {
    var pickerLabel: String? {
        guard !provider.isEmpty else { return nil }
        return [model.isEmpty ? provider : model, effort].filter { !$0.isEmpty }.joined(separator: " · ")
    }
}

struct DraftEngineBar: View {
    let client: OwnwardClient
    @Binding var selection: ActiveEngineSpec?
    let defaultEngine: ActiveEngineSpec?
    let timezone: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 6) {
                DraftEnginePicker(client: client, selection: $selection, defaultLabel: defaultEngine?.pickerLabel)
                    .frame(minWidth: 44, minHeight: 44, alignment: .leading)
                CodexFastButton(client: client, engine: selection ?? defaultEngine)
                Spacer(minLength: 0)
            }
            LiveQuotaButton(client: client, engine: selection ?? defaultEngine, timezone: timezone)
            CodexFastMessage(client: client)
        }
        .padding(.horizontal, 16)
    }
}
