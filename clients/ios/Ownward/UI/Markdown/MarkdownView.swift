import SwiftUI
import UIKit

extension EnvironmentValues {
    @Entry var libraryBase: String = ""
}

// SwiftUI Text 在手机上只提供整段复制。让 UITextView 负责原生选区、放大镜与链接交互，滚动仍交给会话。
struct SelectableText: UIViewRepresentable {
    let text: String
    var style: UIFont.TextStyle = .callout
    var color: Color = OW.text
    var bold = false
    var plain = false
    var code = false
    var cursor = false
    var limit: Int?
    @Environment(\.libraryBase) private var base
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.quoteSelection) private var quoteSelection
    @Environment(\.shareSelection) private var shareSelection

    init(_ text: String, style: UIFont.TextStyle = .callout, color: Color = OW.text, bold: Bool = false,
         plain: Bool = false, code: Bool = false, cursor: Bool = false, limit: Int? = nil) {
        self.text = text
        self.style = style
        self.color = color
        self.bold = bold
        self.plain = plain
        self.code = code
        self.cursor = cursor
        self.limit = limit
    }

    @MainActor final class Coordinator: NSObject, UITextViewDelegate {
        var quote: (@MainActor (String) -> Void)?
        var share: (@MainActor (String) -> Void)?

        func textView(_ textView: UITextView, editMenuForTextInRanges ranges: [NSValue],
                      suggestedActions: [UIMenuElement]) -> UIMenu? {
            guard quote != nil || share != nil, ranges.count == 1, let range = Range(ranges[0].rangeValue, in: textView.text) else { return nil }
            let selected = String(textView.text[range])
            guard !selected.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
            var actions: [UIMenuElement] = []
            if let quote {
                actions.append(UIAction(title: tr("引用回复", "Quote reply"), image: UIImage(systemName: "quote.bubble")) { _ in
                    quote(selected)
                })
            }
            if let share {
                actions.append(UIAction(title: tr("分享所选", "Share selection"), image: UIImage(systemName: "square.and.arrow.up")) { _ in
                    share(selected)
                })
            }
            return UIMenu(children: actions + suggestedActions)
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> UITextView {
        let v = UITextView()
        v.delegate = context.coordinator
        v.backgroundColor = .clear
        v.isEditable = false
        v.isSelectable = true
        v.isScrollEnabled = false
        v.textContainerInset = .zero
        v.textContainer.lineFragmentPadding = 0
        v.linkTextAttributes = [.foregroundColor: UIColor(OW.accent), .underlineStyle: NSUnderlineStyle.single.rawValue]
        v.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        return v
    }

    func updateUIView(_ v: UITextView, context: Context) {
        _ = typeSize
        context.coordinator.quote = quoteSelection
        context.coordinator.share = shareSelection
        v.textContainer.maximumNumberOfLines = limit ?? 0
        v.textContainer.lineBreakMode = limit == nil ? .byWordWrapping : .byTruncatingTail
        let font = UIFont.preferredFont(forTextStyle: style, compatibleWith: v.traitCollection)
        let mono = UIFont.monospacedSystemFont(ofSize: UIFont.preferredFont(forTextStyle: .footnote, compatibleWith: v.traitCollection).pointSize, weight: .regular)
        let paragraph = NSMutableParagraphStyle()
        paragraph.lineSpacing = style == .callout ? 5 : 2
        let out = NSMutableAttributedString()
        func add(_ value: String, strong: Bool = false, italic: Bool = false, literal: Bool = false, target: String? = nil) {
            var traits = font.fontDescriptor.symbolicTraits
            if strong || bold { traits.insert(.traitBold) }
            if italic { traits.insert(.traitItalic) }
            let descriptor = font.fontDescriptor.withSymbolicTraits(traits) ?? font.fontDescriptor
            var attrs: [NSAttributedString.Key: Any] = [
                .font: literal ? mono : UIFont(descriptor: descriptor, size: font.pointSize),
                .foregroundColor: UIColor(color), .paragraphStyle: paragraph
            ]
            if literal && !code { attrs[.backgroundColor] = UIColor(OW.surface3) }
            if let target, let url = URL(string: libraryURL(target, base: base)),
               ["http", "https"].contains(url.scheme?.lowercased() ?? ""), url.host != nil { attrs[.link] = url }
            out.append(NSAttributedString(string: value, attributes: attrs))
        }
        for run in code ? [.code(text)] : InlineCache.runs(text, plain: plain) {
            switch run {
            case .text(let t): add(t)
            case .bold(let t): add(t, strong: true)
            case .italic(let t): add(t, italic: true)
            case .code(let t): add(t, literal: true)
            case .link(let t, let url, let strong, let italic): add(t, strong: strong, italic: italic, target: url)
            }
        }
        if cursor { add(" ●") }
        // 轮询重绘时不重置用户正在拖动的选区。
        if !out.isEqual(to: v.attributedText) { v.attributedText = out }
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: UITextView, context: Context) -> CGSize? {
        let width = proposal.width ?? 100_000
        guard width > 0 else { return .zero }
        let size = uiView.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude))
        let natural = ceil(uiView.attributedText.size().width) + 1
        return CGSize(width: min(width, natural), height: ceil(size.height))
    }
}

@MainActor
private enum InlineCache {
    static var cache: [String: [InlineRun]] = [:]
    static func runs(_ text: String, plain: Bool) -> [InlineRun] {
        let key = (plain ? "p" : "m") + text
        if let hit = cache[key] { return hit }
        if cache.count > 600 { cache.removeAll(keepingCapacity: true) }
        let runs = MarkdownParser.inlineRuns(text, plain: plain)
        cache[key] = runs
        return runs
    }
}

