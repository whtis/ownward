// 点图全屏看：黑底 fullScreenCover，双指 1×–5×、双击 1× ↔ 2.5×（以点击处为中心）、放大后拖动平移（不出边界）、
// 多张左右翻页（放大时滑动给平移、不翻页）、1× 下滑关闭（跟手 + 淡出）、右上 × 关闭、顶部「2 / 5」、分享（可存相册）。
// 几何全在 ImageZoom.swift（有单测）；这里只接手势和画。
// 翻页用横向分页 ScrollView 而不是 TabView(.page)：放大时要能确定地关掉翻页（scrollDisabled），TabView 没有这个开关。
import SwiftUI
import UIKit
import UniformTypeIdentifiers

// MARK: - 数据

struct ImageViewerItem: Identifiable {
    enum Source {
        case remote(URL)                       // 带 Bearer 拉（与 AuthedImage 同一份缓存）
        case local(UIImage)                    // 已经在手上的图
        case encoded(thumb: UIImage, base64: String)   // 还没发出去的附件：先显示缩略图，后台解出原图
    }
    let id: String
    let source: Source

    static func remote(_ url: URL) -> Self { .init(id: url.absoluteString, source: .remote(url)) }
    static func local(_ image: UIImage, id: String) -> Self { .init(id: id, source: .local(image)) }
    static func pending(_ p: PendingImage) -> Self { .init(id: p.id.uuidString, source: .encoded(thumb: p.thumbnail, base64: p.payload.data)) }
}

struct ImageViewerRequest: Identifiable {
    let id = UUID()
    let items: [ImageViewerItem]
    let start: Int
}

/// 解码好的图（UIImage）放内存：缩略图拉过的，进查看器不再解一遍；数据层另有 OwnwardClient.imageCache 存原始字节
@MainActor
enum AuthedImageCache {
    private static let images: NSCache<NSURL, UIImage> = {
        let c = NSCache<NSURL, UIImage>()
        c.totalCostLimit = 96 * 1024 * 1024
        return c
    }()

    static func cached(_ url: URL) -> UIImage? { images.object(forKey: url as NSURL) }

    static func load(_ url: URL, client: OwnwardClient) async throws -> UIImage {
        if let hit = cached(url) { return hit }
        let data = try await client.imageData(url)
        guard let raw = UIImage(data: data) else { throw ApiError(code: -1, message: tr("图片解码失败", "Could not decode image")) }
        let image = await raw.byPreparingForDisplay() ?? raw
        let px = image.size.width * image.size.height * image.scale * image.scale
        images.setObject(image, forKey: url as NSURL, cost: Int(px * 4))
        return image
    }
}

extension View {
    /// 挂在缩略图所在的视图上；`presentOW { request = … }` 打开
    func imageViewer(_ request: Binding<ImageViewerRequest?>, client: OwnwardClient?) -> some View {
        fullScreenCover(item: request) { r in
            ImageViewer(items: r.items, start: r.start, client: client) {
                presentOW { request.wrappedValue = nil }
            }
        }
    }
}

/// 原图是 JPEG（照片）：原样分享原始字节，不再转 PNG（4000×3000 的照片转出来几十 MB、分享面板卡几秒——评审 M）
private struct SharedJPEG: Transferable {
    let data: Data
    static var transferRepresentation: some TransferRepresentation {
        DataRepresentation(exportedContentType: .jpeg) { $0.data }
    }
}
/// JPEG 以外（截图多是 PNG）或拿不到原始字节：导出 PNG。分享面板里就有「存储图像」——不用自己申请相册写权限
private struct SharedImage: Transferable {
    let image: UIImage
    static var transferRepresentation: some TransferRepresentation {
        DataRepresentation(exportedContentType: .png) { item in
            guard let data = item.image.pngData() else { throw CocoaError(.fileWriteUnknown) }
            return data
        }
    }
}

// MARK: - 查看器

struct ImageViewer: View {
    let items: [ImageViewerItem]
    let client: OwnwardClient?
    let onClose: () -> Void

    @State private var page: Int?
    @State private var zoomed = false          // 当前页放大着：翻页关掉，拖动给平移
    @State private var dismissing = false      // 正在下滑关闭：翻页也关掉
    @State private var progress: CGFloat = 0   // 下滑进度 0…1：背景和按钮淡出
    @State private var loaded: [Int: UIImage] = [:]
    @State private var original: [Int: Data] = [:]   // 当前页的原始字节（分享用：JPEG 原样发）

