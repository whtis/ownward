// 主助手页的两张卡（web/src/assistant/AskUserCard.tsx 与 AssistantView.tsx 的 ConsultCard 的手机端）：
// - AskUserCard：主会话派活前一次问清的几道题（askUser）。每题一个标题（header 小标签、多选题标「可多选」）+ 选项按钮
//   （推荐项带「推荐」、一开始就选上，说明一行灰字）；「提交」一次交全部（每题都选了才能点），也可以直接在下面打字回答。
//   提交过（answer）就只读、显示选了什么（没选的题写「没选，按默认」）。选了什么存在 AssistantStore（LazyVStack 滚出屏不丢）。
// - ConsultCard：主助手回答前问了哪些角色（activity）。有在问的就展开；都结束了折成一行「问了 ERP、web-portal」，
//   失败不许折没：折起来那行照样写「n 条失败」（危险色，含没等到）、「n 条超时」。每条点开看问题全文与答复。
// 纯逻辑都在 UI/AskModel.swift / UI/AssistantModel.swift（有单测），这里只画。
import SwiftUI

struct AskUserCard: View {
    let card: AssistantAskUser
    /// 本地选的（没提交前）；提交过以服务端投影的 answer 为准
    let picks: [String: [String]]
    let sending: Bool
    let sent: Bool
    let toggle: (_ q: AskUserQuestion, _ label: String) -> Void
    let submit: () -> Void

    var body: some View {
        let done = card.answer
        // 刚提交、还没轮询到 answer 的那一两秒按本地选的画、键都锁住
        let shown: [String: [String]] = done.map { Dictionary($0.picks.map { ($0.id, $0.labels) }, uniquingKeysWith: { a, _ in a }) } ?? picks
        let locked = done != nil || sent || sending
        VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 6) {
                if let done {
                    Text(tr("已回答", "Answered")).font(.owLabel).foregroundStyle(OW.textDim)
                    Text(TimeFormat.ago(iso: done.ts)).font(.owLabelS).foregroundStyle(OW.textDim)
                } else {
                    Text(tr("开工前需要你定", "Decide before work starts")).font(.owLabel).foregroundStyle(OW.warn)
                }
            }
            ForEach(card.questions, id: \.id) { q in
                let cur = shown[q.id] ?? []
                VStack(alignment: .leading, spacing: 6) {
                    if (q.header ?? "").isEmpty == false || q.multiSelect == true {
                        HStack(spacing: 6) {
                            if let h = q.header, !h.isEmpty {
                                Text(h).font(.owLabelS).foregroundStyle(OW.text)
                                    .padding(.horizontal, 6).padding(.vertical, 2)
                                    .background(OW.surface3, in: Capsule())
                            }
                            if q.multiSelect == true { Text(tr("可多选", "Pick any")).font(.owLabelS).foregroundStyle(OW.textDim) }
                        }
                    }
                    Text(q.question).listBody().foregroundStyle(OW.text).fixedSize(horizontal: false, vertical: true)
                        .accessibilityAddTraits(.isHeader)
                    ForEach(q.options, id: \.label) { o in
                        AskOptionButton(o: o, multi: q.multiSelect == true, on: cur.contains(o.label), locked: locked) { toggle(q, o.label) }
                    }
                    if done != nil && cur.isEmpty { Text(tr("没选，按默认", "No choice, use the default")).caption() }
                }
                .accessibilityElement(children: .contain)
            }
            if done == nil {
                let canSend = !locked && askComplete(card, picks)
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 10) { submitButton(canSend); hint }
                    VStack(alignment: .leading, spacing: 6) { submitButton(canSend); hint }
                }
            }
        }
        .padding(12)
        .background(OW.warn.opacity(done == nil ? 0.08 : 0.0), in: RoundedRectangle(cornerRadius: OWRadius.m))
        .background(OW.surface2, in: RoundedRectangle(cornerRadius: OWRadius.m))
    }

    private func submitButton(_ canSend: Bool) -> some View {
        Button { Haptics.action(); submit() } label: {
            Text(sending ? tr("正在提交…", "Submitting…") : sent ? tr("已提交", "Submitted") : tr("提交", "Submit")).fixedSize()
        }
        .buttonStyle(.borderedProminent).controlSize(.regular).font(.owLabel)
        .disabled(!canSend)
        .accessibilityHint(canSend ? tr("把每题选的一起交给主助手", "Sends all your choices to the assistant")
                           : (sent || sending ? "" : tr("每题都选了才能提交", "Pick an option for every question first")))
    }

    private var hint: some View { Text(tr("也可以在下方输入框补充回答", "Or reply in the message field below")).caption() }
}

/// 会话内结构化提问卡（AskUserQuestion / ask_question，与 Android SessionAskCard / Web AskUserCard 同口径）
struct SessionAskCard: View {
    let card: AssistantAskUser
    let msgs: [DevMsg]
    let askIndex: Int
    let readOnly: Bool
    var onSubmit: ((String) async -> Bool)? = nil
    @State private var picks: [String: [String]]
    @State private var sending = false
    @State private var sent = false

