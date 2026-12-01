// md.ts（旧 web/app.js mdHtml 的移植）：先转义再组装——安全性那几条是硬要求，排版那几条防移植走样。
import { describe, expect, test } from "bun:test";
import { esc, mdHtml, safeTaskImageUrl, safeUrl, splitUserText } from "./md.ts";

describe("mdHtml", () => {
  test("先转义：模型输出里的 HTML 原样显示，不执行", () => {
    const h = mdHtml(`<img src=x onerror=alert(1)> **粗** <script>x</script>`);
    expect(h).not.toContain("<img");
    expect(h).not.toContain("<script");
    expect(h).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(h).toContain("<strong>粗</strong>");
  });
  test("链接只认 http(s)：javascript: 不变成 <a>；file:// 收成带路径提示的行内代码标签", () => {
    expect(mdHtml("[点我](javascript:alert(1))")).not.toContain("<a");
    expect(mdHtml("[文档](https://example.com/a)")).toContain(`<a href="https://example.com/a" target="_blank" rel="noopener">文档</a>`);
    const f = mdHtml("[architecture-overview.svg](file:///Users/dev/docs/architecture-overview.svg#L10)");
    expect(f).not.toContain("<a");
    expect(f).not.toContain("file:///");
    expect(f).toContain(`<code title="/Users/dev/docs/architecture-overview.svg#L10">architecture-overview.svg</code>`);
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
    expect(splitUserText("📎×1 背景：修复排期卡片")).toEqual({ attachments: 1, body: "背景：修复排期卡片" });
    expect(splitUserText("📎 ×2\n\n## 目标\n- 第一项")).toEqual({ attachments: 2, body: "## 目标\n- 第一项" });
    expect(splitUserText("📎×3")).toEqual({ attachments: 3, body: "" });
    expect(splitUserText("普通短消息，文中提到 📎×1 不拆")).toEqual({ attachments: 0, body: "普通短消息，文中提到 📎×1 不拆" });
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