    init(items: [ImageViewerItem], start: Int, client: OwnwardClient?, onClose: @escaping () -> Void) {
        self.items = items; self.client = client; self.onClose = onClose
        _page = State(initialValue: min(max(start, 0), max(items.count - 1, 0)))
    }

    private var current: Int { page ?? 0 }

    var body: some View {
        ZStack {
            Color.black.opacity(1 - progress * 0.85).ignoresSafeArea()
            pager
            chrome.opacity(1 - progress)
        }
        .presentationBackground(.clear)
        .environment(\.colorScheme, .dark)
        .statusBarHidden()
        .accessibilityAction(.escape) { onClose() }
        .task(id: current) { await loadOriginal(current) }
    }

    /// 分享用的原始字节：远程图走 OwnwardClient 的字节缓存（缩略图拉过就不再走网络），未发出的附件解 base64；本地 UIImage 没有原始字节
    private func loadOriginal(_ i: Int) async {
        guard original[i] == nil, items.indices.contains(i) else { return }
        switch items[i].source {
        case .remote(let url): if let client, let d = try? await client.imageData(url) { original[i] = d }
        case .encoded(_, let b64): if let d = Data(base64Encoded: b64) { original[i] = d }
        case .local: break
        }
    }

    private var pager: some View {
        ScrollViewReader { proxy in
            ScrollView(.horizontal) {
                LazyHStack(spacing: 0) {
                    ForEach(Array(items.enumerated()), id: \.offset) { i, item in
                        ZoomableImagePage(
                            item: item, client: client, isCurrent: i == current,
                            onZoomChange: { z in if i == current { zoomed = z } },
                            onDismissDrag: { p, active in
                                guard i == current else { return }
                                progress = p; dismissing = active
                            },
                            onDismiss: onClose,
                            onLoaded: { loaded[i] = $0 }
                        )
                        .containerRelativeFrame([.horizontal, .vertical])
                        .id(i)
                    }
                }
                .scrollTargetLayout()
            }
            .scrollTargetBehavior(.paging)
            .scrollPosition(id: $page)
            .scrollIndicators(.hidden)
            .scrollBounceBehavior(.basedOnSize)
            .scrollDisabled(zoomed || dismissing || items.count < 2)
            .ignoresSafeArea()
            .onAppear { if let page, page > 0 { proxy.scrollTo(page) } }
            .onChange(of: page) { zoomed = false }
            // VoiceOver：整个图区是一个可调节元素，上下滑翻页
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(tr("图片", "Image"))
            .accessibilityValue(items.count > 1 ? imageCounterSpoken(index: current, count: items.count) : "")
            .accessibilityAddTraits(.isImage)
            .accessibilityAdjustableAction { dir in
                switch dir {
                case .increment: go(current + 1)
                case .decrement: go(current - 1)
                @unknown default: break
                }
            }
            .accessibilityAction(.escape) { onClose() }
        }
    }

    private func go(_ i: Int) {
        guard items.indices.contains(i) else { return }
        withOWAnimation(.snappy) { page = i }
    }

    private var chrome: some View {
        VStack {
            HStack(spacing: 12) {
                if items.count > 1 {
                    Text(imageCounterText(index: current, count: items.count))
                        .font(.owLabel).monospacedDigit().foregroundStyle(.white)
                        .padding(.horizontal, 14).padding(.vertical, 8)
                        .glassEffect(.regular, in: Capsule())
                        .accessibilityLabel(imageCounterSpoken(index: current, count: items.count))
                }
                Spacer(minLength: 0)
                if let img = loaded[current] {
                    Group {
                        if let d = original[current], isJPEG(d) {
                            ShareLink(item: SharedJPEG(data: d), preview: SharePreview(tr("图片", "Image"), image: Image(uiImage: img))) { shareIcon }
                        } else {
                            ShareLink(item: SharedImage(image: img), preview: SharePreview(tr("图片", "Image"), image: Image(uiImage: img))) { shareIcon }
                        }
                    }
                    .buttonStyle(.glass).buttonBorderShape(.circle)
                    .accessibilityLabel(tr("分享图片", "Share image"))
                }
                Button { Haptics.back(); onClose() } label: {
                    Image(systemName: "xmark").font(.system(size: 17, weight: .semibold))
                        .frame(width: 30, height: 30)
                }
                .buttonStyle(.glass).buttonBorderShape(.circle)
                .accessibilityLabel(tr("关闭", "Close"))
            }
            .padding(.horizontal, 16).padding(.top, 8)
            Spacer()
        }
        .tint(.white)   // 黑底上按钮图标用白，不跟 App 的强调色
        .allowsHitTesting(progress < 0.05)
    }
}

