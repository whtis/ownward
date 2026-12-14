import Foundation

struct LibraryFile: Decodable, Identifiable, Sendable {
    let id: String
    let name: String
    let size: Int64
    let createdAt: Int64
    let preview: String
}

struct LibraryUploadAck: Decodable, Sendable {
    let ok: Bool
    let offset: Int64
    let file: LibraryFile?
}

/// 单独目录使同名原件互不覆盖。临时副本在预览、导出或失败重试结束后随引用释放。
final class LibraryCopy: Identifiable, Sendable {
    static let limit: Int64 = 1 << 30
    static let chunk = 4 << 20
    let id = UUID().uuidString.lowercased()
    let url: URL
    var name: String { url.lastPathComponent }

    init(name: String) throws {
        guard !name.isEmpty, name != ".", name != "..", !name.contains("/"), !name.contains("\\"),
              !name.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains) else {
            throw CocoaError(.fileWriteInvalidFileName)
        }
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(id, isDirectory: true)
        url = dir.appendingPathComponent(name, isDirectory: false)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: false)
    }

    deinit { try? FileManager.default.removeItem(at: url.deletingLastPathComponent()) }

    static func checkedSize(_ source: URL) throws -> Int64 {
        let info = try source.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey, .isSymbolicLinkKey])
        guard info.isRegularFile == true, info.isSymbolicLink != true, let bytes = info.fileSize else {
            throw CocoaError(.fileReadUnknown)
        }
        guard bytes <= limit else { throw ApiError(code: 413, message: tr("单个文件不能超过 1 GiB", "Files must be 1 GiB or smaller")) }
        return Int64(bytes)
    }

    // 重试始终读取同一快照，避免系统文件提供方在上传过程中更新原件。
    @concurrent static func snapshot(_ source: URL) async throws -> LibraryCopy {
        let access = source.startAccessingSecurityScopedResource()
        defer { if access { source.stopAccessingSecurityScopedResource() } }
        _ = try checkedSize(source)
        let copy = try LibraryCopy(name: source.lastPathComponent)
        try FileManager.default.copyItem(at: source, to: copy.url)
        return copy
    }

    @concurrent func upload(
        from start: Int64,
        send: @Sendable (Int64, Int64, Data) async throws -> LibraryUploadAck,
        progress: @MainActor @Sendable (Int64, Int64) -> Void
    ) async throws -> LibraryFile {
        let size = try Self.checkedSize(url)
        let handle = try FileHandle(forReadingFrom: url)
        defer { try? handle.close() }
        var offset = start
        try handle.seek(toOffset: UInt64(offset))
        repeat {
            try Task.checkCancellation()
            let bytes = try handle.read(upToCount: Self.chunk) ?? Data()
            guard !bytes.isEmpty || size == 0 else { throw CocoaError(.fileReadCorruptFile) }
            let ack = try await send(offset, size, bytes)
            offset += Int64(bytes.count)
            guard ack.ok, ack.offset == offset, offset <= size else { throw URLError(.badServerResponse) }
            if offset == size {
                guard let file = ack.file, file.id == id, file.size == size else { throw URLError(.badServerResponse) }
                return file
            }
            await progress(offset, size)
        } while offset < size
        throw URLError(.badServerResponse)
    }
}

final class LibraryRequestDelegate: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}
