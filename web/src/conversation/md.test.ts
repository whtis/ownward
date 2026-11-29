// md.ts（旧 web/app.js mdHtml 的移植）：先转义再组装——安全性那几条是硬要求，排版那几条防移植走样。
import { describe, expect, test } from "bun:test";
import { esc, mdHtml, safeTaskImageUrl, safeUrl } from "./md.ts";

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
});

test("esc / safeUrl / safeTaskImageUrl", () => {
  expect(esc(`<a href="x">'&`)).toBe("&lt;a href=&quot;x&quot;&gt;&#39;&amp;");
  expect(safeUrl("javascript:alert(1)")).toBe("");
  expect(safeUrl(" https://x.y ")).toBe("https://x.y");
  expect(safeTaskImageUrl("/api/agent-image/t1/0123456789abcdef.png")).toBe("/api/agent-image/t1/0123456789abcdef.png");
  expect(safeTaskImageUrl("https://evil/x.png")).toBe("");
  expect(safeTaskImageUrl("/api/agent-image/../x/0123456789abcdef.png")).toBe("");
});