// MARK: - 一页：缩放 + 平移 + 下滑关闭

private struct ZoomableImagePage: View {
    let item: ImageViewerItem
    let client: OwnwardClient?
    let isCurrent: Bool
    let onZoomChange: (Bool) -> Void
    let onDismissDrag: (CGFloat, Bool) -> Void
    let onDismiss: () -> Void
    let onLoaded: (UIImage) -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var image: UIImage?
    @State private var failed = false
    @State private var attempt = 0

    @State private var scale: CGFloat = 1
    @State private var offset: CGSize = .zero
    @State private var baseScale: CGFloat = 1        // 手势开始时的倍数 / 平移
    @State private var baseOffset: CGSize = .zero
    @State private var pinching = false
    @State private var dragMode: DragMode = .none
    @State private var dismissOffset: CGSize = .zero

    private enum DragMode { case none, pan, dismiss, page }

    init(item: ImageViewerItem, client: OwnwardClient?, isCurrent: Bool,
         onZoomChange: @escaping (Bool) -> Void, onDismissDrag: @escaping (CGFloat, Bool) -> Void,
         onDismiss: @escaping () -> Void, onLoaded: @escaping (UIImage) -> Void) {
        self.item = item; self.client = client; self.isCurrent = isCurrent
        self.onZoomChange = onZoomChange; self.onDismissDrag = onDismissDrag; self.onDismiss = onDismiss; self.onLoaded = onLoaded
        // 缩略图已经拉过 / 本来就在手上：首帧就有图，不闪加载圈
        switch item.source {
        case .remote(let url): _image = State(initialValue: AuthedImageCache.cached(url))
        case .local(let img): _image = State(initialValue: img)
        case .encoded(let thumb, _): _image = State(initialValue: thumb)
        }
    }

    var body: some View {
        GeometryReader { geo in
            let size = geo.size
            let fitted = ImageZoom.fittedSize(image: image?.size ?? size, in: size)
            ZStack {
                if let image {
                    Image(uiImage: image).resizable().scaledToFit()
                        .frame(width: size.width, height: size.height)
                        .scaleEffect(scale * dismissScale(size))
                        .offset(x: offset.width + dismissOffset.width, y: offset.height + dismissOffset.height)
                } else if failed {
                    failure
                } else {
                    ProgressView().controlSize(.large).tint(.white)
                }
            }
            .frame(width: size.width, height: size.height)
            .contentShape(Rectangle())
            .onTapGesture(count: 2) { p in doubleTap(at: p, fitted: fitted, size: size) }
            .simultaneousGesture(magnify(fitted: fitted, size: size), including: image == nil ? .subviews : .all)
            .simultaneousGesture(drag(fitted: fitted, size: size), including: image == nil ? .subviews : .all)
        }
        .task(id: attempt) {
            await load()
            #if DEBUG
            // 调试直达：-ownward.debugZoom 2.5 → 当前页一加载完就放大到该倍数（以中心为锚，截图用）
            if isCurrent, image != nil, let z = UserDefaults.standard.string(forKey: "ownward.debugZoom").flatMap(Double.init) {
                let s = ImageZoom.clampScale(z)
                setZoom(s, .zero); onZoomChange(ImageZoom.isZoomed(s))
            }
            #endif
        }
        .onChange(of: isCurrent) { _, now in if !now { reset() } }
    }

    private var failure: some View {
        VStack(spacing: 12) {
            Image(systemName: "photo").font(.system(size: 40)).foregroundStyle(.white.opacity(0.5))
            Text(tr("图片加载失败", "Image failed to load")).font(.owBodyS).foregroundStyle(.white.opacity(0.7))
            Button(tr("重试", "Retry")) { Haptics.tap(); failed = false; attempt += 1 }
                .buttonStyle(.glass)
        }
    }

    private func dismissScale(_ size: CGSize) -> CGFloat {
        1 - 0.25 * ImageZoom.dismissProgress(dy: dismissOffset.height, height: size.height)
    }

