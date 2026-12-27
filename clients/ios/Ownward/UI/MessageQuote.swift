import SwiftUI

/// 来源会话只用于本地校验，绝不能替换发送目标。移动端单选区来自一个 UITextView。
struct QuoteDraft: Equatable {
    let scope: String
    let quote: MessageQuote
    let truncated: Bool

    init?(scope: String, messageId: String, role: String, text: String) {
        let body = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !scope.isEmpty, !messageId.isEmpty, role == "assistant" || role == "user", !body.isEmpty else { return nil }
        // 协议按 UTF-16 计数，边界处保留完整字符。
        var units = 0
        let excerpt = body.prefix { character in
            units += character.utf16.count
            return units <= 4000
        }
        guard !excerpt.isEmpty else { return nil }
        self.scope = scope
        quote = MessageQuote(messageId: messageId, role: role, text: String(excerpt))
        truncated = excerpt.endIndex != body.endIndex
    }

    static func isCommand(_ text: String) -> Bool {
        let body = text.trimmingCharacters(in: .whitespacesAndNewlines)
        return body.first == "/" && body.dropFirst().first?.isWhitespace == false
    }

    func allowsReply(_ text: String, in target: String) -> Bool {
        scope == target && !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !Self.isCommand(text)
    }
}

extension EnvironmentValues {
    @Entry var quoteMessage: (@MainActor (_ id: String, _ role: String, _ text: String) -> Void)?
    @Entry var quoteSelection: (@MainActor (String) -> Void)?
}

struct QuotePreview: View {
    let quote: MessageQuote
    var truncated = false
    var cancel: (() -> Void)?

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: "quote.opening").font(.owLabelM).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(quote.role == "user" ? tr("我", "Me") : tr("助手", "Assistant")).font(.owLabelM)
                    if truncated { Text(tr("仅引用开头部分", "Beginning only")).font(.owLabelS) }
                }
                Text(verbatim: quote.text).font(.owBodyS).lineLimit(2)
            }
            if let cancel {
                Spacer(minLength: 0)
                Button(action: cancel) {
                    Image(systemName: "xmark").frame(width: 44, height: 44).contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(tr("取消引用", "Remove quote"))
            }
        }
        .foregroundStyle(OW.textSecondary)
        .padding(.leading, 10).padding(.trailing, cancel == nil ? 10 : 0).padding(.vertical, 6)
        .background(OW.surface2, in: RoundedRectangle(cornerRadius: OWRadius.m))
    }
}
