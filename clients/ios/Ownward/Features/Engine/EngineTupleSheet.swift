import SwiftUI

enum EngineSheetMode {
    case draft(current: ActiveEngineSpec?, onApplied: (ActiveEngineSpec?) -> Void)
    case session(state: AgentState, store: TaskSessionStore)
}

struct DraftEnginePicker: View {
    let client: OwnwardClient
    @Binding var selection: ActiveEngineSpec?
    @State private var presented = false

    var body: some View {
        Button {
            presented = true
        } label: {
            Label(selection.map { $0.model.isEmpty ? $0.provider : $0.model } ?? tr("默认模型", "Default model"), systemImage: "cpu")
                .font(.owLabelS).lineLimit(1)
        }
        .buttonStyle(.borderless)
        .sheet(isPresented: $presented) {
            EngineTupleSheet(client: client, mode: .draft(current: selection, onApplied: { selection = $0 }))
                .presentationDetents([.medium, .large])
        }
    }
}

struct EngineTupleSheet: View {
    let client: OwnwardClient
    let mode: EngineSheetMode
    @Environment(\.dismiss) private var dismiss

    @State private var provider: String = ""
    @State private var model: String = ""
    @State private var effort: String = ""
    @State private var catalogLoaded = false
    @State private var catalogModels: [String: [String]] = [:]
    @State private var catalogEfforts: [String: [String]] = [:]
    @State private var catalogHandoffModels: [String: String] = [:]
    @State private var catalogDisplayNames: [String: [String: String]] = [:]
    @State private var codexEffortsByModel: [String: [String]] = [:]
    @State private var modelEffortsByProvider: [String: [String: [String]]] = [:]
    @State private var enabledProviders: [String: Bool] = [:]
    @State private var saving = false
    @State private var confirmUnknown = false
    @State private var errorMsg: String?

    private var isDraft: Bool {
        if case .draft = mode { return true }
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
        if isDraft {
            list.append(("", tr("默认", "Default")))
        }
        let core: [(String, String)] = [
            ("agy", "AGY"),
            ("claude", "Claude"),
            ("codex", "Codex"),
        ]
        for (k, lbl) in core {
            if enabledProviders[k] != false || provider == k || (!isDraft && currentSessionProvider == k) {
                list.append((k, lbl))
            }
        }
        if enabledProviders["codebuddy"] == true || provider == "codebuddy" || (!isDraft && currentSessionProvider == "codebuddy") {
            list.append(("codebuddy", "CodeBuddy"))
        }
        if enabledProviders["pi"] == true || provider == "pi" || (!isDraft && currentSessionProvider == "pi") {
            list.append(("pi", "pi"))
        }
        return list
    }

    private func modelsFor(_ p: String) -> [String] {
        guard !p.isEmpty else { return [] }
        let base = catalogLoaded ? (catalogModels[p] ?? []) : workProviderModels(p, providers: catalogModels)
        var out: [String] = []
        if !model.isEmpty && p == provider && !base.contains(model) { out.append(model) }
        for m in base where !m.isEmpty && !out.contains(m) {
            out.append(m)
        }
        return out
    }

    private func displayNameFor(_ p: String, model m: String) -> String {
        catalogDisplayNames[p]?[m] ?? m
    }

    private func effortsFor(_ p: String, model m: String) -> [String] {
        guard !p.isEmpty else { return [] }
        if p == "codex" {
            let effModel = m.isEmpty ? (catalogModels["codex"]?.first ?? workProviderDefaultModel("codex")) : m
            if let dyn = codexEffortsByModel[effModel] { return dyn }
            return catalogLoaded ? [] : workProviderEfforts("codex", model: effModel)
        }
        if !m.isEmpty, let dyn = modelEffortsByProvider[p]?[m] {
            return dyn
        }
        if let dyn = catalogEfforts[p], !dyn.isEmpty { return dyn }
        return workProviderEfforts(p, model: m)
    }

    private var allowEmptyModelEffort: Bool {
        if isDraft { return true }
        return provider == currentSessionProvider
    }

    private var blockReason: String? {
        guard let s = sessionState else { return nil }
        return handoffBlockReason(s)
    }

