// md.ts（旧 web/app.js mdHtml 的移植）：先转义再组装——安全性那几条是硬要求，排版那几条防移植走样。
import { describe, expect, test } from "bun:test";
import { esc, mdHtml, parseLocalFileUri, safeTaskImageUrl, safeUrl, splitUserText } from "./md.ts";

describe("mdHtml", () => {
  test("先转义：模型输出里的 HTML 原样显示，不执行", () => {
    const h = mdHtml(`<img src=x onerror=alert(1)> **粗** <script>x</script>`);
    expect(h).not.toContain("<img");
    expect(h).not.toContain("<script");
    expect(h).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(h).toContain("<strong>粗</strong>");
  });
  test("链接只认 http(s)：javascript: 不变成 <a>；file:// 转为可交互的本地文件按钮且不裸露 file:///", () => {
    expect(mdHtml("[点我](javascript:alert(1))")).not.toContain("<a");
    expect(mdHtml("[文档](https://example.com/a)")).toContain(`<a href="https://example.com/a" target="_blank" rel="noopener">文档</a>`);
    const f = mdHtml("[architecture-overview.svg](file:///Users/dev/docs/architecture-overview.svg#L10)");
    expect(f).not.toContain("<a");
    expect(f).not.toContain("file:///");
    expect(f).toContain(`class="nx-local-file"`);
    expect(f).toContain(`data-local-file="/Users/dev/docs/architecture-overview.svg"`);
    expect(f).toContain(`data-local-line="10"`);
    expect(f).toContain(`title="/Users/dev/docs/architecture-overview.svg#L10"`);
    expect(f).toContain(`<span class="nx-lf-name">architecture-overview.svg</span>`);
    expect(f).toContain(`<span class="nx-lf-line mono">L10</span>`);
  });
  test("本地 file:// 支持裸链接、中文百分号编码、括号文件名、localhost 与 XSS 属性转义，拒绝远程主机", () => {
    const bare = mdHtml("已打包：file:///Users/dev/dist/release-v1.tar.gz。详情见 file://localhost/tmp/%E6%8A%A5%E5%91%8A.md#L3-L8，完成。");
    expect(bare).not.toContain("file:///");
    expect(bare).toContain(`data-local-file="/Users/dev/dist/release-v1.tar.gz"`);
    expect(bare).toContain(`data-file-kind="archive"`);
    expect(bare).toContain(`data-local-file="/tmp/报告.md"`);
    expect(bare).toContain(`data-local-line="3-8"`);
    expect(bare).toContain("。详情见 ");

    const parens = mdHtml("[归档 (终版).zip](file:///tmp/backup_(1).zip)");
    expect(parens).toContain(`data-local-file="/tmp/backup_(1).zip"`);

    const remote = mdHtml("[远程](file://evil.example/share/a.txt)");
    expect(remote).not.toContain("nx-local-file");
    expect(remote).toContain("<code>远程</code>");

    const xss = mdHtml(`[x](file:///tmp/a"onclick="alert(1))`);
    expect(xss).not.toContain(`onclick="alert`);
    expect(xss).toContain(`data-local-file="/tmp/a&quot;onclick=&quot;alert(1)"`);
  });
  test("助手回答的绝对路径复用本地文件按钮，保留标题、行号、普通网址与 file://", () => {
    const h = mdHtml([
      "- [插件](/Users/dev/workspace/wechat-extension/)",
      "[`报告`](/tmp/报告%20(2).md#L3-L8) · [网址](https://example.org/help)",
      String.raw`[源码](C:\work\src\demo.ts#L8) · [旧链接](file:///tmp/old.md) · file:///tmp/log.txt`,
    ].join("\n"), "交付文件");
    expect([...h.matchAll(/data-local-file="([^"]+)"/g)].map(m => m[1])).toEqual([
      "/Users/dev/workspace/wechat-extension", "/tmp/报告 (2).md", "C:/work/src/demo.ts", "/tmp/old.md", "/tmp/log.txt",
    ]);
    expect(h).toContain('<span class="nx-lf-name">报告</span>');
    expect(h).toContain('data-local-line="3-8"');
    expect(h).toContain('<a href="https://example.org/help" target="_blank" rel="noopener">网址</a>');
    expect(h).not.toMatch(/data-file-purpose|href="(?:file:|\/)/);
  });
  test("绝对路径按钮只认回答里的显式本地目标，排除代码、站内地址、远程主机及非法路径", () => {
    const link = "[文件](/tmp/demo.md)";
    expect(mdHtml(link)).not.toContain("data-local-file");
    for (const value of [
      "/tmp/demo.md", "`" + link + "`", "```md\n" + link + "\n```",
      ...["//host/share", "/%2Fhost/share", "/%5Cserver/file", "relative/a.txt", "../a.txt", "/tmp/%2e%2e/x",
        "/tmp/a%00.md", "/tmp/%E2%80%AEfoo", "/api/work/items", "/share/code/example123", "/?tab=work",
        "javascript:alert(1)", "data:text/html,hi"].map(p => "[标题](" + p + ")"),
    ]) {
      expect(mdHtml(value, "交付文件")).not.toMatch(/<button|<a /);
    }
    const escaped = mdHtml('[<img onerror=bad>](/tmp/a&quot;%22%20onclick=%22bad)', "交付文件");
    expect(escaped).toContain('data-local-file="/tmp/a&amp;quot;&quot; onclick=&quot;bad"');
    expect(escaped).not.toMatch(/<img|onclick="/);
  });
  test("助手输出的 Codex 文件标记保留路径原文、文件名与顺序，兼容属性顺序和 Windows 路径", () => {
    const answer = [
      '**文档** :codex-file-citation{path="/Users/dev/文档/报告 (2)#3%20.docx" purpose="output"}',
      '- :codex-file-citation{purpose="output" path="/tmp/报告 & **摘要**.pdf"}',
      String.raw`:codex-file-citation{path="D:\\test\\notes\\a.zip" purpose="output"}`,
      String.raw`:codex-file-citation{ purpose = "output" path = "C:\test\notes\b.csv" }`,
    ].join("\n");
    const h = mdHtml(answer, "交付文件");
    expect(h).not.toContain(":codex-file-citation");
    expect(h.match(/data-file-purpose="output"/g)).toHaveLength(4);
    expect(h.match(/>交付文件</g)).toHaveLength(4);
    expect([...h.matchAll(/data-local-file="([^"]+)"/g)].map(m => m[1])).toEqual([
      "/Users/dev/文档/报告 (2)#3%20.docx", "/tmp/报告 &amp; **摘要**.pdf",
      String.raw`D:\test\notes\a.zip`, String.raw`C:\test\notes\b.csv`,
    ]);
    expect(h).toContain('<span class="nx-lf-name">报告 (2)#3%20.docx</span>');
    expect(h).toContain('data-file-kind="archive"');
    expect(h).toContain('data-file-kind="sheet"');
    expect(h).toContain('<strong>文档</strong>');
    expect(h).not.toContain('<strong>摘要</strong>');
  });
  test("只解析显式交付物，代码、用户输入、非交付、畸形或非绝对路径保留原文", () => {
    const directive = ':codex-file-citation{path="/tmp/out.pdf" purpose="output"}';
    expect(mdHtml(directive)).not.toContain("data-local-file");
    for (const value of [
      "`" + directive + "`", "```txt\n" + directive + "\n```", "\\" + directive,
      "~~~example\n" + directive + "\n~~~", directive.replace("out.pdf", "out.pdf#L3"),
      directive.replace("output", "input"), directive.replace("output", "reference"),
      directive.replace("purpose", "path"), directive.replace('purpose="output"', ""),
      directive.replace("}", ' extra="oops"}'), directive.slice(0, -1),
      ...["a.txt", "C:relative", "//server/file", "\\\\server\\doc", "/a/../b", "/tmp/", "/", "/t\u0000.pdf", "/x\u202e.pdf", "https://host/test"].map(p => directive.replace("/tmp/out.pdf", p)),
    ]) {
      expect(mdHtml(value, "交付文件")).not.toContain("data-local-file");
    }
    expect(mdHtml("/tmp/out.pdf file:///tmp/a.zip", "交付文件")).not.toContain("data-file-purpose");
  });
  test("引用与列表代码不激活示例，匹配围栏结束后正常识别列表交付物", () => {
    const tag = ':codex-file-citation{path="/tmp/demo.pdf" purpose="output"}';
    const h = mdHtml([
      "> " + tag, "> ```", "> " + tag, "> ```",
      "- > " + tag, "- ````md", "  ```", "  ~~~~", "  ````text", "  " + tag, "  `````  ",
      "- " + tag.replace("demo", "final"),
    ].join("\n"), "交付文件");
    expect(h.match(/data-file-purpose/g)).toHaveLength(1);
    expect(h).toContain('data-local-file="/tmp/final.pdf"');
    expect(mdHtml("1. ~~~md\n   " + tag, "交付文件")).not.toContain("data-file-purpose");
    expect(mdHtml("~~~~\n~~~\n" + tag + "\n~~~~", "交付文件")).not.toContain("data-file-purpose");
  });
  test("链接里的交付标记保留字面量，无嵌套按钮或内部占位符", () => {
    const tag = ':codex-file-citation{path="/tmp/<报告> (2).pdf" purpose="output"}';
    for (const target of ["https://example.invalid", "file:///tmp/a_(1).md", "/tmp/a_(1).md"]) {
      for (const link of ["[" + tag + "](" + target + ")", "[链接](" + target + "/" + tag + ")"]) {
        const h = mdHtml(link, "交付文件");
        expect(h).toContain(esc(link));
        expect(h).not.toMatch(/[\u0000\u0001]|<button|<a /);
      }
    }
  });
  test("交付路径与翻译均转义，内容不能伪造第二个按钮或属性", () => {
    const directive = String.raw`:codex-file-citation{path="/tmp/<img src=x>\" onclick=\"bad.pdf" purpose="output"}`;
    const h = mdHtml(directive, "Output <script>");
    expect(h).toContain('data-local-file="/tmp/&lt;img src=x&gt;&quot; onclick=&quot;bad.pdf"');
    expect(h).not.toContain('onclick="');
    expect(h).not.toContain("<img");
    expect(h).not.toContain("<script");
    expect(mdHtml(directive + "\u00010\u0001", "交付文件")).not.toContain("data-file-purpose");
  });
  test("parseLocalFileUri：规范化本地路径、解码百分号与行号范围，拒绝远程主机", () => {
    expect(parseLocalFileUri("file://evil.example/a.txt")).toBeNull();
    expect(parseLocalFileUri("file:///Users/dev/a%20b.tar.gz")).toEqual({ path: "/Users/dev/a b.tar.gz", name: "a b.tar.gz" });
    expect(parseLocalFileUri("file://localhost/tmp/report.md#L10-L25")).toEqual({
      path: "/tmp/report.md",
      name: "report.md",
      lineStart: 10,
      lineEnd: 25,
      lineLabel: "L10-L25",
    });
  });
  test("裸链接遇到全角标点截断，句尾半角标点不算进去", () => {
    const h = mdHtml("见 https://example.com/x。然后 https://a.b/c).");
    expect(h).toContain(`href="https://example.com/x"`);
    expect(h).toContain(`href="https://a.b/c"`);
  });
  test("行内代码里的星号不被当粗体", () => {
    expect(mdHtml("`a**b**c`")).toContain("<code>a**b**c</code>");
  });
  test("围栏代码块（没闭合也吃到结尾）、表格、列表、标题、引用、分隔线", () => {
    const h = mdHtml("# 标题\n\n- 一\n- 二\n\n1. 甲\n2. 乙\n\n> 引用\n\n---\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n```\n<x>\n");
    expect(h).toContain(`<div class="md-h1">标题</div>`);
    expect(h).toContain("<ul><li>一</li><li>二</li></ul>");
    expect(h).toContain("<ol><li>甲</li><li>乙</li></ol>");
    expect(h).toContain("<blockquote>引用</blockquote>");
    expect(h).toContain("<hr>");
    expect(h).toContain("<thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody>");
    expect(h).toContain(`<pre class="md-code">&lt;x&gt;\n</pre>`);
  });
  test("连续空行只留一个间隔；空输入不炸", () => {
    expect(mdHtml("a\n\n\n\nb").match(/md-gap/g)?.length).toBe(1);
    expect(mdHtml(null)).toBe(`<div class="md"><div class="md-gap"></div></div>`);   // 同旧实现：空串是一行空行
  });
  test("多级嵌套有序/无序混合列表与同级切换不拍平；普通短消息保留自然换行", () => {
    const nested = mdHtml([
      "1. **重构区块**（定位 `web/src/calendar/`）：",
      "   - **统一卡片壳**：保持同款底色",
      "   - **规整行结构**：",
      "     - 左侧：任务名",
      "     - 右侧：操作区",
      "2. **验证与验收**：",
      "   - 跑 `./verify.sh`",
    ].join("\n"));
    expect(nested).toBe(
      `<div class="md"><ol>` +
      `<li><strong>重构区块</strong>（定位 <code>web/src/calendar/</code>）：` +
      `<ul><li><strong>统一卡片壳</strong>：保持同款底色</li>` +
      `<li><strong>规整行结构</strong>：<ul><li>左侧：任务名</li><li>右侧：操作区</li></ul></li></ul></li>` +
      `<li><strong>验证与验收</strong>：<ul><li>跑 <code>./verify.sh</code></li></ul></li>` +
      `</ol></div>`,
    );
    expect(mdHtml("- 无序项\n1. 有序项\n\n3. 续号项")).toContain(`<ul><li>无序项</li></ul><ol><li>有序项</li></ol><div class="md-gap"></div><ol start="3"><li>续号项</li></ol>`);
    expect(mdHtml("顺便看下窄屏间距\n谢谢")).toBe(`<div class="md"><div class="md-p">顺便看下窄屏间距</div><div class="md-p">谢谢</div></div>`);
  });
});

