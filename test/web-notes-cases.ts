// 笔记阅读视图 / 编辑器纯函数的共享预期表（规则 12：几端各一份实现，就用同一张表）。
// web 那一列：web/src/notes/model.test.ts 测 notes/model.ts（V2 旧 web 的 src/web-notes.test.ts 那一列随旧 web 在 V3 删掉）。
// 移动端以后做笔记编辑，照这张表加一列。只放数据，不放断言逻辑。

export const FILES = [
  { path: "/v/work/projects/desk/README.md", name: "README", dir: "work/projects/desk", mtime: 3 },
  { path: "/v/work/projects/voice-bot/README.md", name: "README", dir: "work/projects/voice-bot", mtime: 2 },
  { path: "/v/notes/想法.md", name: "想法", dir: "notes", mtime: 1 },
  { path: "/v/notes/deep/想法.md", name: "想法", dir: "notes/deep", mtime: 0 },
];
export const FROM = { path: "/v/work/inbox/2026-09-21.md", dir: "work/inbox" };

// 一篇把各种块型都塞进去的笔记：frontmatter、围栏里的假标题/假待办、表格、引用、有序列表、CRLF
export const DOC = [
  "---", "tags:", "  - ownward", "  - 笔记", "status: \"draft\"", "---",
  "# 标题一", "- [ ] 第一件", "- [x] 第二件", "", "```md", "# 围栏里的标题", "- [ ] 围栏里的待办", "```",
  "| a | b |", "|---|---|", "| [[README|x]] | 2 |", "> - [ ] 引用里的不算", "##### 五级标题", "1. [ ] 有序待办",
  "  - [X] 缩进待办", "- [ ]", "#不是标题",
].join("\n");

export const FRONTMATTER = {
  props: [["tags", "ownward, 笔记"], ["status", "draft"]] as [string, string][],
  bodyStart: 6,
  /** 这些开头不算 frontmatter（props 必须是 null） */
  notFrontmatter: ["--- not fm\n# x", "---\nno end"],
};

/** DOC 的大纲（[level, text]）、阅读视图里 data-h 的序号、复选框（是否勾上）、每个待办所在的行 */
export const DOC_OUTLINE: [number, string][] = [[1, "标题一"], [5, "五级标题"]];
export const DOC_HEADING_INDEXES = [0, 1];
export const DOC_BOXES = [false, true, false, true, false];
export const DOC_TASK_LINES = [7, 8, 19, 20, 21];
/** ntToggleTask(DOC, n) 之后第 line 行应当变成 text */
export const DOC_TOGGLES: { n: number; line: number; text: string }[] = [
  { n: 0, line: 7, text: "- [x] 第一件" },
  { n: 3, line: 20, text: "  - [ ] 缩进待办" },
];
/** 越界的序号：原文不变 */
export const DOC_TOGGLE_OUT_OF_RANGE = 99;

/** 换行符：大纲 / 序号对得上，翻转只改那一个字符、每行原来的换行符不变 */
export const EOL_CASES: { name: string; text: string; outline: string[]; headings: number; tasks?: number; toggles: { n: number; out: string }[] }[] = [
  { name: "CRLF", text: "# 一\r\n- [ ] a\r\n## 二\r\n", outline: ["一", "二"], headings: 2, toggles: [{ n: 0, out: "# 一\r\n- [x] a\r\n## 二\r\n" }] },
  { name: "bare CR", text: "# 一\r- [ ] a\r\n## 二\n- [x] b", outline: ["一", "二"], headings: 2, tasks: 2,
    toggles: [{ n: 1, out: "# 一\r- [ ] a\r\n## 二\n- [ ] b" }, { n: 0, out: "# 一\r- [x] a\r\n## 二\n- [x] b" }] },
];

/** 双链解析（Obsidian 口径）：[目标, 当前目录, 期望路径] */
export const LINK_CASES: [string, string, string | null][] = [
  ["work/projects/desk/README", "x", "/v/work/projects/desk/README.md"],
  ["desk/readme", "x", "/v/work/projects/desk/README.md"],
  ["想法", "notes/deep", "/v/notes/deep/想法.md"],
  ["想法", "elsewhere", "/v/notes/想法.md"],
  ["没有这篇", "x", null],
];
export const JOIN_REL_CASES: [string, string, string | null][] = [["work/inbox", "../projects/desk/README.md", "work/projects/desk/README"]];

/** 渲染：链接、缺失链接、图片、行内代码与转义 */
export const RENDER_INPUT = [
  "见 [[work/projects/voice-bot/README|voice-bot]] 与 [[没有这篇]] 和 [[#现状]]",
  "![[Pasted image 1.png|300]] ![外链](https://img.example.com/a.png) ![坏](javascript:alert(1))",
  "[相对](../projects/desk/README.md#现状) `[[不解析]]`",
  "https://a.com/x[[想法]]",
  "[[<img src=x onerror=alert(1)>]]",
].join("\n");
export const RENDER_CONTAINS = [
  'data-note="/v/work/projects/voice-bot/README.md">voice-bot</a>',
  'data-missing="true" data-target="没有这篇"',
  'data-note="/v/work/inbox/2026-09-21.md" data-heading="现状">#现状</a>',
  'src="/api/vault/asset?ref=Pasted%20image%201.png&amp;from=%2Fv%2Fwork%2Finbox%2F2026-09-21.md"',
  'width="300"',
  'src="https://img.example.com/a.png"',
  'referrerpolicy="no-referrer"',
  'data-note="/v/work/projects/desk/README.md" data-heading="现状">相对</a>',
  "<code>[[不解析]]</code>",
  '<a href="https://a.com/x" target="_blank" rel="noopener">https://a.com/x</a><a href="#" class="nt-link"',
];
export const RENDER_NOT_CONTAINS = ["javascript:", "<img src=x"];
/** 渲染产物里不许残留占位用的私用区字符 */
export const RENDER_NO_PUA = /[-]/;

/** 回车续写列表 / Tab 缩进：[value, caret, 期望] */
export const LIST_ENTER_CASES: [string, number, unknown][] = [
  ["- [x] done\n3. third\n- ", 10, { from: 10, to: 10, text: "\n- [ ] " }],
  ["- [x] done\n3. third\n- ", 19, { from: 19, to: 19, text: "\n4. " }],
  ["- [x] done\n3. third\n- ", 22, { from: 20, to: 22, text: "" }],   // 空项回车 = 结束列表
  ["plain", 5, null],
];
export const LIST_INDENT_CASES: [string, number, boolean, unknown][] = [
  ["- a", 3, false, { from: 0, to: 0, text: "  ", caret: 5 }],
  ["  - a", 5, true, { from: 0, to: 2, text: "", caret: 3 }],
  ["- a", 3, true, { noop: true }],
  ["text", 2, false, null],
];

/** 搜索高亮：先切词再各自转义 */
export const MARK_CASES: [string, string[], string][] = [["a <b> AB", ["ab", "<b"], "a <mark>&lt;b</mark>&gt; <mark>AB</mark>"]];
