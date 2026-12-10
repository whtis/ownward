// 解析用户消息中的图片计数前缀（📎×N）与服务端 session-uploads.uploadTrailer 拼接的末尾 [附件] 清单。
// 纯 Foundation，不依赖 SwiftUI，方便单测；与 Web web/src/conversation/md.ts、Android UserMessageParser.kt 保持同口径。
import Foundation

enum UserFileKind: String, Equatable, Sendable {
    case doc, sheet, slide, code, archive, image, media, file

    var symbolName: String {
        switch self {
        case .doc: "doc.text"
        case .sheet: "tablecells"
        case .slide: "rectangle.on.rectangle"
        case .code: "chevron.left.forwardslash.chevron.right"
        case .archive: "archivebox"
        case .image: "photo"
        case .media: "play.circle"
        case .file: "doc"
        }
    }
}

struct UserFileAttachment: Equatable, Sendable, Identifiable {
    let path: String
    let name: String
    let size: String
    let ext: String
    let kind: UserFileKind

    var id: String { path.isEmpty ? "\(name)-\(size)" : path }
    var subtitle: String { ext.isEmpty ? size : "\(ext) · \(size)" }
}

struct ParsedUserMessage: Equatable, Sendable {
    let attachments: Int
    let body: String
    let files: [UserFileAttachment]
}

enum UserMessageParser {
    private static let extKind: [String: UserFileKind] = [
        "pdf": .doc, "doc": .doc, "docx": .doc, "rtf": .doc, "pages": .doc, "txt": .doc, "md": .doc, "markdown": .doc,
        "xls": .sheet, "xlsx": .sheet, "csv": .sheet, "tsv": .sheet, "numbers": .sheet,
        "ppt": .slide, "pptx": .slide, "key": .slide,
        "ts": .code, "tsx": .code, "js": .code, "jsx": .code, "mjs": .code, "cjs": .code,
        "py": .code, "rb": .code, "go": .code, "rs": .code, "swift": .code, "kt": .code, "java": .code,
        "c": .code, "cpp": .code, "h": .code, "hpp": .code, "cs": .code, "sh": .code, "bash": .code, "zsh": .code,
        "sql": .code, "html": .code, "css": .code, "scss": .code, "xml": .code, "yaml": .code, "yml": .code,
        "toml": .code, "json": .code, "jsonl": .code, "ini": .code, "conf": .code, "env": .code, "log": .code, "diff": .code, "patch": .code,
        "zip": .archive, "tar": .archive, "gz": .archive, "tgz": .archive, "bz2": .archive, "xz": .archive, "7z": .archive, "rar": .archive, "dmg": .archive,
        "png": .image, "jpg": .image, "jpeg": .image, "gif": .image, "webp": .image, "svg": .image, "heic": .image, "heif": .image, "bmp": .image, "ico": .image, "tiff": .image, "avif": .image,
        "mp3": .media, "wav": .media, "m4a": .media, "flac": .media, "aac": .media, "ogg": .media, "mp4": .media, "mov": .media, "mkv": .media, "webm": .media, "avi": .media,
    ]

