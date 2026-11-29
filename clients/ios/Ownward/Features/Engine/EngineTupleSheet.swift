// V4 半屏三元组引擎选择面板（Provider × Model × Thinking Depth）：
// 同一组件服务两处作用域，文案严格区分：
// 1) 主对话顶栏「派发默认」：读写 /api/engine/active（支持「跟随角色」Auto + AGY / Claude / Codex / CodeBuddy）；
// 2) 任务会话详情顶栏「本会话」：复用 handoffBlockReason 与 /api/dev/handoff 实现会话内换模型或跨引擎接力。
import SwiftUI

enum EngineSheetMode {
    case globalDefault(current: ActiveEngineResponse?, onApplied: (ActiveEngineResponse) -> Void)
    case session(state: AgentState, store: TaskSessionStore)
}

func globalEnginePillLabel(_ active: ActiveEngineResponse?) -> String {
    guard let a = active else { return tr("派发默认", "Default") }
    let p = a.activeEngine.provider
    if p.isEmpty { return tr("派发默认 · 跟随角色", "Default · Auto") }
    let m = a.activeEngine.model.isEmpty ? p : a.activeEngine.model
    return tr("派发默认 · \(m)", "Default · \(m)")
}

struct EngineTupleSheet: View {
    let client: OwnwardClient
    let mode: EngineSheetMode
    @Environment(\.dismiss) private var dismiss

    @State private var provider: String = ""
    @State private var model: String = ""
    @State private var effort: String = ""
    @State private var catalogModels: [String: [String]] = [:]
    @State private var catalogEfforts: [String: [String]] = [:]
    @State private var codexEffortsByModel: [String: [String]] = [:]
    @State private var agyEffortsByModel: [String: [String]] = [:]
    @State private var enabledProviders: [String: Bool] = [:]
    @State private var resolvedFallbackLabel: String = ""
    @State private var saving = false
    @State private var confirmUnknown = false
    @State private var errorMsg: String?

    private var isGlobal: Bool {
        if case .globalDefault = mode { return true }
        return false
    }

    private var sessionState: AgentState? {
        if case .session(let s, _) = mode { return s }
        return nil
    }

    private var currentSessionProvider: String {
        sessionState.map(agentProvider) ?? "claude"
    }

    private var providerChoices: [(key: String, label: String)] {
        var list: [(String, String)] = []
        if isGlobal {
            list.append(("", tr("跟随角色", "Auto")))
        }
        let core: [(String, String)] = [
            ("agy", "AGY"),
            ("claude", "Claude"),
            ("codex", "Codex"),
        ]
        for (k, lbl) in core {
            if enabledProviders[k] != false || provider == k || (!isGlobal && currentSessionProvider == k) {
                list.append((k, lbl))
            }
        }
        if enabledProviders["codebuddy"] == true || provider == "codebuddy" || (!isGlobal && currentSessionProvider == "codebuddy") {
            list.append(("codebuddy", "CodeBuddy"))
        }
        return list
    }

    private func modelsFor(_ p: String) -> [String] {
        guard !p.isEmpty else { return [] }
        let dynamic = catalogModels[p] ?? []
        let fallback = workProviderModels(p, providers: catalogModels)
        var out: [String] = []
        for m in dynamic + fallback where !m.isEmpty && !out.contains(m) {
            out.append(m)
        }
        return out
    }

    private func effortsFor(_ p: String, model m: String) -> [String] {
        guard !p.isEmpty else { return [] }
        if p == "codex" {
            let effModel = m.isEmpty ? workProviderDefaultModel("codex") : m
            if let dyn = codexEffortsByModel[effModel], !dyn.isEmpty { return dyn }
            return workProviderEfforts("codex", model: effModel)
        }
        if p == "agy" {
            if !m.isEmpty, let dyn = agyEffortsByModel[m], !dyn.isEmpty { return dyn }
        }
        if let dyn = catalogEfforts[p], !dyn.isEmpty { return dyn }
        return workProviderEfforts(p, model: m)
    }

