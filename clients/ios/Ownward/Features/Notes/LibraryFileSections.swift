import AVFoundation
import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

@MainActor @Observable
final class LibraryTransfers {
    var files: [LibraryFile] = []
    var preview: LibraryCopy?
    var exporting: LibraryCopy?
    var listError: String?
    var loaded = false
    var failure: String?
    var activity: String?
    var pending: LibraryCopy?
    var sent: Int64 = 0
    var total: Int64 = 0
    private var generation = 0

    func fail(_ error: Error) {
        failure = error.userMessage
        if let api = error as? ApiError, api.code == 401 || api.code == 403 {
            generation += 1
            files = []
            loaded = false
            listError = error.userMessage
            preview = nil
            exporting = nil
        }
    }

    func refresh(_ client: OwnwardClient) async {
        generation += 1
        let request = generation
        do {
            let result = try await client.libraryFiles()
            guard request == generation else { return }
            files = result
            loaded = true
            listError = nil
        } catch {
            guard request == generation, !Task.isCancelled else { return }
            files = []
            listError = error.userMessage
        }
    }

    func prepare(_ client: OwnwardClient, _ read: @escaping @MainActor () async throws -> LibraryCopy) {
        guard activity == nil, pending == nil else { return }
        failure = nil
        activity = tr("正在读取文件…", "Reading file…")
        Task {
            do {
                let copy = try await read()
                sent = 0
                total = try LibraryCopy.checkedSize(copy.url)
                pending = copy
                await upload(client)
            } catch {
                failure = error.userMessage
                activity = nil
            }
        }
    }

    func upload(_ client: OwnwardClient) async {
        guard let pending else { return }
        failure = nil
        activity = tr("正在上传", "Uploading")
        defer { activity = nil }
        do {
            let file = try await client.uploadLibraryFile(pending, from: sent) { [self] offset, _ in sent = offset }
            generation += 1
            files.removeAll { $0.id == file.id }
            files.insert(file, at: 0)
            self.pending = nil
            loaded = true
            if listError != nil { await refresh(client) }
        } catch {
            fail(error)
            if let api = error as? ApiError, api.code == 409 || api.code == 404 { sent = 0 }
        }
    }
}

struct LibraryFileSections: View {
    let client: OwnwardClient
    let model: LibraryTransfers
    let query: String
    @State private var importing = false
    @State private var photo: PhotosPickerItem?
    @State private var camera = false

    var body: some View {
        let results = model.files.filter { query.isEmpty || $0.name.localizedCaseInsensitiveContains(query) }
        Section {
            HStack {
                Button { importing = true } label: { Label(tr("文件", "File"), systemImage: "folder").frame(minWidth: 44, minHeight: 44) }
                Spacer()
                PhotosPicker(selection: $photo, matching: .any(of: [.images, .videos]), preferredItemEncoding: .current) {
                    Label(tr("相册", "Photos"), systemImage: "photo").frame(minWidth: 44, minHeight: 44)
                }
                if UIImagePickerController.isSourceTypeAvailable(.camera) {
                    Spacer()
                    Button {
                        Task {
                            if await AVCaptureDevice.requestAccess(for: .video) { camera = true }
                            else { model.failure = tr("请在设置中允许使用相机", "Allow camera access in Settings") }
                        }
                    } label: { Label(tr("拍摄", "Camera"), systemImage: "camera").frame(minWidth: 44, minHeight: 44) }
                }
            }
            .font(.owLabelM)
            .buttonStyle(.borderless)
            .disabled(model.activity != nil || model.pending != nil)
            .fileImporter(isPresented: $importing, allowedContentTypes: [.data]) { result in
                model.prepare(client) { try await LibraryCopy.snapshot(result.get()) }
            }
            .onChange(of: photo) { _, selection in
                guard let selection else { return }
                photo = nil
                model.prepare(client) {
                    guard let result = try await selection.loadTransferable(type: PhotoOriginal.self) else {
                        throw CocoaError(.fileReadUnknown)
                    }
                    return result.copy
                }
            }
            .fullScreenCover(isPresented: $camera) {
                LibraryCamera { result in
                    camera = false
                    if let result { model.prepare(client) { try result.get() } }
                }.ignoresSafeArea()
            }
            if let activity = model.activity {
                VStack(alignment: .leading, spacing: 6) {
                    Text(activity).font(.owBodyS)
                    if let file = model.pending {
                        Text(file.name).lineLimit(1).truncationMode(.middle)
                        ProgressView(value: Double(model.sent), total: Double(max(1, model.total)))
                        Text("\(formatShareBytes(model.sent)) / \(formatShareBytes(model.total))")
                    }
                }.font(.owLabelS)
            }
            if let failure = model.failure {
                VStack(alignment: .leading) {
                    if let pending = model.pending { Text(pending.name).lineLimit(1).truncationMode(.middle) }
                    Text(failure).foregroundStyle(OW.danger)
                    HStack {
                        if model.pending != nil {
                            Button(tr("重试", "Retry")) { Task { await model.upload(client) } }
                        }
                        Button(tr("关闭", "Dismiss")) { model.pending = nil; model.failure = nil }
                    }.buttonStyle(.borderless)
                }.font(.owBodyS)
            }
        } header: {
            Text(tr("上传文件 · 仅本人可见", "Upload · Only you"))
        } footer: {
            Text(tr("单个文件最大 1 GiB，上传时请保持资料库打开。", "Up to 1 GiB per file. Keep the library open while uploading."))
        }

        Section(tr("文件 (\(String(results.count)))", "Files (\(String(results.count)))")) {
            if let error = model.listError {
                Text(error).foregroundStyle(OW.danger)
                Button(tr("重新加载", "Reload")) { Task { await model.refresh(client) } }
            } else if !model.loaded {
                Text(tr("读取中…", "Loading…")).caption()
            } else if results.isEmpty {
                Text(query.isEmpty ? tr("还没有上传文件", "No uploads yet") : tr("没有匹配的文件", "No matching files")).caption()
            }
            ForEach(results) { file in
                HStack {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(file.name).font(.owBodyM).foregroundStyle(OW.text).lineLimit(2).truncationMode(.middle)
                        Text("\(formatShareBytes(file.size)) · \(Date(timeIntervalSince1970: Double(file.createdAt) / 1000).formatted(date: .numeric, time: .shortened))")
                            .font(.owLabelS).foregroundStyle(OW.textDim)
                    }
                    Spacer()
                    if !file.preview.isEmpty {
                        Button { open(file, preview: true) } label: {
                            Image(systemName: "eye").frame(width: 44, height: 44)
                        }.accessibilityLabel(tr("预览", "Preview"))
                    }
                    Button { open(file, preview: false) } label: {
                        Image(systemName: "arrow.down.to.line").frame(width: 44, height: 44)
                    }.accessibilityLabel(tr("下载原件", "Download original"))
                }.buttonStyle(.borderless).disabled(model.activity != nil || model.pending != nil)
            }
        }
    }

    private func open(_ file: LibraryFile, preview show: Bool) {
        model.failure = nil
        model.activity = tr("正在下载 \(file.name)", "Downloading \(file.name)")
        Task {
            defer { model.activity = nil }
            do {
                let copy = try await client.downloadLibraryFile(file, preview: show)
                if show { model.preview = copy } else { model.exporting = copy }
            } catch { model.fail(error) }
        }
    }
}

