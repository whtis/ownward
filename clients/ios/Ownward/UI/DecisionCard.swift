// 会话里的审批 / 提问卡（V3：pending[] 带 decisionId / policy / rememberLimit / question / options）。
// 逻辑全在 DecisionModel.swift：「记住」能放多宽由 rememberOptions(rememberLimit) 定，禁用的项写明原因；
// 提交后的状态由 nextPhase 推（409 已收敛 = 「已在别处处理」，灰着，不当错误）。android 是 ui/DecisionCard.kt。
import SwiftUI

struct DecisionCardView: View {
    let perm: PendingPerm
    let phase: CardPhase
    let onSubmit: (_ choice: String, _ answer: String, _ remember: String) -> Void

    @State private var remember = ""
    @State private var reason = ""
    @State private var picked: [String] = []
    @State private var freeText = ""
    @State private var selectedOption = ""

    @Environment(\.dynamicTypeSize) private var typeSize
    private var kind: String { pendingKind(perm) }
    private var busy: Bool { if case .submitting = phase { return true } else { return false } }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                StatusDot(color: OW.warn).accessibilityHidden(true)
                Text(kind == "question" ? tr("agent 在问你", "The agent is asking you")
                     : kind == "signoff" ? tr("需要你拍板", "Needs your sign-off")
                     : tr("要你批准：", "Needs your approval: ") + perm.toolName).font(.owLabel).foregroundStyle(OW.warn)
                if kind == "question", questionOf(perm).multiSelect { Text(tr("可多选", "Multiple choice")).caption() }
            }
            let why = policyWhy(perm)
            if !why.isEmpty { Text(tr("为什么问你：", "Why you're asked: ") + why).font(.owBodyS).foregroundStyle(OW.warn) }
            switch phase {
            case let .settled(choice, by, _, via, answer):
                Text(kind == "question" ? questionOf(perm).question : kind == "signoff" ? signoffOf(perm).title : perm.brief).listBody().lineLimit(3)
                let base = settledText(choice: choice, by: by, via: via, age: by == "you" ? tr("刚刚", "just now") : "")
                let suffix = (choice != "allow" && !(answer ?? "").isEmpty) ? " · \(answer!)" : ""
                Text(base + suffix)
                    .font(.owBodyS).foregroundStyle(by == "you" ? OW.success : OW.textDim)
            default:
                if kind == "question" { questionBody }
                else if kind == "signoff" { signoffBody }
                else { toolBody }
                if case let .error(msg) = phase { Text(msg).font(.owBodyS).foregroundStyle(OW.danger) }
            }
        }
        .padding(12)
        .background(OW.surface2, in: RoundedRectangle(cornerRadius: OWRadius.l))
        .padding(.horizontal, 12).padding(.vertical, 4)
        .disabled(busy)
    }

    private var toolBody: some View {
        let body = perm.input?["command"]?.stringValue ?? {
            if let r = perm.brief.range(of: ": ") { return String(perm.brief[r.upperBound...]) }
            return perm.brief
        }()
        let opts = rememberOptions(perm.rememberLimit)
        return VStack(alignment: .leading, spacing: 8) {
            Text(body).font(.owMono).textSelection(.enabled).lineLimit(typeSize.isAccessibilitySize ? 16 : 8)
            VStack(alignment: .leading, spacing: 0) {
                ForEach(opts, id: \.value) { o in
                    Button {
                        Haptics.selection(); remember = o.value
                    } label: {
                        HStack(spacing: 6) {
                            Image(systemName: remember == o.value ? "largecircle.fill.circle" : "circle")
                            Text(o.label).fixedSize(horizontal: false, vertical: true)
                            Spacer(minLength: 0)
                        }
                        .font(.owBodyS)
                        .foregroundStyle(o.disabled ? OW.textDim.opacity(0.5) : OW.text)
                        .frame(minHeight: 44)                 // 触控目标 ≥ 44pt：整行可点
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(o.disabled)
                    .accessibilityAddTraits(remember == o.value ? .isSelected : [])
                    .accessibilityHint(o.disabled ? (o.why ?? "") : "")
                }
                // 禁用的项为什么禁用：说一次（几项的原因相同）
                if let why = opts.first(where: { $0.disabled && $0.why != nil })?.why { Text(why).caption().accessibilityHidden(true) }
                if !remember.isEmpty, let r = perm.remember { Text(tr("记住的是", "Remembers ") + r.scopeText).caption() }
            }
            .accessibilityElement(children: .contain)
            .accessibilityLabel(tr("记住多久", "Remember for"))
            TextField(tr("拒绝理由（可选，会告诉 agent）", "Reason for denying (optional, sent to the agent)"), text: $reason).font(.owBodyS).textFieldStyle(.roundedBorder)
            // 窄屏 / 辅助功能字号：两颗按钮横排放不下就竖排，不裁字
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 8) { allowButton(opts); denyButton }
                VStack(alignment: .leading, spacing: 8) { allowButton(opts); denyButton }
            }
            .font(.owLabel)
        }
    }

    private func allowButton(_ opts: [RememberOption]) -> some View {
        Button { Haptics.action(); onSubmit("allow", "", remember) } label: {
            Text(busy ? tr("提交中…", "Submitting…") : tr("允许", "Allow")).fixedSize()
        }
        .buttonStyle(.borderedProminent).tint(OW.success).controlSize(.large)
        .accessibilityHint(allowAccessibilityHint(remember: remember, options: opts))
    }

    private var denyButton: some View {
        Button { Haptics.warning(); onSubmit("deny", reason, "") } label: { Text(tr("拒绝", "Deny")).fixedSize() }
            .buttonStyle(.bordered).tint(OW.danger).controlSize(.large)
            .accessibilityHint(denyAccessibilityHint(reason: reason))
    }

    private var signoffBody: some View {
        let s = signoffOf(perm)
        let activeOption = s.options.contains { $0.label == selectedOption } ? selectedOption : ""
        return VStack(alignment: .leading, spacing: 8) {
            Text(s.title).listBody().fontWeight(.semibold).fixedSize(horizontal: false, vertical: true)
            if !s.summary.isEmpty {
                Text(s.summary).font(.owBodyS).foregroundStyle(OW.textDim).textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if !s.options.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(s.options, id: \.self) { opt in
                        let on = activeOption == opt.label
                        Button {
                            Haptics.selection()
                            selectedOption = opt.label
                        } label: {
                            HStack(alignment: .firstTextBaseline, spacing: 10) {
                                Image(systemName: on ? "largecircle.fill.circle" : "circle")
                                    .font(.owBodyM).foregroundStyle(on ? OW.accent : OW.textDim)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(opt.label).listBody().foregroundStyle(on ? OW.accent : OW.text)
                                        .fixedSize(horizontal: false, vertical: true)
                                    if !opt.description.isEmpty {
                                        Text(opt.description).caption().fixedSize(horizontal: false, vertical: true)
                                    }
                                }
                                Spacer(minLength: 0)
                            }
                            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                            .padding(.horizontal, 10).padding(.vertical, 6)
                            .background(on ? OW.accent.opacity(0.14) : OW.surface1, in: RoundedRectangle(cornerRadius: OWRadius.m))
                            .overlay(
                                RoundedRectangle(cornerRadius: OWRadius.m)
                                    .stroke(on ? OW.accent.opacity(0.6) : OW.textDim.opacity(0.18), lineWidth: 1)
                            )
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityElement(children: .combine)
                        .accessibilityAddTraits(on ? .isSelected : [])
                        .accessibilityHint(tr("选中此选项，再点「确认提交」", "Selects this option; then tap “Submit choice”"))
                    }
                }
                .accessibilityElement(children: .contain)
                .accessibilityLabel(tr("拍板选项", "Sign-off options"))
            }
            if signoffNeedsConfirm(gate: s.gate, option: activeOption, options: s.options), let msg = signoffConfirmMessage(s.gate) {
                Text(msg).font(.owBodyS).foregroundStyle(OW.warn).fixedSize(horizontal: false, vertical: true)
            }
            Text(tr("拍板没有「记住」：每次都要你亲手选", "Sign-offs cannot be remembered; choose each time")).caption()
            TextField(tr("搁置理由（可选，会告诉 agent）", "Reason for shelving (optional, sent to the agent)"), text: $reason)
                .font(.owBodyS).textFieldStyle(.roundedBorder)
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 8) { signoffSubmitButton(activeOption); signoffShelveButton }
                VStack(alignment: .leading, spacing: 8) { signoffSubmitButton(activeOption); signoffShelveButton }
            }
            .font(.owLabel)
        }
    }

    private func signoffSubmitButton(_ selected: String) -> some View {
        Button {
            guard !selected.isEmpty else { return }
            Haptics.action()
            onSubmit("answer", selected, "")
        } label: {
            Text(busy ? tr("提交中…", "Submitting…") : tr("确认提交", "Submit choice")).fixedSize()
        }
        .buttonStyle(.borderedProminent).tint(OW.success).controlSize(.large)
        .disabled(selected.isEmpty)
        .accessibilityHint(signoffSubmitAccessibilityHint(selected: selected))
    }

    private var signoffShelveButton: some View {
        Button { Haptics.warning(); onSubmit("deny", reason, "") } label: {
            Text(tr("搁置", "Shelve")).fixedSize()
        }
        .buttonStyle(.bordered).tint(OW.danger).controlSize(.large)
        .accessibilityHint(signoffShelveAccessibilityHint(reason: reason))
    }

    private var questionBody: some View {
        let q = questionOf(perm)
        return VStack(alignment: .leading, spacing: 6) {
            Text(q.question).listBody()
            ForEach(q.options, id: \.self) { opt in
                let on = picked.contains(opt.label)
                Button {
                    Haptics.selection()
                    if q.multiSelect {
                        if on { picked.removeAll { $0 == opt.label } } else { picked.append(opt.label) }
                    } else { onSubmit("answer", opt.label, "") }
                } label: {
                    VStack(alignment: .leading, spacing: 2) {
                        Text((q.multiSelect ? (on ? "☑ " : "☐ ") : "") + opt.label).listBody().foregroundStyle(on ? OW.accent : OW.text)
                            .accessibilityLabel(opt.label)
                        if !opt.description.isEmpty { Text(opt.description).caption() }
                    }
                    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                    .padding(.horizontal, 10).padding(.vertical, 4)
                    .background(on ? OW.accent.opacity(0.18) : OW.surface1, in: RoundedRectangle(cornerRadius: OWRadius.m))
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityElement(children: .combine)
                .accessibilityAddTraits(on ? .isSelected : [])
                .accessibilityHint(q.multiSelect ? tr("勾选，再点「确认所选」一起提交", "Toggles it; then tap “Confirm selection”") : tr("用这个选项回答", "Answers with this option"))
            }
            if q.multiSelect, !q.options.isEmpty {
                Button(tr("确认所选", "Confirm selection") + (picked.isEmpty ? "" : " (\(String(picked.count)))")) { Haptics.action(); onSubmit("answer", multiAnswer(picked), "") }
                    .buttonStyle(.borderedProminent)
                    .disabled(picked.isEmpty)
            }
            HStack {
                TextField(tr("自己写回答…", "Write your own answer…"), text: $freeText).font(.owBodyS).textFieldStyle(.roundedBorder)
                Button(tr("回答", "Answer")) {
                    let t = freeText.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !t.isEmpty { Haptics.action(); onSubmit("answer", t, "") }
                }
                .font(.owLabel).frame(minHeight: 44)
                .disabled(freeText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
            // 跳过 = deny（自写的话作为理由回给 agent）
            Button(tr("跳过", "Skip")) { Haptics.tap(); onSubmit("deny", freeText, "") }.font(.owLabel).buttonStyle(.borderless)
                .frame(minHeight: 44)
                .accessibilityHint(tr("不回答，agent 会收到拒绝", "Skips the question; the agent gets a denial"))
        }
    }
}