    private func load() async {
        switch item.source {
        case .local(let img):
            onLoaded(img)
        case .encoded(_, let b64):
            let full = await Task.detached(priority: .userInitiated) { () -> UIImage? in
                guard let d = Data(base64Encoded: b64) else { return nil }
                return UIImage(data: d)
            }.value
            if let full { image = full }
            if let image { onLoaded(image) }
        case .remote(let url):
            if let image { onLoaded(image); return }
            guard let client else { failed = true; return }
            do {
                let img = try await AuthedImageCache.load(url, client: client)
                image = img; failed = false
                onLoaded(img)
            } catch { failed = true }
        }
    }

    private func setZoom(_ s: CGFloat, _ o: CGSize) {
        scale = s; offset = o
        baseScale = s; baseOffset = o
    }

    private func reset() {
        setZoom(1, .zero)
        dismissOffset = .zero
        dragMode = .none
    }

    private func doubleTap(at p: CGPoint, fitted: CGSize, size: CGSize) {
        guard image != nil else { return }
        let r = ImageZoom.doubleTap(at: p, scale: scale, offset: offset, fitted: fitted, container: size)
        Haptics.selection()
        withOWAnimation(.snappy(duration: 0.28)) { setZoom(r.scale, r.offset) }
        onZoomChange(ImageZoom.isZoomed(r.scale))
    }

    private func magnify(fitted: CGSize, size: CGSize) -> some Gesture {
        MagnifyGesture()
            .onChanged { v in
                if !pinching { pinching = true; onZoomChange(true) }   // 一捏就把翻页关掉，免得两指同时在横滑
                let r = ImageZoom.pinch(magnification: v.magnification, anchor: v.startLocation,
                                        base: baseScale, baseOffset: baseOffset, fitted: fitted, container: size)
                scale = r.scale; offset = r.offset
            }
            .onEnded { _ in
                pinching = false
                baseScale = scale; baseOffset = offset
                onZoomChange(ImageZoom.isZoomed(scale))
            }
    }

    /// 一个拖动手势兼三件事：放大时平移；1× 竖滑是下滑关闭；1× 横滑不管（让分页 ScrollView 翻页）
    private func drag(fitted: CGSize, size: CGSize) -> some Gesture {
        DragGesture(minimumDistance: 8)
            .onChanged { v in
                guard !pinching else { return }
                if dragMode == .none {
                    if ImageZoom.isZoomed(scale) { dragMode = .pan }
                    else {
                        switch ImageZoom.dragAxis(v.translation) {
                        case .undecided: return
                        case .vertical: dragMode = .dismiss
                        case .horizontal: dragMode = .page
                        }
                    }
                }
                switch dragMode {
                case .pan:
                    offset = ImageZoom.clampOffset(CGSize(width: baseOffset.width + v.translation.width,
                                                          height: baseOffset.height + v.translation.height),
                                                   fitted: fitted, container: size, scale: scale)
                case .dismiss:
                    dismissOffset = CGSize(width: v.translation.width, height: ImageZoom.dismissFollow(v.translation.height))
                    onDismissDrag(ImageZoom.dismissProgress(dy: dismissOffset.height, height: size.height), true)
                case .page, .none: break
                }
            }
            .onEnded { v in
                defer { dragMode = .none }
                switch dragMode {
                case .pan:
                    // 松手带一点惯性，落点同样夹在边界里
                    let target = ImageZoom.clampOffset(
                        CGSize(width: baseOffset.width + v.translation.width + (v.predictedEndTranslation.width - v.translation.width) * 0.4,
                               height: baseOffset.height + v.translation.height + (v.predictedEndTranslation.height - v.translation.height) * 0.4),
                        fitted: fitted, container: size, scale: scale)
                    withOWAnimation(.smooth(duration: 0.3)) { offset = target }
                    baseOffset = target
                case .dismiss:
                    if ImageZoom.shouldDismiss(dy: v.translation.height, predictedDy: v.predictedEndTranslation.height) {
                        Haptics.back()
                        onDismiss()
                    } else {
                        withOWAnimation(.snappy(duration: 0.25)) {
                            dismissOffset = .zero
                            onDismissDrag(0, false)
                        }
                    }
                case .page, .none: break
                }
            }
    }
}

private extension ImageViewer {
    var shareIcon: some View {
        Image(systemName: "square.and.arrow.up").font(.system(size: 17, weight: .semibold)).frame(width: 30, height: 30)
    }
}
/// JPEG 文件头 FF D8 FF
func isJPEG(_ d: Data) -> Bool { d.count >= 3 && d.prefix(3).elementsEqual([0xFF, 0xD8, 0xFF]) }
