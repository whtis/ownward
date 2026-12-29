import SwiftUI
import UIKit

struct ShareLine: Identifiable, Equatable, Sendable {
    let id: String
    let user: Bool
    let text: String

    static func message(_ msg: DevMsg, index: Int) -> Self? {
        guard msg.role == "user" || msg.role == "assistant" || (msg.role == "system" && msg.name == "role-report") else { return nil }
        return ShareLine(id: String(index), user: msg.role == "user", text: msg.text)
    }

    static func thread(_ thread: AssistantThread) -> [Self] {
        thread.turns.flatMap { turn in
            ([turn.user].compactMap { $0 } + turn.items).compactMap { m -> Self? in
                guard ["user", "assistant"].contains(m.role), m.askUser == nil, !isRealErrorMsg(m) else { return nil }
                return ShareLine(id: m.id, user: m.role == "user", text: m.shift == nil ? m.text : shiftMessageBody(m))
            }
        }
    }

    func safe(codes: Set<String>) -> ShareLine? {
        let body = shareText(user ? UserMessageParser.parse(text).body : text, codes: codes)
        return body.isEmpty ? nil : ShareLine(id: id, user: user, text: body)
    }

    var who: String { user ? tr("我", "Me") : tr("助手", "Assistant") }
}

struct ShareDraft: Identifiable, Sendable {
    let id: String
    let lines: [ShareLine]

    init?(_ all: [ShareLine], origin: ShareLine, selection: String? = nil) {
        let groups = Dictionary(grouping: all, by: \.id)
        guard !origin.id.isEmpty, groups[origin.id] == [origin] else { return nil }
        id = origin.id
        let codes = Set(all.flatMap { shareCodes($0.text) })
        lines = all.filter { !$0.id.isEmpty && groups[$0.id]?.count == 1 }.compactMap { line in
            if let selection {
                guard line.id == origin.id else { return nil }
                let text = shareText(selection, codes: codes)
                return text.isEmpty ? nil : ShareLine(id: line.id, user: line.user, text: text)
            }
            return line.safe(codes: codes)
        }
        guard lines.contains(where: { $0.id == origin.id }) else { return nil }
    }
}

extension EnvironmentValues {
    @Entry var shareSelection: (@MainActor (String) -> Void)?
    @Entry fileprivate var startCard: (@MainActor (ShareLine, String?) -> Void)?
}

extension View {
    func conversationSharing(_ candidates: @escaping () -> [ShareLine]) -> some View {
        modifier(ConversationSharing(candidates: candidates))
    }

    func messageActions(_ text: String, line: ShareLine? = nil, quoteID: String? = nil) -> some View {
        modifier(MessageActions(text: text, line: line, quoteID: quoteID))
    }
}

private struct ConversationSharing: ViewModifier {
    let candidates: () -> [ShareLine]
    @State private var draft: ShareDraft?
    @State private var changed = false
    @State private var preparing: Task<Void, Never>?

    func body(content: Content) -> some View {
        content.environment(\.startCard, { origin, selection in
            guard preparing == nil else { return }
            let all = candidates()
            preparing = Task {
                let snapshot = await Task.detached { ShareDraft(all, origin: origin, selection: selection) }.value
                guard !Task.isCancelled else { return }
                preparing = nil
                draft = snapshot
                changed = snapshot == nil
            }
        })
        .onDisappear { preparing?.cancel(); preparing = nil }
        .sheet(item: $draft) { ConversationPreview(draft: $0) }
        .alert(tr("消息已变化，请重新选择", "Message changed, try again"), isPresented: $changed) {}
    }
}

private struct MessageActions: ViewModifier {
    let text: String
    let line: ShareLine?
    let quoteID: String?
    @Environment(\.quoteMessage) private var quoteMessage
    @Environment(\.startCard) private var startCard
    @State private var copied = false

    private var quoteAction: (@MainActor (String) -> Void)? {
        guard let quoteID, !quoteID.isEmpty, let line, let quoteMessage else { return nil }
        return { quoteMessage(quoteID, line.user ? "user" : "assistant", $0) }
    }

    private var shareAction: (@MainActor (String) -> Void)? {
        guard let line, let startCard else { return nil }
        return { startCard(line, $0) }
    }

    func body(content: Content) -> some View {
        VStack(alignment: line?.user == true ? .trailing : .leading, spacing: 0) {
            content.environment(\.quoteSelection, quoteAction).environment(\.shareSelection, shareAction)
            if !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                HStack(spacing: 14) {
                    Button {
                        UIPasteboard.general.string = text
                        Haptics.selection()
                        copied = true
                    } label: {
                        Label(copied ? tr("已复制", "Copied") : tr("复制", "Copy"), systemImage: copied ? "checkmark" : "doc.on.doc")
                            .frame(minHeight: 44)
                    }
                    .accessibilityLabel(tr("复制整条", "Copy message"))
                    .task(id: copied) {
                        if copied {
                            try? await Task.sleep(for: .seconds(1.5))
                            copied = false
                        }
                    }
                    if let quoteAction {
                        Button { quoteAction(text) } label: {
                            Label(tr("引用", "Quote"), systemImage: "quote.bubble").frame(minHeight: 44)
                        }
                    }
                    if let line, let startCard {
                        Button { startCard(line, nil) } label: {
                            Label(tr("分享", "Share"), systemImage: "square.and.arrow.up").frame(minHeight: 44)
                        }
                    }
                }
                .buttonStyle(.plain).font(.owLabelM).foregroundStyle(OW.textDim)
            }
        }
    }
}