    private var isNoop: Bool {
        switch mode {
        case .draft(let cur, _):
            return (cur ?? .defaultValue) == ActiveEngineSpec(provider: provider, model: model, effort: effort)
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
                        isDraft
                            ? tr("仅用于这次发送。", "Applies to this message.")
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

                    if !provider.isEmpty {
                        // 2. Model 选择
                        let models = modelsFor(provider)
                        VStack(alignment: .leading, spacing: 8) {
                            Text(tr("2. 模型 (Model)", "2. Model")).font(.owLabel).foregroundStyle(OW.textDim)
                            VStack(spacing: 0) {
                                if allowEmptyModelEffort {
                                    modelOptionRow(value: "", label: tr("默认模型（跟随 CLI）", "Default model (CLI)"))
                                }
                                ForEach(models, id: \.self) { m in
                                    modelOptionRow(value: m, label: displayNameFor(provider, model: m))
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
            .navigationTitle(isDraft ? tr("本次发送的引擎", "Message engine") : tr("本会话引擎配置", "Session engine"))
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
        if isDraft { return tr("用于本次发送", "Use for this message") }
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
        if isDraft {
            model = ""
            effort = ""
        } else if next == currentSessionProvider, let s = sessionState {
            model = s.model ?? ""
            effort = s.effort ?? ""
        } else {
            let mList = modelsFor(next)
            let defM = catalogHandoffModels[next] ?? workProviderHandoffModel(next)
            model = mList.contains(defM) ? defM : (mList.first ?? defM)
            let eList = effortsFor(next, model: model)
            effort = eList.contains("medium") ? "medium" : (eList.first ?? "medium")
        }
    }

    private func bootstrap() async {
        switch mode {
        case .draft(let cur, _):
            provider = cur?.provider ?? ""
            model = cur?.model ?? ""
            effort = cur?.effort ?? ""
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
            for p in ["claude", "codebuddy", "agy", "pi"] {
                guard case .object(let sec) = root[p] else { continue }
                if case .array(let arr) = sec["models"] {
                    catalogModels[p] = arr.compactMap { $0.stringValue }.filter { !$0.isEmpty }
                }
                if case .array(let arr) = sec["efforts"] {
                    catalogEfforts[p] = arr.compactMap { $0.stringValue }.filter { !$0.isEmpty }
                }
                if let hm = sec["handoffModel"]?.stringValue, !hm.isEmpty {
                    catalogHandoffModels[p] = hm
                }
                if case .object(let me) = sec["modelEfforts"] {
                    var map: [String: [String]] = [:]
                    for (mKey, val) in me {
                        if case .array(let arr) = val {
                            map[mKey] = arr.compactMap { $0.stringValue }
                        }
                    }
                    modelEffortsByProvider[p] = map
                }
                if case .object(let mi) = sec["modelInfo"] {
                    var names: [String: String] = [:]
                    for (mKey, val) in mi {
                        if case .object(let infoObj) = val, let dn = infoObj["displayName"]?.stringValue, !dn.isEmpty {
                            names[mKey] = dn
                        }
                    }
                    catalogDisplayNames[p] = names
                }
            }
            if case .object(let cdx) = root["codex"], case .array(let arr) = cdx["models"] {
                var slugs: [String] = []
                var names: [String: String] = [:]
                for item in arr {
                    guard case .object(let mObj) = item, let slug = mObj["slug"]?.stringValue, !slug.isEmpty else { continue }
                    slugs.append(slug)
                    if let dn = mObj["displayName"]?.stringValue, !dn.isEmpty { names[slug] = dn }
                    if case .array(let eArr) = mObj["efforts"] {
                        codexEffortsByModel[slug] = eArr.compactMap { $0.stringValue }
                    }
                }
                catalogModels["codex"] = slugs
                catalogDisplayNames["codex"] = names
                if let hm = cdx["handoffModel"]?.stringValue, !hm.isEmpty {
                    catalogHandoffModels["codex"] = hm
                }
            }
            catalogLoaded = true
        }
    }

    private func applySelection() async {
        guard !saving else { return }
        saving = true
        defer { saving = false }
        errorMsg = nil

        switch mode {
        case .draft(_, let onApplied):
            onApplied(provider.isEmpty ? nil : ActiveEngineSpec(provider: provider, model: model, effort: effort))
            dismiss()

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
