import Foundation
import Testing
@testable import Ownward

@Suite(.lang(.zh))
struct LibraryFileTests {
    @Test func filenameAndTemporaryStorage() throws {
        #expect(pathSegment("小 文+&.zip") == "%E5%B0%8F%20%E6%96%87%2B%26.zip")
        for invalid in ["", "..", ".", "../report", "/tmp/xyz", "a\\b", "a\nb"] {
            #expect(throws: CocoaError.self) { try LibraryCopy(name: invalid) }
        }
        var item: LibraryCopy? = try LibraryCopy(name: "report.pdf")
        let directory = try #require(item?.url.deletingLastPathComponent())
        #expect(FileManager.default.fileExists(atPath: directory.path))
        item = nil
        #expect(!FileManager.default.fileExists(atPath: directory.path))
    }

    @Test func readLibraryListItem() throws {
        let json = #"{"id":"21e1515d-1831-4a26-91d8-6cb39af64108","name":"照片.jpg","size":104857600,"createdAt":1796961600000,"preview":"image/jpeg"}"#
        let file = try JSONDecoder().decode(LibraryFile.self, from: Data(json.utf8))
        #expect(file.name == "照片.jpg")
        #expect(file.preview == "image/jpeg")
        #expect(file.createdAt == 1796961600000)
        #expect(file.size == 104857600)
    }

    @Test func resumeFromAcknowledgedChunk() async throws {
        let copy = try LibraryCopy(name: "test.zip")
        try (Data(repeating: 3, count: LibraryCopy.chunk) + Data([5, 7])).write(to: copy.url)
        let start = Int64(LibraryCopy.chunk)
        await #expect(throws: URLError.self) {
            try await copy.upload(from: 0) { offset, size, data in
                #expect(size == start + 2)
                if offset == start { throw URLError(.timedOut) }
                #expect(offset == 0 && data.count == LibraryCopy.chunk)
                return LibraryUploadAck(ok: true, offset: start, file: nil)
            } progress: { sent, _ in #expect(sent == start) }
        }
        let uploaded = try await copy.upload(from: start) { offset, size, data in
            #expect(offset == start)
            #expect(data == Data([5, 7]))
            let file = LibraryFile(id: copy.id, name: copy.name, size: size, createdAt: 1, preview: "")
            return LibraryUploadAck(ok: true, offset: size, file: file)
        } progress: { _, _ in }
        #expect(uploaded.size == start + 2)
    }

    @Test func rejectMissingFinalRecordAndSupportEmptyFile() async throws {
        let copy = try LibraryCopy(name: "empty.txt")
        try Data().write(to: copy.url)
        await #expect(throws: URLError.self) {
            try await copy.upload(from: 0) { _, _, _ in
                LibraryUploadAck(ok: true, offset: 0, file: nil)
            } progress: { _, _ in }
        }
        let uploaded = try await copy.upload(from: 0) { offset, size, data in
            #expect(offset == 0 && size == 0 && data.isEmpty)
            let file = LibraryFile(id: copy.id, name: copy.name, size: size, createdAt: 1, preview: "")
            return LibraryUploadAck(ok: true, offset: 0, file: file)
        } progress: { _, _ in }
        #expect(uploaded.size == 0)
    }

    @Test func libraryTabOrderNormalizeAndMove() throws {
        #expect(LibraryTab.normalize([]) == [.notes, .shares, .files])
        #expect(LibraryTab.normalize(["files", "bogus", "files"]) == [.files, .notes, .shares])
        #expect(LibraryTab.move([.notes, .shares, .files], tab: .files, delta: -1) == [.notes, .files, .shares])
        #expect(LibraryTab.move([.notes, .files, .shares], tab: .files, delta: -1) == [.files, .notes, .shares])
        #expect(LibraryTab.move([.files, .notes, .shares], tab: .files, delta: -1) == [.files, .notes, .shares])
        let prefsJson = #"{"ok":true,"recent":[],"pinned":[],"tabs":["shares","files","notes"]}"#
        let prefs = try JSONDecoder().decode(VaultPrefsResponse.self, from: Data(prefsJson.utf8))
        #expect(LibraryTab.normalize(prefs.tabs) == [.shares, .files, .notes])
    }
}