// 用文件表示接收相册提供的当前原件，避免通过 UIImage 重编码或将整段视频读进内存。
private struct PhotoOriginal: Transferable {
    let copy: LibraryCopy
    static var transferRepresentation: some TransferRepresentation {
        FileRepresentation(importedContentType: .image) { photo in
            try await PhotoOriginal(copy: LibraryCopy.snapshot(photo.file))
        }
        FileRepresentation(importedContentType: .movie) { movie in
            try await PhotoOriginal(copy: LibraryCopy.snapshot(movie.file))
        }
    }
}

struct SaveOriginal: UIViewControllerRepresentable {
    let copy: LibraryCopy
    func makeUIViewController(context: Context) -> UIDocumentPickerViewController {
        UIDocumentPickerViewController(forExporting: [copy.url], asCopy: true)
    }
    func updateUIViewController(_ controller: UIDocumentPickerViewController, context: Context) {}
}

private struct LibraryCamera: UIViewControllerRepresentable {
    let finish: (Result<LibraryCopy, Error>?) -> Void
    func makeCoordinator() -> Coordinator { Coordinator(self) }
    func makeUIViewController(context: Context) -> UIImagePickerController {
        let picker = UIImagePickerController()
        picker.sourceType = .camera
        picker.mediaTypes = UIImagePickerController.availableMediaTypes(for: .camera) ?? [UTType.image.identifier]
        picker.videoQuality = .typeHigh
        picker.delegate = context.coordinator
        return picker
    }
    func updateUIViewController(_ controller: UIImagePickerController, context: Context) {}

    @MainActor final class Coordinator: NSObject, UINavigationControllerDelegate, UIImagePickerControllerDelegate {
        let camera: LibraryCamera
        init(_ camera: LibraryCamera) { self.camera = camera }
        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) { camera.finish(nil) }
        func imagePickerController(_ picker: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
            if let url = (info[.mediaURL] ?? info[.imageURL]) as? URL {
                Task {
                    do { camera.finish(.success(try await LibraryCopy.snapshot(url))) }
                    catch { camera.finish(.failure(error)) }
                }
            } else {
                camera.finish(Result {
                    guard let data = (info[.originalImage] as? UIImage)?.jpegData(compressionQuality: 1) else {
                        throw CocoaError(.fileReadUnknown)
                    }
                    let file = try LibraryCopy(name: "IMG_\(Int(Date().timeIntervalSince1970)).jpg")
                    try data.write(to: file.url)
                    return file
                })
            }
        }
    }
}
