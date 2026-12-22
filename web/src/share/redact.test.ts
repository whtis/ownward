// 分享图的纯函数：脱敏（预期表 test/share-redact-cases.ts，规则 12）、Markdown 分块、行内、折行、选择逻辑。
import { describe, expect, test } from "bun:test";
import { redact } from "./redact.ts";
import { REDACT_EXACT, REDACT_SENTENCE } from "../../../test/share-redact-cases.ts";
import { blocks, inline, wrap } from "./text.ts";
import { cardKey, defaultPicks, defaultShareTitle, fileName, pickables, toCard } from "./model.ts";

describe("脱敏（默认开）：预期表与旧 web 共用 test/share-redact-cases.ts（规则 12）", () => {
  test("一整句：路径 / key=value / Bearer / password 全遮", () => {
    const r = redact(REDACT_SENTENCE.input);
    for (const x of REDACT_SENTENCE.mustHide) expect(r).not.toContain(x);
    for (const x of REDACT_SENTENCE.mustKeep) expect(r).toContain(x);
  });
  test("逐条（含评审 M3 补的 /private/var、/root、C:\\Users、_sk-ant、glpat-、私钥块、Basic、URL 口令、Slack webhook、带空格的口令）", () => {
    const bad = REDACT_EXACT.filter(([i, o]) => redact(i) !== o).map(([i, o]) => `${JSON.stringify(i)} → ${JSON.stringify(redact(i))}（应为 ${JSON.stringify(o)}）`);
    expect(bad).toEqual([]);
  });
  test("空值", () => { expect(redact(undefined)).toBe(""); expect(redact(null)).toBe(""); });
});

describe("Markdown 分块 / 行内 / 折行（样例搬自 V2 旧 web 的 share-card.test.ts）", () => {
  test("块类型", () => {
    expect(blocks("# T\n段落一\n第二行\n\n- a\n1. b\n> q\n\n```js\nx()\n```\n| a | b |\n|---|---|\n| 1 | 2 |\n---").map((b) => b.type)).toEqual(["h", "p", "li", "li", "quote", "code", "table", "hr"]);
    expect(blocks("- [ ] 待办\n- [x] 完成").map((b) => (b as { mark: string }).mark)).toEqual(["☐", "☑"]);
  });
  test("粗体里的 code 不露反引号", () => {
    expect(inline("前 **默认 `standard`** 后").map((r) => r.text).join("|")).toBe("前 |默认 standard| 后");
    expect(inline("看 [文档](https://x.y) 和 https://a.b/c").map((r) => r.style)).toEqual(["body", "link", "body", "link"]);
  });
  test("中英混排折行不超宽、行首不放收尾标点", () => {
    const m = (s: string) => [...s].length * 10;
    const lines = wrap(m, [{ text: "这是一段很长的中文混着 English words 和 supercalifragilisticexpialidocious-very-long-token 的文字，需要被折成多行。", style: "body" }], 200);
    expect(Math.max(...lines.map((l) => l.w))).toBeLessThanOrEqual(200);
    expect(lines.length).toBeGreaterThan(2);
    for (const l of lines.slice(1)) expect(/^[，。]/.test(l.segs[0]?.text || "")).toBe(false);
  });
});

