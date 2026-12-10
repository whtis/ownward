import Testing
@testable import Ownward

@Suite(.lang(.zh))
struct UserMessageParserTests {
    @Test func parsesSingleChineseFileAttachment() {
        let path = "/Users/dev/workspace/ownward/data/uploads/20261207-5puz/安全事件时间线报告.docx"
        let raw = "看看这个文件\n\n[附件]\n- \(path) (434KB)"
        let parsed = UserMessageParser.parse(raw)
        #expect(parsed == ParsedUserMessage(
            attachments: 0,
            body: "看看这个文件",
            files: [
                UserFileAttachment(
                    path: path,
                    name: "安全事件时间线报告.docx",
                    size: "434 KB",
                    ext: "DOCX",
                    kind: .doc
                ),
            ]
        ))
        #expect(parsed.files[0].subtitle == "DOCX · 434 KB")
    }

    @Test func parsesMultipleFilesSpacesParenthesesAndNoExtension() {
        let raw = [
            "请核对这些文件",
            "",
            "[附件]",
            "- /Users/dev/data/uploads/sent-1/Q4 报告 (终稿) (2).pdf (1.4MB)",
            "- /Users/dev/data/uploads/sent-1/明细表.xlsx (86KB)",
            "- /Users/dev/data/uploads/sent-1/index.swift (12KB)",
            "- /Users/dev/data/uploads/sent-1/bundle.tar.gz (5.0MB)",
            "- /Users/dev/data/uploads/sent-1/Makefile (1KB)",
        ].joined(separator: "\n")
        let parsed = UserMessageParser.parse(raw)
        #expect(parsed.body == "请核对这些文件")
        #expect(parsed.files.map(\.name) == [
            "Q4 报告 (终稿) (2).pdf",
            "明细表.xlsx",
            "index.swift",
            "bundle.tar.gz",
            "Makefile",
        ])
        #expect(parsed.files.map(\.kind) == [.doc, .sheet, .code, .archive, .file])
        #expect(parsed.files.map(\.subtitle) == [
            "PDF · 1.4 MB",
            "XLSX · 86 KB",
            "SWIFT · 12 KB",
            "GZ · 5.0 MB",
            "1 KB",
        ])
    }

    @Test func parsesPureAttachmentsAndMixedImagesAndFiles() {
        let pure = UserMessageParser.parse("\n\n[附件]\n- /Users/dev/data/uploads/t1/演示.pptx (2.3MB)")
        #expect(pure.attachments == 0)
        #expect(pure.body == "")
        #expect(pure.files.count == 1)
        #expect(pure.files[0].kind == .slide)
        #expect(pure.files[0].subtitle == "PPTX · 2.3 MB")

        let mixed = UserMessageParser.parse("📎×2 结合截图看报告\n\n[附件]\n- /Users/dev/data/uploads/t1/报告.docx (434KB)")
        #expect(mixed.attachments == 2)
        #expect(mixed.body == "结合截图看报告")
        #expect(mixed.files.count == 1)

        let pureMixed = UserMessageParser.parse("📎×1 \n\n[附件]\n- /Users/dev/data/uploads/t1/clip.mp4 (12.0MB)")
        #expect(pureMixed.attachments == 1)
        #expect(pureMixed.body == "")
        #expect(pureMixed.files.count == 1)
        #expect(pureMixed.files[0].kind == .media)
    }

    @Test func ignoresHandwrittenNonAttachmentBlocks() {
        let samples = [
            "请在正文末尾加上 [附件] 标注",
            "如下：\n\n[附件]\n- 需求文档.docx (434KB)",
            "如下：\n\n[附件]\n- /Users/dev/data/uploads/t1/需求文档.docx",
            "如下：\n\n[附件]\n- /Users/dev/data/uploads/t1/a.docx (434KB)\n- 备注项",
            "截图：\n\n[附件]\n- /Users/dev/data/uploads/t1/a.docx (434KB)\n\n能优化吗",
            "示例：\n```txt\n[附件]\n- /Users/dev/data/uploads/t1/a.docx (434KB)\n```",
            "未闭合：\n```txt\n\n[附件]\n- /Users/dev/data/uploads/t1/a.docx (434KB)",
            "紧挨上一行\n[附件]\n- /Users/dev/data/uploads/t1/a.docx (434KB)",
        ]
        for s in samples {
            let parsed = UserMessageParser.parse(s)
            #expect(parsed == ParsedUserMessage(attachments: 0, body: s, files: []))
        }
    }

    @Test func mapsAssistantUploadsToFileCards() {
        let cards = UserMessageParser.fromUploads([
            AssistantUpload(name: "spec.pdf", bytes: 2048),
            AssistantUpload(name: "photo.png", bytes: 1_572_864),
        ])
        #expect(cards.map(\.subtitle) == ["PDF · 2 KB", "PNG · 1.5 MB"])
        #expect(cards.map(\.kind) == [.doc, .image])
    }
}
