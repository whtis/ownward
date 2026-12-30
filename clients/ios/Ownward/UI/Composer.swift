// 一体化 composer（ChatGPT 式玻璃 pill：附件/输入/主动作一个容器，主动作原位 morph）。
// busy：不可中断的忙碌（chat 流式/发送落盘中）→ 主动作转圈
// running + onInterrupt：任务运行中且无草稿 → 主动作为 Stop；一旦输入内容切回 Send（排队发送）
import SwiftUI
import PhotosUI

struct PendingImage: Identifiable, Equatable {
    let id = UUID()
    let thumbnail: UIImage
    let payload: OutImage
    static func == (a: PendingImage, b: PendingImage) -> Bool { a.id == b.id }
}

struct ComposerBar: View {
    @Binding var text: String
    @Binding var pendingImages: [PendingImage]
    @Binding var pickerItems: [PhotosPickerItem]
    var canSend: Bool
    var busy: Bool
    var sendBlocked = false
    var running = false
    /// agent 忙时已发出、等本轮结束的消息
    var queued: [QueuedView] = []
    /// 撤回其中一条（服务端按 id 撤，撤不到会报错）
    var onCancelQueued: ((QueuedView) -> Void)? = nil
    var controlHint: String? = nil
    /// 提示旁的动作（如「接管输入」）：label + onTap
    var controlAction: (label: String, action: () -> Void)? = nil
    /// 斜杠命令补全表；nil = 这个输入框不开补全（非 claude 引擎 / AI 对话）
    var commands: [String]? = nil
    var quote: QuoteDraft?
    var onCancelQuote: (() -> Void)?
    var placeholder = tr("发消息…", "Message…")
    var onSend: () -> Void
    var onInterrupt: (() -> Void)? = nil
    var pendingUploads: [AssistantUpload] = []
    var uploadingCount: Int = 0
    var onRemoveUpload: ((String) -> Void)? = nil
    var onPickFiles: (() -> Void)? = nil
    @FocusState.Binding var focused: Bool
    @State private var viewer: ImageViewerRequest?   // 点还没发出去的附件全屏看
    @State private var showPhotosPicker = false

    private enum Mode { case busy, stop, send }

    private var hasDraft: Bool {
        !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !pendingImages.isEmpty || !pendingUploads.isEmpty
    }
    private var sendEnabled: Bool {
        canSend && !sendBlocked && uploadingCount == 0 && hasDraft && (quote.map { $0.allowsReply(text, in: $0.scope) } ?? true)
    }
    private var mode: Mode {
        if busy { return .busy }
        if running, onInterrupt != nil, !sendEnabled, quote == nil { return .stop }
        return .send
    }

    /// 命中的斜杠命令；只在「整条输入就是一个 / 开头的词」时非空（规则见 Slash.swift）
    private var slashItems: [SlashCmd] {
        canSend && quote == nil ? Slash.matches(input: text, commands: commands) : []
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let controlHint {
                HStack {
                    Text(controlHint).font(.owLabelM).foregroundStyle(OW.warn)
                    Spacer(minLength: 8)
                    if let controlAction {
                        Button(controlAction.label) { Haptics.action(); controlAction.action() }
                            .font(.owLabel)
                    }
                }
                .padding(.leading, 12).padding(.trailing, 4)
            }
            QueuedStrip(queued: queued, onCancel: onCancelQueued)
            if let quote {
                QuotePreview(quote: quote.quote, truncated: quote.truncated, cancel: onCancelQuote)
                    .disabled(busy)
                if QuoteDraft.isCommand(text) {
                    Text(tr("发送命令前请取消引用", "Remove the quote before sending a command")).caption()
                }
            }
            if !slashItems.isEmpty { slashMenu(slashItems) }
            if !pendingUploads.isEmpty || uploadingCount > 0 { uploadChips }
            if !pendingImages.isEmpty { thumbs }
            HStack(alignment: .bottom, spacing: 4) {
                if let onPickFiles {
                    Menu {
                        Button {
                            Haptics.tap()
                            showPhotosPicker = true
                        } label: {
                            Label(tr("选择图片", "Choose photos"), systemImage: "photo.on.rectangle")
                        }
                        Button {
                            Haptics.tap()
                            onPickFiles()
                        } label: {
                            Label(tr("选择文件", "Choose files"), systemImage: "doc")
                        }
                    } label: {
                        Image(systemName: "plus")
                            .font(.system(size: 19, weight: .medium))
                            .foregroundStyle(canSend ? OW.textDim : OW.outline)
                            .frame(width: 44, height: 44)
                            .contentShape(Circle())
                    }
                    .disabled(!canSend)
                    .accessibilityLabel(tr("添加附件", "Add attachment"))
                    .photosPicker(isPresented: $showPhotosPicker, selection: $pickerItems, maxSelectionCount: ImageEncoder.maxImages, matching: .images)
                } else {
                    PhotosPicker(selection: $pickerItems, maxSelectionCount: ImageEncoder.maxImages, matching: .images) {
                        Image(systemName: "plus")
                            .font(.system(size: 19, weight: .medium))
                            .foregroundStyle(canSend ? OW.textDim : OW.outline)
                            .frame(width: 44, height: 44)
                            .contentShape(Circle())
                    }
                    .disabled(!canSend)
                    .accessibilityLabel(tr("添加图片", "Add image"))
                }

                TextField(canSend ? placeholder : tr("无法输入", "Input unavailable"), text: $text, axis: .vertical)
                    .lineLimit(1...6)
                    .font(.owBody)
                    .tint(OW.accent)
                    .focused($focused)
                    .disabled(!canSend)
                    .padding(.vertical, 9)
                    .padding(.horizontal, 4)
                    .submitLabel(.return)

                actionButton
            }
            .padding(6)
            .glassEffect(.regular.interactive(), in: RoundedRectangle(cornerRadius: 26, style: .continuous))
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
    }

