package ai.ownward.app.ui

import ai.ownward.app.data.AssistantUpload
import org.junit.Assert.assertEquals
import org.junit.Test

class UserMessageParserTest {
    @Test fun `解析单文件中文名并隐藏绝对路径`() {
        val path = "/Users/dev/workspace/ownward/data/uploads/20261207-5puz/安全事件时间线报告.docx"
        val raw = "看看这个文件\n\n[附件]\n- $path (434KB)"
        val parsed = parseUserMessage(raw)
        assertEquals(
            ParsedUserMessage(
                attachments = 0,
                body = "看看这个文件",
                files = listOf(
                    UserFileAttachment(
                        path = path,
                        name = "安全事件时间线报告.docx",
                        size = "434 KB",
                        ext = "DOCX",
                        kind = UserFileKind.DOC,
                    ),
                ),
            ),
            parsed,
        )
        assertEquals("DOCX · 434 KB", parsed.files[0].subtitle)
    }

    @Test fun `解析多文件与含空格括号及无扩展名文件`() {
        val raw = listOf(
            "请核对这些文件",
            "",
            "[附件]",
            "- /Users/dev/data/uploads/sent-1/Q4 报告 (终稿) (2).pdf (1.4MB)",
            "- /Users/dev/data/uploads/sent-1/明细表.xlsx (86KB)",
            "- /Users/dev/data/uploads/sent-1/Main.kt (12KB)",
            "- /Users/dev/data/uploads/sent-1/bundle.tar.gz (5.0MB)",
            "- /Users/dev/data/uploads/sent-1/Makefile (1KB)",
        ).joinToString("\n")
        val parsed = parseUserMessage(raw)
        assertEquals("请核对这些文件", parsed.body)
        assertEquals(
            listOf("Q4 报告 (终稿) (2).pdf", "明细表.xlsx", "Main.kt", "bundle.tar.gz", "Makefile"),
            parsed.files.map { it.name },
        )
        assertEquals(
            listOf(UserFileKind.DOC, UserFileKind.SHEET, UserFileKind.CODE, UserFileKind.ARCHIVE, UserFileKind.FILE),
            parsed.files.map { it.kind },
        )
        assertEquals(
            listOf("PDF · 1.4 MB", "XLSX · 86 KB", "KT · 12 KB", "GZ · 5.0 MB", "1 KB"),
            parsed.files.map { it.subtitle },
        )
    }

    @Test fun `兼容纯附件消息与图片加文件混发`() {
        val pure = parseUserMessage("\n\n[附件]\n- /Users/dev/data/uploads/t1/演示.pptx (2.3MB)")
        assertEquals(0, pure.attachments)
        assertEquals("", pure.body)
        assertEquals(1, pure.files.size)
        assertEquals(UserFileKind.SLIDE, pure.files[0].kind)
        assertEquals("PPTX · 2.3 MB", pure.files[0].subtitle)

        val mixed = parseUserMessage("📎×2 结合截图看报告\n\n[附件]\n- /Users/dev/data/uploads/t1/报告.docx (434KB)")
        assertEquals(2, mixed.attachments)
        assertEquals("结合截图看报告", mixed.body)
        assertEquals(1, mixed.files.size)

        val pureMixed = parseUserMessage("📎×1 \n\n[附件]\n- /Users/dev/data/uploads/t1/clip.mp4 (12.0MB)")
        assertEquals(1, pureMixed.attachments)
        assertEquals("", pureMixed.body)
        assertEquals(1, pureMixed.files.size)
        assertEquals(UserFileKind.MEDIA, pureMixed.files[0].kind)
    }

    @Test fun `普通手写附件字样和代码块内文本不被误判`() {
        val samples = listOf(
            "请在正文末尾加上 [附件] 标注",
            "如下：\n\n[附件]\n- 需求文档.docx (434KB)",
            "如下：\n\n[附件]\n- /Users/dev/data/uploads/t1/需求文档.docx",
            "如下：\n\n[附件]\n- /Users/dev/data/uploads/t1/a.docx (434KB)\n- 备注项",
            "截图：\n\n[附件]\n- /Users/dev/data/uploads/t1/a.docx (434KB)\n\n能优化吗",
            "示例：\n```txt\n[附件]\n- /Users/dev/data/uploads/t1/a.docx (434KB)\n```",
            "未闭合：\n```txt\n\n[附件]\n- /Users/dev/data/uploads/t1/a.docx (434KB)",
            "紧挨上一行\n[附件]\n- /Users/dev/data/uploads/t1/a.docx (434KB)",
        )
        for (s in samples) {
            assertEquals(ParsedUserMessage(0, s, emptyList()), parseUserMessage(s))
        }
    }

    @Test fun `主助手结构化附件转文件卡片元信息`() {
        val cards = uploadsToAttachments(
            listOf(
                AssistantUpload("spec.pdf", 2048L),
                AssistantUpload("photo.png", 1_572_864L),
            ),
        )
        assertEquals(listOf("PDF · 2 KB", "PNG · 1.5 MB"), cards.map { it.subtitle })
        assertEquals(listOf(UserFileKind.DOC, UserFileKind.IMAGE), cards.map { it.kind })
    }
}