@MainActor
enum MarkdownBlockCache {
    private static var cache: [String: [MdBlock]] = [:]

    static func blocks(_ text: String) -> [MdBlock] {
        if let hit = cache[text] { return hit }
        let built = MarkdownParser.blocks(text)
        if cache.count > 400 { cache.removeAll(keepingCapacity: true) }
        cache[text] = built
        return built
    }
}

struct MarkdownText: View {
    let text: String
    var body: some View {
        MarkdownBlocks(blocks: MarkdownBlockCache.blocks(text))
    }
}

/// 块列表；trailingCursor=true 时在最后一个文本块末尾追加 ChatGPT 式圆点光标
struct MarkdownBlocks: View {
    let blocks: [MdBlock]
    var trailingCursor = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(blocks.enumerated()), id: \.offset) { idx, block in
                if idx > 0 {
                    // 间距分级：标题前 16 拉开小节，标题后 6 贴住正文，其余 10
                    let prev = blocks[idx - 1]
                    Spacer(minLength: 0).frame(height: block.isHeading ? 16 : (prev.isHeading ? 6 : 10))
                }
                blockView(block, cursor: trailingCursor && idx == blocks.count - 1)
            }
            if trailingCursor && (blocks.isEmpty || !blocks[blocks.count - 1].takesCursor) {
                Cursor()
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder
    private func blockView(_ block: MdBlock, cursor: Bool) -> some View {
        switch block {
        case .heading(let level, let text):
            SelectableText(text, style: level == 1 ? .title3 : (level == 2 ? .headline : .subheadline), bold: true, cursor: cursor)
        case .paragraph(let text):
            SelectableText(text, cursor: cursor)
        case .code(let lang, let code):
            CodeBlock(lang: lang, code: code)
        case .quote(let lines):
            HStack(alignment: .top, spacing: 10) {
                RoundedRectangle(cornerRadius: 1.5).fill(OW.outline).frame(width: 3)
                SelectableText(lines.joined(separator: "\n"), color: OW.textDim, cursor: cursor)
            }
            .fixedSize(horizontal: false, vertical: true)
            .padding(.vertical, 2)
        case .list(let items, let ordered):
            VStack(alignment: .leading, spacing: 4) {
                ForEach(Array(items.enumerated()), id: \.offset) { n, item in
                    HStack(alignment: .firstTextBaseline, spacing: 0) {
                        Text(ordered ? "\(n + 1). " : "•  ").messageBody().foregroundStyle(OW.textDim)
                        SelectableText(item, cursor: cursor && n == items.count - 1)
                    }
                }
            }
        case .table(let header, let rows):
            MdTable(header: header, rows: rows)
        case .rule:
            Rectangle().fill(OW.outlineFaint).frame(height: 1).padding(.vertical, 4)
        }
    }


}

private extension MdBlock {
    var isHeading: Bool { if case .heading = self { return true } else { return false } }
    var takesCursor: Bool {
        switch self { case .heading, .paragraph, .quote, .list: return true; default: return false }
    }
}

/// 独立光标（内容为空或最后一块是代码/表格时）
struct Cursor: View {
    var body: some View {
        Circle().fill(OW.textDim).frame(width: 9, height: 9).padding(.top, 8)
    }
}

/// 代码块：语言 header + 一键复制，等宽 13/19，横向滚动
struct CodeBlock: View {
    let lang: String
    let code: String
    @State private var copied = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text(lang.isEmpty ? "code" : lang).font(.system(size: 12, design: .monospaced)).foregroundStyle(OW.textDim)
                Spacer()
                Button {
                    UIPasteboard.general.string = code
                    Haptics.selection()
                    withOWAnimation(.snappy) { copied = true }
                    Task { try? await Task.sleep(for: .seconds(1.5)); withAnimation { copied = false } }
                } label: {
                    Image(systemName: copied ? "checkmark" : "doc.on.doc")
                        .font(.system(size: 13, weight: .medium))
                        .foregroundStyle(copied ? OW.success : OW.textDim)
                        .contentTransition(.symbolEffect(.replace))
                        .frame(width: 32, height: 32)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(tr("复制代码", "Copy code"))
            }
            .padding(.leading, 12)
            .frame(height: 32)
            .background(OW.surface3)
            ScrollView(.horizontal, showsIndicators: false) {
                SelectableText(code, style: .footnote, code: true).padding(12)
            }
        }
        .background(OW.surface1)
        .clipShape(RoundedRectangle(cornerRadius: OWRadius.m))
    }
}

/// 表格：等分列宽 + hairline 分隔；agent 输出里表格是高频内容
struct MdTable: View {
    let header: [String]
    let rows: [[String]]

    var body: some View {
        let cols = max(header.count, 1)
        VStack(spacing: 0) {
            HStack(alignment: .top, spacing: 6) {
                ForEach(0..<cols, id: \.self) { c in
                    SelectableText(c < header.count ? header[c] : "", style: .footnote, bold: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
            .padding(.horizontal, 10).padding(.vertical, 8)
            .background(OW.surface2)
            ForEach(Array(rows.enumerated()), id: \.offset) { _, row in
                Rectangle().fill(OW.outlineFaint).frame(height: 1)
                HStack(alignment: .top, spacing: 6) {
                    ForEach(0..<cols, id: \.self) { c in
                        SelectableText(c < row.count ? row[c] : "", style: .footnote)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
                .padding(.horizontal, 10).padding(.vertical, 8)
            }
        }
        .clipShape(RoundedRectangle(cornerRadius: 10))
        .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(OW.outlineFaint, lineWidth: 1))
    }
}