    private var allowEmptyModelEffort: Bool {
        if isGlobal { return true }
        return provider == currentSessionProvider
    }

    private var blockReason: String? {
        guard let s = sessionState else { return nil }
        return handoffBlockReason(s)
    }

    private var isNoop: Bool {
        switch mode {
        case .globalDefault(let cur, _):
            guard let cur else { return false }
            return cur.activeEngine.provider == provider
                && cur.activeEngine.model == (provider.isEmpty ? "" : model)
                && cur.activeEngine.effort == (provider.isEmpty ? "" : effort)
        case .session(let s, _):
            return sessionConfigIsNoop(
                currentProvider: agentProvider(s),
                currentModel: s.model ?? "",
                currentEffort: s.effort ?? "",
                provider: provider,
                model: model,
                effort: effort
            )
        }
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    Text(
                        isGlobal
                            ? tr("作用于新派发与主助手路由，不改变已在跑会话。", "Applies to new dispatches & routing; running sessions keep their engine.")
                            : tr("仅调整当前会话（保留有界上下文接力）。", "Applies to this session only (retains bounded context).")
                    )
                    .font(.owBodyS)
                    .foregroundStyle(OW.textDim)

                    // 1. Provider 选择
                    VStack(alignment: .leading, spacing: 8) {
                        Text(tr("1. 引擎 (Provider)", "1. Provider")).font(.owLabel).foregroundStyle(OW.textDim)
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 8) {
                                ForEach(providerChoices, id: \.key) { item in
                                    let selected = provider == item.key
                                    Button {
                                        Haptics.selection()
                                        selectProvider(item.key)
                                    } label: {
                                        Text(item.label)
                                            .font(.owLabel)
                                            .foregroundStyle(selected ? .white : OW.text)
                                            .padding(.horizontal, 14).padding(.vertical, 8)
                                            .background(selected ? OW.accent : OW.surface2, in: Capsule())
                                    }
                                    .buttonStyle(.plain)
                                }
                            }
                        }
                    }

                    if provider.isEmpty {
                        VStack(alignment: .leading, spacing: 6) {
                            Text(tr("跟随角色配置", "Follow role configuration"))
                                .font(.owBodyM.weight(.semibold)).foregroundStyle(OW.text)
                            Text(tr("派发时优先采用目标角色自身的引擎与模型；角色未专门指定时走系统兜底。", "Uses each role's configured engine & model first, falling back to system defaults."))
                                .font(.owBodyS).foregroundStyle(OW.textDim)
                            if !resolvedFallbackLabel.isEmpty {
                                Text(tr("当前兜底：\(resolvedFallbackLabel)", "Current fallback: \(resolvedFallbackLabel)"))
                                    .font(.owLabelS).foregroundStyle(OW.accent)
                            }
                        }
                        .padding(12)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(OW.surface1, in: RoundedRectangle(cornerRadius: OWRadius.m))
                    } else {
                        // 2. Model 选择
                        let models = modelsFor(provider)
                        VStack(alignment: .leading, spacing: 8) {
                            Text(tr("2. 模型 (Model)", "2. Model")).font(.owLabel).foregroundStyle(OW.textDim)
                            VStack(spacing: 0) {
                                if allowEmptyModelEffort {
                                    modelOptionRow(value: "", label: tr("默认模型（跟随 CLI）", "Default model (CLI)"))
                                }
                                ForEach(models, id: \.self) { m in
                                    modelOptionRow(value: m, label: m)
                                }
                            }
                            .background(OW.surface1, in: RoundedRectangle(cornerRadius: OWRadius.m))
                        }

                        // 3. Effort 选择
                        let efforts = effortsFor(provider, model: model)
                        if !efforts.isEmpty {
                            VStack(alignment: .leading, spacing: 8) {
                                Text(tr("3. 思考深度 (Effort)", "3. Thinking depth")).font(.owLabel).foregroundStyle(OW.textDim)
                                ScrollView(.horizontal, showsIndicators: false) {
                                    HStack(spacing: 8) {
                                        if allowEmptyModelEffort {
                                            effortChip(value: "", label: tr("默认", "Default"))
                                        }
                                        ForEach(efforts, id: \.self) { ef in
                                            effortChip(value: ef, label: ef)
                                        }
                                    }
                                }
                            }
                        }
                    }

                    if let block = blockReason {
                        Text(block).font(.owBodyS).foregroundStyle(OW.warn)
                    }
                    if confirmUnknown {
                        Text(tr("旧轮次执行结果未知，可能已产生文件或命令副作用。再次点击下方按钮确认接力。", "Previous run outcome is unknown and may have side effects. Tap below again to confirm relay."))
                            .font(.owBodyS).foregroundStyle(OW.warn)
                    }
                    if let errorMsg {
                        Text(errorMsg).font(.owBodyS).foregroundStyle(OW.danger)
                    }

                    Button {
                        Haptics.action()
                        Task { await applySelection() }
                    } label: {
                        HStack {
                            if saving { ProgressView().tint(.white).padding(.trailing, 6) }
                            Text(ctaTitle).font(.owBodyM.weight(.semibold))
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 12)
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(saving || blockReason != nil || (isNoop && !confirmUnknown))
                }
                .padding(16)
            }
            .background(OW.bg)
            .navigationTitle(isGlobal ? tr("新派发默认引擎", "Dispatch default engine") : tr("本会话引擎配置", "Session engine"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(tr("关闭", "Close")) { dismiss() }
                }
            }
        }
        .presentationBackground(OW.bg)
        .task { await bootstrap() }
    }

    private var ctaTitle: String {
        if saving { return tr("应用中…", "Applying…") }
        if confirmUnknown { return tr("理解风险，继续切换", "Understand risk & continue") }
        if isGlobal { return tr("设为派发默认", "Set as dispatch default") }
        return provider == currentSessionProvider
            ? tr("应用到本会话", "Apply to session")
            : tr("切换引擎并接力", "Switch engine & relay")
    }

    @ViewBuilder
    private func modelOptionRow(value: String, label: String) -> some View {
        let selected = model == value
        Button {
            Haptics.selection()
            confirmUnknown = false
            errorMsg = nil
            model = value
            let allowed = effortsFor(provider, model: value)
            if !effort.isEmpty && !allowed.contains(effort) {
                effort = allowEmptyModelEffort ? "" : (allowed.contains("medium") ? "medium" : (allowed.first ?? ""))
            }
        } label: {
            HStack {
                Text(label).font(.owBodyS).foregroundStyle(selected ? OW.accent : OW.text).lineLimit(1)
                Spacer()
                if selected {
                    Image(systemName: "checkmark").font(.owLabelS).foregroundStyle(OW.accent)
                }
            }
            .padding(.horizontal, 12).padding(.vertical, 10)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    @ViewBuilder
    private func effortChip(value: String, label: String) -> some View {
        let selected = effort == value
        Button {
            Haptics.selection()
            confirmUnknown = false
            errorMsg = nil
            effort = value
        } label: {
            Text(label)
                .font(.owLabelS)
                .foregroundStyle(selected ? .white : OW.text)
                .padding(.horizontal, 12).padding(.vertical, 6)
                .background(selected ? OW.accent : OW.surface2, in: Capsule())
        }
        .buttonStyle(.plain)
    }

    private func selectProvider(_ next: String) {
        confirmUnknown = false
        errorMsg = nil
        provider = next
        if next.isEmpty {
            model = ""
            effort = ""
            return
        }
        if isGlobal {
            model = ""
            effort = ""
        } else if next == currentSessionProvider, let s = sessionState {
            model = s.model ?? ""
            effort = s.effort ?? ""
        } else {
            let mList = modelsFor(next)
            let defM = workProviderHandoffModel(next)
            model = mList.contains(defM) ? defM : (mList.first ?? defM)
            let eList = effortsFor(next, model: model)
            effort = eList.contains("medium") ? "medium" : (eList.first ?? "medium")
        }
    }

    private func bootstrap() async {
        switch mode {
        case .globalDefault(let cur, _):
            if let cur {
                provider = cur.activeEngine.provider
                model = cur.activeEngine.model
                effort = cur.activeEngine.effort
                resolvedFallbackLabel = [cur.resolved.provider, cur.resolved.model].filter { !$0.isEmpty }.joined(separator: " · ")
            } else if let fresh = try? await client.activeEngine(), fresh.ok {
                provider = fresh.activeEngine.provider
                model = fresh.activeEngine.model
                effort = fresh.activeEngine.effort
                resolvedFallbackLabel = [fresh.resolved.provider, fresh.resolved.model].filter { !$0.isEmpty }.joined(separator: " · ")
            }
        case .session(let s, _):
            provider = agentProvider(s)
            model = s.model ?? ""
            effort = s.effort ?? ""
        }

        if let raw = try? await client.providerCatalogRaw(), case .object(let root) = raw {
            if case .object(let en) = root["enabled"] {
                for (k, v) in en {
                    if case .bool(let b) = v { enabledProviders[k] = b }
                }
            }
            for p in ["claude", "codebuddy", "agy"] {
                guard case .object(let sec) = root[p] else { continue }
                if case .array(let arr) = sec["models"] {
                    catalogModels[p] = arr.compactMap { $0.stringValue }.filter { !$0.isEmpty }
                }
                if case .array(let arr) = sec["efforts"] {
                    catalogEfforts[p] = arr.compactMap { $0.stringValue }.filter { !$0.isEmpty }
                }
                if p == "agy", case .object(let me) = sec["modelEfforts"] {
                    for (mKey, val) in me {
                        if case .array(let arr) = val {
                            agyEffortsByModel[mKey] = arr.compactMap { $0.stringValue }
                        }
                    }
                }
            }
            if case .object(let cdx) = root["codex"], case .array(let arr) = cdx["models"] {
                var slugs: [String] = []
                for item in arr {
                    guard case .object(let mObj) = item, let slug = mObj["slug"]?.stringValue, !slug.isEmpty else { continue }
                    slugs.append(slug)
                    if case .array(let eArr) = mObj["efforts"] {
                        codexEffortsByModel[slug] = eArr.compactMap { $0.stringValue }
                    }
                }
                if !slugs.isEmpty { catalogModels["codex"] = slugs }
            }
        }
    }

    private func applySelection() async {
        guard !saving else { return }
        saving = true
        defer { saving = false }
        errorMsg = nil

        switch mode {
        case .globalDefault(_, let onApplied):
            do {
                let res = try await client.setActiveEngine(
                    provider: provider,
                    model: provider.isEmpty ? "" : model,
                    effort: provider.isEmpty ? "" : effort
                )
                if !res.ok {
                    Haptics.error()
                    errorMsg = res.msg.isEmpty ? tr("保存失败", "Failed to save") : res.msg
                    return
                }
                Haptics.success()
                onApplied(res)
                dismiss()
            } catch {
                Haptics.error()
                errorMsg = error.userMessage
            }

        case .session(let s, let store):
            let curProv = agentProvider(s)
            let effModel = (!allowEmptyModelEffort && model.isEmpty) ? workProviderHandoffModel(provider) : model
            let effDepth = (!allowEmptyModelEffort && effort.isEmpty) ? workProviderDefaultEffort(provider, model: effModel) : effort
            let outcome = await store.handoff(
                to: provider,
                model: effModel,
                effort: effDepth,
                reason: provider == curProv ? "manual-reconfigure" : "manual-handoff",
                confirmUnknownOutcome: confirmUnknown
            )
            switch outcome {
            case .ok:
                confirmUnknown = false
                dismiss()
            case .needsConfirm:
                confirmUnknown = true
            case .failed(let msg):
                confirmUnknown = false
                errorMsg = msg
            }
        }
    }
}