    init(card: AssistantAskUser, msgs: [DevMsg], askIndex: Int, readOnly: Bool, onSubmit: ((String) async -> Bool)? = nil) {
        self.card = card; self.msgs = msgs; self.askIndex = askIndex; self.readOnly = readOnly; self.onSubmit = onSubmit
        _picks = State(initialValue: askInitialPicks(card))
    }

    var body: some View {
        let resolvedAnswer = resolveSessionAskAnswer(card, msgs: msgs, askIndex: askIndex)
        var resolvedCard = card
        if let resolvedAnswer { resolvedCard.answer = resolvedAnswer }
        return AskUserCard(
            card: resolvedCard,
            picks: picks,
            sending: sending,
            sent: sent || readOnly,
            toggle: { q, label in
                guard !readOnly else { return }
                picks[q.id] = askToggle(q, picks[q.id] ?? [], label)
            },
            submit: {
                guard !readOnly, !sending, !sent, let onSubmit else { return }
                let list = askPickList(card, picks)
                let text = askAnswerText(card, list)
                sending = true
                Task {
                    let ok = await onSubmit(text)
                    sending = false
                    if ok { sent = true }
                }
            }
        )
    }
}

private struct AskOptionButton: View {
    let o: AskUserOption
    let multi: Bool
    let on: Bool
    let locked: Bool
    let tap: () -> Void

    private var labelText: some View {
        Text(o.label).font(.owBodyM.weight(.medium)).foregroundStyle(OW.text).fixedSize(horizontal: false, vertical: true)
    }
    private var recBadge: some View {
        Text(tr("推荐", "Recommended")).font(.owLabelS).foregroundStyle(OW.accent).fixedSize()
            .padding(.horizontal, 6).padding(.vertical, 1)
            .background(OW.accent.opacity(0.12), in: Capsule())
    }

    var body: some View {
        let rec = o.recommended == true
        Button { guard !locked else { return }; Haptics.selection(); tap() } label: {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                Image(systemName: multi ? (on ? "checkmark.square.fill" : "square") : (on ? "largecircle.fill.circle" : "circle"))
                    .font(.owBodyM).foregroundStyle(on ? OW.accent : OW.textDim)
                VStack(alignment: .leading, spacing: 2) {
                    // 辅助功能字号下「推荐」放不下就换到选项名下面一行，不把它挤成断字
                    ViewThatFits(in: .horizontal) {
                        HStack(alignment: .firstTextBaseline, spacing: 6) { labelText; if rec { recBadge } }
                        VStack(alignment: .leading, spacing: 2) { labelText; if rec { recBadge } }
                    }
                    if !o.description.isEmpty {
                        Text(o.description).font(.owBodyS).foregroundStyle(OW.textDim).fixedSize(horizontal: false, vertical: true)
                    }
                }
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 10).padding(.vertical, 8)
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)   // 触控目标 ≥ 44pt：整行可点
            .background(on ? OW.accent.opacity(0.10) : OW.surface1, in: RoundedRectangle(cornerRadius: OWRadius.s))
            .overlay(RoundedRectangle(cornerRadius: OWRadius.s).strokeBorder(on ? OW.accent : OW.outlineFaint, lineWidth: on ? 1.5 : 1))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        // 锁住（提交中 / 已答）不用 .disabled：系统会把选中项也一起压灰，只读时看不清选了什么；点了不响应、读屏不当按钮
        .allowsHitTesting(!locked)
        .opacity(locked && !on ? 0.55 : 1)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(rec ? tr("\(o.label)，推荐", "\(o.label), recommended") : o.label)
        .accessibilityValue(o.description)
        .accessibilityAddTraits(on ? .isSelected : [])
        .accessibilityRemoveTraits(locked ? .isButton : [])
        .accessibilityHint(locked ? "" : multi ? tr("可多选，点一下选上或取消", "Multiple choice; tap to select or deselect")
                                               : tr("单选，点一下选它", "Single choice; tap to pick this one"))
    }
}

/// 「简化模式」芯片：长期会话不可用、退回一次性分派（页头一枚，回话上 mode=simple 也标）
struct SimpleModeChip: View {
    var body: some View {
        Text(tr("简化模式", "Simple mode")).font(.owLabelS).foregroundStyle(OW.textDim)
            .padding(.horizontal, 7).padding(.vertical, 2)
            .background(OW.surface3, in: Capsule())
            .accessibilityLabel(tr("简化模式：长期会话不可用，正在用一次性分派", "Simple mode: the long-running session is unavailable, using one-off dispatch"))
    }
}

/// 一问下面的「了解情况」卡；other = 对不上哪一问的那些（「其他了解情况」块，画在对话最末），头上多一个「其他了解情况」
struct ConsultCard: View {
    let list: [AssistantActivity]
    var other = false
    @State private var manual: Bool?