    private static let prefixRe = try! NSRegularExpression(pattern: #"^📎[ \t]*×[ \t]*(\d+)(?:[ \t]+|\r?\n|$)"#)
    private static let leadingBlankRe = try! NSRegularExpression(pattern: #"^(?:[ \t]*\r?\n)+"#)
    private static let headerRe = try! NSRegularExpression(pattern: #"^\[附件\][ \t]*$"#)
    private static let itemRe = try! NSRegularExpression(
        pattern: #"^- (\/(?:[^\n/]+\/)+[^\n/]+|[A-Za-z]:\\(?:[^\n\\]+\\)+[^\n\\]+) \((\d+(?:\.\d+)?)\s*(B|KB|MB|GB)\)$"#,
        options: [.caseInsensitive]
    )
    private static let extRe = try! NSRegularExpression(pattern: #"^[A-Za-z0-9]{1,8}$"#)
    private static let fenceRe = try! NSRegularExpression(pattern: #"^\s*```"#)

    private static func firstMatch(_ re: NSRegularExpression, in s: String) -> NSTextCheckingResult? {
        re.firstMatch(in: s, range: NSRange(s.startIndex..., in: s))
    }

    static func fileMeta(_ name: String) -> (ext: String, kind: UserFileKind) {
        guard let dot = name.lastIndex(of: "."), dot > name.startIndex else { return ("", .file) }
        let afterDot = name.index(after: dot)
        guard afterDot < name.endIndex else { return ("", .file) }
        let raw = String(name[afterDot...])
        guard firstMatch(extRe, in: raw) != nil else { return ("", .file) }
        let lower = raw.lowercased()
        return (raw.uppercased(), extKind[lower] ?? .file)
    }

    static func formatDisplayBytes(_ bytes: Int64) -> String {
        if bytes >= 1_048_576 {
            return String(format: "%.1f MB", Double(bytes) / 1_048_576.0)
        }
        let kb = max(Int64(1), (bytes + 512) / 1024)
        return "\(kb) KB"
    }

    static func fromUploads(_ uploads: [AssistantUpload]) -> [UserFileAttachment] {
        uploads.map { f in
            let meta = fileMeta(f.name)
            return UserFileAttachment(
                path: "",
                name: f.name,
                size: formatDisplayBytes(f.bytes),
                ext: meta.ext,
                kind: meta.kind
            )
        }
    }

    static func parse(_ raw: String) -> ParsedUserMessage {
        var attachments = 0
        var rest = raw
        if let m = firstMatch(prefixRe, in: rest),
           let full = Range(m.range, in: rest),
           let numRange = Range(m.range(at: 1), in: rest) {
            attachments = Int(rest[numRange]) ?? 0
            rest = String(rest[full.upperBound...])
            if let lb = firstMatch(leadingBlankRe, in: rest), let r = Range(lb.range, in: rest) {
                rest = String(rest[r.upperBound...])
            }
        }

        let norm = rest
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        let lines = norm.components(separatedBy: "\n")
        var end = lines.count - 1
        while end >= 0 && lines[end].trimmingCharacters(in: .whitespaces).isEmpty { end -= 1 }
        guard end >= 1 else { return ParsedUserMessage(attachments: attachments, body: rest, files: []) }

        var files: [UserFileAttachment] = []
        var i = end
        while i >= 0 {
            let line = lines[i]
            guard let m = firstMatch(itemRe, in: line),
                  let pathRange = Range(m.range(at: 1), in: line),
                  let numRange = Range(m.range(at: 2), in: line),
                  let unitRange = Range(m.range(at: 3), in: line) else { break }
            let path = String(line[pathRange])
            let base = path.split(whereSeparator: { $0 == "/" || $0 == "\\" }).last.map(String.init)?
                .trimmingCharacters(in: .whitespaces) ?? ""
            guard !base.isEmpty, base != ".", base != ".." else {
                return ParsedUserMessage(attachments: attachments, body: rest, files: [])
            }
            let meta = fileMeta(base)
            let size = "\(line[numRange]) \(String(line[unitRange]).uppercased())"
            files.append(UserFileAttachment(path: path, name: base, size: size, ext: meta.ext, kind: meta.kind))
            i -= 1
        }

        guard !files.isEmpty, i >= 0, firstMatch(headerRe, in: lines[i]) != nil else {
            return ParsedUserMessage(attachments: attachments, body: rest, files: [])
        }

        let before = Array(lines[0..<i])
        let hasBefore = before.contains { !$0.trimmingCharacters(in: .whitespaces).isEmpty }
        if hasBefore {
            guard lines[i - 1].trimmingCharacters(in: .whitespaces).isEmpty else {
                return ParsedUserMessage(attachments: attachments, body: rest, files: [])
            }
            var fences = 0
            for l in before where firstMatch(fenceRe, in: l) != nil { fences += 1 }
            guard fences % 2 == 0 else {
                return ParsedUserMessage(attachments: attachments, body: rest, files: [])
            }
        }

        files.reverse()
        var bodyEnd = before.count - 1
        while bodyEnd >= 0 && before[bodyEnd].trimmingCharacters(in: .whitespaces).isEmpty { bodyEnd -= 1 }
        let body = bodyEnd >= 0 ? before[0...bodyEnd].joined(separator: "\n") : ""
        return ParsedUserMessage(attachments: attachments, body: body, files: files)
    }
}