private struct ConversationPreview: View {
    let draft: ShareDraft
    @Environment(\.dismiss) private var dismiss
    @State private var picked: Set<String>
    @State private var edits: [String: String] = [:]
    @State private var editing = false
    @State private var preview: UIImage?

    init(draft: ShareDraft) {
        self.draft = draft
        _picked = State(initialValue: [draft.id])
    }

    private var selected: [ShareLine] {
        let codes = Set(edits.values.flatMap { shareCodes($0) })
        return draft.lines.compactMap { line in
            guard picked.contains(line.id) else { return nil }
            let body = edits[line.id] != nil || !codes.isEmpty
                ? shareText(edits[line.id] ?? line.text, codes: codes) : line.text
            return body.isEmpty ? nil : ShareLine(id: line.id, user: line.user, text: body)
        }
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 12) {
                Text(tr("图片仅在本机生成。已隐藏链接和常见凭据，分享前请检查正文。", "Created on device. Links and common secrets are hidden. Check the text before sharing."))
                    .caption().padding(.horizontal)
                if editing {
                    ScrollViewReader { proxy in
                        List(draft.lines) { line in
                            let checked = picked.contains(line.id)
                            VStack(alignment: .leading) {
                                Button {
                                    if checked { picked.remove(line.id) } else { picked.insert(line.id) }
                                } label: {
                                    HStack {
                                        Image(systemName: checked ? "checkmark.circle.fill" : "circle").foregroundStyle(OW.accent)
                                        Text(line.who).font(.owLabel)
                                        if !checked { Text(verbatim: edits[line.id] ?? line.text).caption().lineLimit(2) }
                                        Spacer()
                                    }.frame(minHeight: 36).contentShape(Rectangle())
                                }.buttonStyle(.plain)
                                if checked {
                                    TextField(line.who, text: Binding(
                                        get: { edits[line.id] ?? line.text },
                                        set: { edits[line.id] = $0 }
                                    ), axis: .vertical).lineLimit(2...8).textFieldStyle(.roundedBorder)
                                }
                            }.id(line.id)
                        }.onAppear { proxy.scrollTo(draft.id, anchor: .center) }
                    }
                } else if let preview {
                    ScrollView {
                        Image(uiImage: preview).resizable().scaledToFit().padding(.horizontal)
                    }
                    ShareLink(item: SharedImage(image: preview), preview: SharePreview("Ownward", image: Image(uiImage: preview))) {
                        Label(tr("系统分享", "Share image"), systemImage: "square.and.arrow.up").frame(maxWidth: .infinity)
                    }.buttonStyle(.borderedProminent).controlSize(.large).padding(.horizontal)
                } else {
                    Text(selected.isEmpty ? tr("请点「调整」选择消息", "Tap Edit to select messages") :
                            tr("图片过长，请点「调整」缩短正文或减少消息", "Image too long. Tap Edit to shorten the text or select fewer messages."))
                        .padding()
                    Spacer()
                }
            }
            .onAppear { if !editing && preview == nil { preview = renderShare(selected) } }
            .background(OW.bg)
            .navigationTitle(editing ? tr("选择消息", "Choose messages") : tr("分享预览", "Share preview"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(tr("取消", "Cancel")) { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(editing ? tr("预览", "Preview") : tr("调整", "Edit")) {
                        preview = editing ? renderShare(selected) : nil
                        editing.toggle()
                    }
                }
            }
        }
    }
}

// 沿用 Web 暖白便签，在分配位图前测量。系统分享与预览持有同一张图。
@MainActor
func renderShare(_ lines: [ShareLine]) -> UIImage? {
    guard !lines.isEmpty, lines.reduce(0, { $0 + $1.text.utf16.count }) <= 12_000 else { return nil }
    let accent = Color(uiColor: UIColor(hex: 0x80613E))
    let rule = Color(uiColor: UIColor(hex: 0xE4DCCF))
    let paper = VStack(alignment: .leading, spacing: 16) {
        ForEach(lines) { line in
            VStack(alignment: .leading, spacing: 8) {
                Text(verbatim: line.who).font(.system(size: 13, weight: .semibold)).foregroundStyle(accent)
                Text(verbatim: line.text).font(.system(size: 15)).lineSpacing(6).foregroundStyle(Color(uiColor: UIColor(hex: 0x5F5044)))
            }
            Rectangle().fill(rule).frame(height: 1)
        }
        Text("Ownward").font(.system(size: 16, weight: .bold, design: .serif)).foregroundStyle(accent)
    }
    .padding(30).frame(width: 390).fixedSize(horizontal: false, vertical: true)
    .background(Color(uiColor: UIColor(hex: 0xFFFCF7)))
    .overlay(Rectangle().strokeBorder(rule).padding(8))
    .overlay(Rectangle().strokeBorder(rule).padding(12))
    let renderer = ImageRenderer(content: paper)
    renderer.scale = 2
    var fits = false
    renderer.render { size, _ in fits = size.height <= 3900 }
    return fits ? renderer.uiImage : nil
}