    var body: some View {
        let running = list.contains { $0.state == "running" }
        let open = manual ?? running
        let n = consultTally(list)
        VStack(alignment: .leading, spacing: 8) {
            Button { Haptics.tap(); withOWAnimation(.snappy) { manual = !open } } label: {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Image(systemName: "chevron.right").font(.owLabelS).foregroundStyle(OW.textDim)
                        .rotationEffect(.degrees(open ? 90 : 0))
                    ViewThatFits(in: .horizontal) {
                        HStack(spacing: 6) { headParts(running: running, n: n) }
                        VStack(alignment: .leading, spacing: 2) { headParts(running: running, n: n) }
                    }
                    Spacer(minLength: 0)
                }
                .frame(minHeight: 32)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityElement(children: .combine)
            .accessibilityValue(open ? tr("已展开", "Expanded") : tr("已收起", "Collapsed"))
            .accessibilityHint(open ? tr("点一下收起", "Tap to collapse") : tr("点一下看问了什么、答了什么", "Tap to see what was asked and answered"))
            if open {
                VStack(alignment: .leading, spacing: 10) {
                    ForEach(list) { ConsultRow(a: $0) }
                }
                .padding(.leading, 4)
            }
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(OW.surface2, in: RoundedRectangle(cornerRadius: OWRadius.m))
    }

    @ViewBuilder private func headParts(running: Bool, n: ConsultTally) -> some View {
        if other { Text(tr("其他了解情况", "Other background checks")).font(.owLabelS).foregroundStyle(OW.textDim) }
        Text(running ? tr("正在了解情况", "Checking with roles") : tr("问了 \(joinNames(consultRoles(list)))", "Asked \(joinNames(consultRoles(list)))"))
            .font(.owLabel).foregroundStyle(OW.text)
        if !running && n.bad > 0 { Text(tr("\(n.bad) 条失败", "\(n.bad) failed")).font(.owLabelS).foregroundStyle(OW.danger) }
        if !running && n.timeout > 0 { Text(tr("\(n.timeout) 条超时", "\(n.timeout) timed out")).font(.owLabelS).foregroundStyle(OW.textDim) }
    }
}

/// 一条 consult：角色 · 问题前一子句 · 状态（在问的带秒表）；点开看问题全文与答复（答上了的按 markdown，原因是纯文本）
private struct ConsultRow: View {
    let a: AssistantActivity
    @State private var open = false

    var body: some View {
        let s = consultStatus(a)
        let name = a.roleName.isEmpty ? a.roleId : a.roleName
        let tone: Color = s.tone == .bad ? OW.danger : OW.textDim
        VStack(alignment: .leading, spacing: 6) {
            Button { Haptics.tap(); withOWAnimation(.snappy) { open.toggle() } } label: {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Circle().fill(Color(hexString: roleColor(name))).frame(width: 8, height: 8).accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: 2) {
                        ViewThatFits(in: .horizontal) {
                            HStack(alignment: .firstTextBaseline, spacing: 6) { nameText(name); Spacer(minLength: 4); statusText(s, tone) }
                            VStack(alignment: .leading, spacing: 2) { nameText(name); statusText(s, tone) }
                        }
                        Text(questionHead(a.question)).font(.owBodyS).foregroundStyle(OW.textDim).lineLimit(open ? nil : 2)
                    }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityElement(children: .combine)
            .accessibilityValue(open ? tr("已展开", "Expanded") : tr("已收起", "Collapsed"))
            .accessibilityHint(open ? tr("点一下收起", "Tap to collapse") : tr("点一下看问题全文与答复", "Tap to see the full question and the answer"))
            if open {
                VStack(alignment: .leading, spacing: 6) {
                    SelectableText(tr("问：", "Q: ") + a.question, style: .footnote, plain: true).messageActions(a.question)
                    if let ans = a.answer, !ans.isEmpty {
                        if consultAnswerIsMd(a) { MarkdownText(text: ans).messageActions(ans) } else { SelectableText(ans, style: .footnote, color: tone, plain: true).messageActions(ans) }
                    } else if a.state == "running" {
                        Text(tr("还没答", "No answer yet")).caption()
                    }
                }
                .padding(.leading, 16)
            }
        }
    }

    private func nameText(_ name: String) -> some View { Text(name).font(.owLabel).foregroundStyle(OW.text) }

    @ViewBuilder private func statusText(_ s: ConsultStatus, _ tone: Color) -> some View {
        if a.state == "running" {
            // 秒表：只有在问的那几行每秒刷新
            TimelineView(.periodic(from: .now, by: 1)) { ctx in
                Text(s.label + " · " + elapsedText(consultElapsed(a, now: ctx.date.timeIntervalSince1970 * 1000)))
                    .font(.owLabelS).monospacedDigit().foregroundStyle(tone)
            }
        } else {
            Text(s.label).font(.owLabelS).foregroundStyle(tone)
        }
    }
}