describe("选择逻辑", () => {
  const msgs = [{ role: "user", text: "q1" }, { role: "tool", text: "ls" }, { role: "assistant", text: "a1" }, { role: "user", text: "q2" }, { role: "assistant", text: "a2" }];
  test("可选的只有主对话里的问与答；绝对下标带上 omitted", () => {
    const p = pickables(msgs, 10);
    expect(p.map((x) => [x.i, x.role])).toEqual([[10, "user"], [12, "assistant"], [13, "user"], [14, "assistant"]]);
    // 一段中途的旁白（后面还有工具调用）进过程、不给选：选了也在主对话里看不见
    expect(pickables([{ role: "user", text: "q" }, { role: "assistant", text: "我先看看" }, { role: "tool", text: "ls" }, { role: "assistant", text: "结论" }]).map((x) => x.text)).toEqual(["q", "结论"]);
  });
  test("默认最近一问一答；没有回答只选最后一问", () => {
    expect(defaultPicks(pickables(msgs, 10))).toEqual([13, 14]);
    expect(defaultPicks(pickables([{ role: "user", text: "only" }]))).toEqual([0]);
    expect(defaultPicks([])).toEqual([]);
  });
  test("toCard 按会话顺序", () => {
    const p = pickables(msgs);
    expect(toCard(p, [4, 0]).map((x) => x.text)).toEqual(["q1", "a2"]);
  });
  test("文件名", () => { expect(fileName(new Date(2026, 10, 4, 9, 5))).toBe("ownward-20261104-0905.png"); });
});

describe("分享图默认标题", () => {
  const reply = (text: string) => defaultShareTitle([{ role: "assistant", text }]);
  test("从回复开头提取短标题，保留完整标识符，不拿下面的小标题", () => {
    expect(reply("“汇总接口”就是周报平台的 **weekly-summary（按周统计报名人数）接口**。\n\n## 它是什么"))
      .toBe("“汇总接口”就是周报平台的 weekly-summary");
    expect(reply("好的。\n## `weekly-summary` 超时原因\n\n说明")).toBe("weekly-summary 超时原因");
  });
  test("跳过裸链接，Markdown 链接只用标签，先脱敏再截断", () => {
    expect(reply("https://example.org/share/private/abc\n[报名人数](https://example.org/share/private/def) 如何计算？")).toBe("报名人数 如何计算");
    expect(reply("为什么超时？资料见 https://example.org/report")).toBe("为什么超时");
    expect(reply("https://example.org/report?ref=private")).toBe("");
    expect(reply("[导出](https://example.org/report(123)/private/abc)")).toBe("");
    expect(reply("这次使用的密钥 sk-" + "a".repeat(60) + "\n\n**新的调用方式**")).toBe("新的调用方式");
  });
  test("Markdown 标记隔开的密钥字段在取题前再次脱敏", () => {
    expect(reply("**token**: abcdefghijklmnopqrstuvwxyz")).toBe("");
    expect(reply("**Bearer** abcdefghijklmnopqrstuvwxyz\n\n授权说明")).toBe("授权说明");
  });
  test("空选区、纯链接、附件和代码块都不补入别处的标题", () => {
    expect(defaultShareTitle([])).toBe("");
    for (const s of ["<https://example.org/private/path>", "**www.example.org**", "/share/code/abc#code=123", "~~~ts\nconst key = 1\n~~~", "---\n…"]) {
      expect(reply(s)).toBe("");
    }
    expect(defaultShareTitle([{ role: "user", text: "📎×1\n\n[附件]\n- /Users/alice/report.pdf (34KB)" }])).toBe("");
  });
  test("所选提问无主题时用同在图中的回答", () => {
    expect(defaultShareTitle([{ role: "user", text: "继续" }, { role: "assistant", text: "## 排查步骤" }])).toBe("排查步骤");
  });
});

test("评审 L6 cardKey：同长度不同内容的键不同；同内容同键；角色也算进去", () => {
  const a = [{ role: "user", text: "改成蓝色" }], b = [{ role: "user", text: "改成红色" }];
  expect(cardKey(a)).not.toBe(cardKey(b));
  expect(cardKey(a)).toBe(cardKey([{ role: "user", text: "改成蓝色" }]));
  expect(cardKey(a)).not.toBe(cardKey([{ role: "assistant", text: "改成蓝色" }]));
  expect(cardKey([{ role: "user", text: "ab" }, { role: "user", text: "c" }])).not.toBe(cardKey([{ role: "user", text: "a" }, { role: "user", text: "bc" }]));
});