describe("splitUserText", () => {
  test("拆出带图消息开头的 📎×N 前缀并清掉紧跟的空行；普通消息与正文内符号原样保留", () => {
    expect(splitUserText("📎×1 背景：修复排期卡片")).toEqual({ attachments: 1, body: "背景：修复排期卡片", files: [] });
    expect(splitUserText("📎 ×2\n\n## 目标\n- 第一项")).toEqual({ attachments: 2, body: "## 目标\n- 第一项", files: [] });
    expect(splitUserText("📎×3")).toEqual({ attachments: 3, body: "", files: [] });
    expect(splitUserText("普通短消息，文中提到 📎×1 不拆")).toEqual({ attachments: 0, body: "普通短消息，文中提到 📎×1 不拆", files: [] });
  });

  test("拆出末尾 [附件] 绝对路径清单：支持中文/空格/括号文件名、多附件、无扩展名与类型归类", () => {
    const single = "看看这个文件\n\n[附件]\n- /Users/dev/workspace/ownward/data/uploads/20261207-5puz/安全事件时间线报告.docx (434KB)";
    expect(splitUserText(single)).toEqual({
      attachments: 0,
      body: "看看这个文件",
      files: [{
        path: "/Users/dev/workspace/ownward/data/uploads/20261207-5puz/安全事件时间线报告.docx",
        name: "安全事件时间线报告.docx",
        size: "434 KB",
        ext: "DOCX",
        kind: "doc",
      }],
    });

    const multi = [
      "请对比下面几份材料",
      "",
      "[附件]",
      "- /Users/dev/data/uploads/sent-1/Q4 报告 (终稿) (2).pdf (1.4MB)",
      "- /Users/dev/data/uploads/sent-1/营收明细.xlsx (86KB)",
      "- /Users/dev/data/uploads/sent-1/deploy.ts (12KB)",
      "- /Users/dev/data/uploads/sent-1/logs.tar.gz (5.0MB)",
      "- /Users/dev/data/uploads/sent-1/Makefile (1KB)",
    ].join("\n");
    const parsed = splitUserText(multi);
    expect(parsed.body).toBe("请对比下面几份材料");
    expect(parsed.files.map((f) => [f.name, f.size, f.ext, f.kind])).toEqual([
      ["Q4 报告 (终稿) (2).pdf", "1.4 MB", "PDF", "doc"],
      ["营收明细.xlsx", "86 KB", "XLSX", "sheet"],
      ["deploy.ts", "12 KB", "TS", "code"],
      ["logs.tar.gz", "5.0 MB", "GZ", "archive"],
      ["Makefile", "1 KB", "", "file"],
    ]);
  });

  test("兼容纯附件消息与图片+文件混发（含纯图片+文件无正文）", () => {
    expect(splitUserText("\n\n[附件]\n- /Users/dev/data/uploads/t1/演示.pptx (2.3MB)")).toEqual({
      attachments: 0,
      body: "",
      files: [{
        path: "/Users/dev/data/uploads/t1/演示.pptx",
        name: "演示.pptx",
        size: "2.3 MB",
        ext: "PPTX",
        kind: "slide",
      }],
    });

    expect(splitUserText("📎×2 结合截图看报告\n\n[附件]\n- /Users/dev/data/uploads/t1/报告.docx (434KB)")).toEqual({
      attachments: 2,
      body: "结合截图看报告",
      files: [{
        path: "/Users/dev/data/uploads/t1/报告.docx",
        name: "报告.docx",
        size: "434 KB",
        ext: "DOCX",
        kind: "doc",
      }],
    });

    expect(splitUserText("📎×1 \n\n[附件]\n- /Users/dev/data/uploads/t1/demo.mp4 (12.0MB)")).toEqual({
      attachments: 1,
      body: "",
      files: [{
        path: "/Users/dev/data/uploads/t1/demo.mp4",
        name: "demo.mp4",
        size: "12.0 MB",
        ext: "MP4",
        kind: "media",
      }],
    });
  });

  test("防误判：手写 [附件]、相对路径、缺大小、代码块内、非末尾或无空行分隔均保持原文", () => {
    const cases = [
      "请在邮件末尾注明 [附件]",
      "内容如下\n\n[附件]\n- 需求文档.docx (434KB)",
      "内容如下\n\n[附件]\n- /Users/dev/data/uploads/t1/需求文档.docx",
      "内容如下\n\n[附件]\n- /Users/dev/data/uploads/t1/a.docx (434KB)\n- 普通条目",
      "截图现象：\n\n[附件]\n- /Users/dev/data/uploads/t1/a.docx (434KB)\n\n这个能优化一下吗",
      "示例：\n```txt\n[附件]\n- /Users/dev/data/uploads/t1/a.docx (434KB)\n```",
      "未闭合示例：\n```txt\n\n[附件]\n- /Users/dev/data/uploads/t1/a.docx (434KB)",
      "紧挨上一行\n[附件]\n- /Users/dev/data/uploads/t1/a.docx (434KB)",
    ];
    for (const c of cases) {
      expect(splitUserText(c)).toEqual({ attachments: 0, body: c, files: [] });
    }
  });
});

test("esc / safeUrl / safeTaskImageUrl", () => {
  expect(esc(`<a href="x">'&`)).toBe("&lt;a href=&quot;x&quot;&gt;&#39;&amp;");
  expect(safeUrl("javascript:alert(1)")).toBe("");
  expect(safeUrl(" https://x.y ")).toBe("https://x.y");
  expect(safeTaskImageUrl("/api/agent-image/t1/0123456789abcdef.png")).toBe("/api/agent-image/t1/0123456789abcdef.png");
  expect(safeTaskImageUrl("https://evil/x.png")).toBe("");
  expect(safeTaskImageUrl("/api/agent-image/../x/0123456789abcdef.png")).toBe("");
});