    /// 斜杠命令补全：浮在输入框正上方（键盘挡不到），点一条就把整条输入换成 "/name " 并保持焦点，
    /// 光标落在末尾直接写参数。超过一屏就滚，最多 40 条（Slash.matches 截断）。
    private func slashMenu(_ items: [SlashCmd]) -> some View {
        ScrollView {
            VStack(spacing: 0) {
                ForEach(items) { cmd in
                    Button {
                        Haptics.selection()
                        text = Slash.accept(cmd)
                        focused = true
                    } label: {
                        HStack(spacing: 10) {
                            Text("/\(cmd.name)").font(.owMono).foregroundStyle(OW.text)
                            if !cmd.desc.isEmpty {
                                Text(cmd.desc).font(.owBodyS).foregroundStyle(OW.textDim).lineLimit(1)
                            }
                            Spacer(minLength: 0)
                        }
                        .padding(.horizontal, 14).padding(.vertical, 9)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
            }
        }
        .frame(maxHeight: 200)
        .scrollBounceBehavior(.basedOnSize)
        .glassEffect(.regular, in: RoundedRectangle(cornerRadius: OWRadius.l, style: .continuous))
        .transition(.opacity.combined(with: .move(edge: .bottom)))
        .owAnimation(.snappy(duration: 0.18), value: items)
    }

    private var uploadChips: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                ForEach(pendingUploads) { file in
                    HStack(spacing: 4) {
                        Image(systemName: "paperclip").font(.system(size: 11)).foregroundStyle(OW.textDim)
                        Text("\(file.name) · \(UploadLimits.formatBytes(file.bytes))")
                            .font(.owLabelS).foregroundStyle(OW.text).lineLimit(1)
                        if let onRemoveUpload {
                            Button {
                                Haptics.selection()
                                onRemoveUpload(file.name)
                            } label: {
                                Image(systemName: "xmark").font(.system(size: 10, weight: .semibold)).foregroundStyle(OW.textDim)
                                    .frame(width: 22, height: 22).contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel(tr("移除附件", "Remove file"))
                        }
                    }
                    .padding(.leading, 10).padding(.trailing, 4).padding(.vertical, 4)
                    .background(OW.surface2, in: RoundedRectangle(cornerRadius: OWRadius.m, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: OWRadius.m, style: .continuous).strokeBorder(OW.outlineFaint, lineWidth: 1))
                }
                if uploadingCount > 0 {
                    HStack(spacing: 6) {
                        ProgressView().controlSize(.mini)
                        Text(tr("上传中…", "Uploading…")).font(.owLabelS).foregroundStyle(OW.textDim)
                    }
                    .padding(.horizontal, 10).padding(.vertical, 6)
                    .background(OW.surface2, in: RoundedRectangle(cornerRadius: OWRadius.m, style: .continuous))
                }
            }
            .padding(.leading, 8)
        }
    }

    private var thumbs: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(Array(pendingImages.enumerated()), id: \.element.id) { i, img in
                    Button {
                        presentOW { viewer = ImageViewerRequest(items: pendingImages.map(ImageViewerItem.pending), start: i) }
                    } label: {
                        Image(uiImage: img.thumbnail)
                            .resizable().scaledToFill()
                            .frame(width: 64, height: 64)
                            .clipShape(RoundedRectangle(cornerRadius: OWRadius.m))
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(imageThumbLabel(index: i, count: pendingImages.count))
                    .overlay(alignment: .topTrailing) {
                        Button {
                            Haptics.selection()
                            withOWAnimation(.snappy) { pendingImages.removeAll { $0.id == img.id } }
                        } label: {
                            Image(systemName: "xmark.circle.fill")
                                .font(.system(size: 18))
                                .symbolRenderingMode(.palette)
                                .foregroundStyle(.white, .black.opacity(0.6))
                        }
                        .buttonStyle(.plain)
                        .offset(x: 5, y: -5)
                        .accessibilityLabel(tr("移除图片", "Remove image"))
                    }
                }
            }
            .padding(.leading, 8).padding(.top, 6)
        }
        .imageViewer($viewer, client: nil)
    }

    private var circleColor: Color {
        switch mode {
        case .busy: OW.surface3
        case .stop: OW.danger
        case .send: sendEnabled ? OW.accent : OW.surface3
        }
    }

    private var actionButton: some View {
        Button {
            switch mode {
            case .busy: break
            case .stop: Haptics.action(); onInterrupt?()
            case .send: Haptics.action(); onSend()
            }
        } label: {
            ZStack {
                Circle().fill(circleColor)
                switch mode {
                case .busy:
                    ProgressView().controlSize(.small).tint(OW.textDim)
                case .stop:
                    Image(systemName: "stop.fill").font(.system(size: 15, weight: .bold)).foregroundStyle(OW.bg)
                case .send:
                    Image(systemName: "arrow.up").font(.system(size: 18, weight: .bold))
                        .foregroundStyle(sendEnabled ? OW.onAccent : OW.textDim)
                }
            }
            .frame(width: 44, height: 44)
            .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .keyboardShortcut(.return, modifiers: .command)   // 外接键盘 ⌘↩ 发送（ChatGPT 同款）
        .disabled(mode == .send && !sendEnabled)
        .owAnimation(.snappy(duration: 0.22), value: mode)
        .owAnimation(.snappy(duration: 0.22), value: sendEnabled)
        .accessibilityLabel(mode == .stop ? tr("中断", "Stop") : tr("发送", "Send"))
    }
}
