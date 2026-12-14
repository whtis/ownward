// 笔记纯函数：预期表在 test/web-notes-cases.ts（规则 12；旧 web 那一列 V3 已删）。
// 阅读视图的待办 / 标题序号必须与 ntToggleTask / ntOutline 一一对应——两端各一份实现，同一张表。
import { describe, expect, test } from "bun:test";
import {
  DOC, DOC_BOXES, DOC_HEADING_INDEXES, DOC_OUTLINE, DOC_TASK_LINES, DOC_TOGGLES, DOC_TOGGLE_OUT_OF_RANGE, EOL_CASES, FILES, FROM, FRONTMATTER,
  JOIN_REL_CASES, LINK_CASES, LIST_ENTER_CASES, LIST_INDENT_CASES, MARK_CASES, RENDER_CONTAINS, RENDER_INPUT, RENDER_NOT_CONTAINS, RENDER_NO_PUA,
} from "../../../test/web-notes-cases.ts";
import { absFromRel, buildTree, expandVaultList, fileOf, nameMatches, noteRelPath, noteRoute, ntFrontmatter, ntJoinRel, ntListEnter, ntListIndent, ntMark, ntOutline, ntRender, ntResolveLink, ntStore, ntToggleTask, relFromAbs } from "./model.ts";

const files = FILES, from = FROM;

describe("共享表：与 旧 web/notes.js 同一口径", () => {
  test("frontmatter 收进属性，大纲 / 待办都跳过它", () => {
    const fm = ntFrontmatter(DOC);
    expect(fm.props).toEqual(FRONTMATTER.props);
    expect(fm.bodyStart).toBe(FRONTMATTER.bodyStart);
    for (const s of FRONTMATTER.notFrontmatter) expect(ntFrontmatter(s).props).toBeNull();
  });

  test("阅读视图的标题 / 复选框与大纲 / 翻转一一对应", () => {
    const html = ntRender(DOC, from, files);
    expect(ntOutline(DOC).map((h) => [h.level, h.text])).toEqual(DOC_OUTLINE);
    expect([...html.matchAll(/data-h="(\d+)"/g)].map((m) => +m[1])).toEqual(DOC_HEADING_INDEXES);
    expect([...html.matchAll(/data-task="(\d+)"( checked)?/g)].map((m) => !!m[2])).toEqual(DOC_BOXES);
    const lines = DOC.split("\n");
    DOC_TASK_LINES.forEach((line, n) => {
      const next = ntToggleTask(DOC, n).split("\n");
      expect(next.filter((l, i) => l !== lines[i]).length).toBe(1);
      expect(next[line]).not.toBe(lines[line]);
    });
    for (const c of DOC_TOGGLES) expect(ntToggleTask(DOC, c.n).split("\n")[c.line]).toBe(c.text);
    expect(ntToggleTask(DOC, DOC_TOGGLE_OUT_OF_RANGE)).toBe(DOC);
  });

  for (const c of EOL_CASES) test(`${c.name}：大纲 / 序号对得上，翻转保留每行原来的换行符`, () => {
    expect(ntOutline(c.text).map((h) => h.text)).toEqual(c.outline);
    expect([...ntRender(c.text, from, files).matchAll(/data-h=/g)].length).toBe(c.headings);
    if (c.tasks !== undefined) expect([...ntRender(c.text, from, files).matchAll(/data-task=/g)].length).toBe(c.tasks);
    for (const tg of c.toggles) expect(ntToggleTask(c.text, tg.n)).toBe(tg.out);
  });

  test("双链按 Obsidian 口径解析", () => {
    for (const [target, dir, want] of LINK_CASES) expect(ntResolveLink(files, target, dir)).toBe(want);
    for (const [dir, href, want] of JOIN_REL_CASES) expect(ntJoinRel(dir, href)).toBe(want);
  });

  test("渲染：链接、缺失链接、图片、行内代码与转义", () => {
    const html = ntRender(RENDER_INPUT, from, files);
    for (const want of RENDER_CONTAINS) expect(html).toContain(want);
    for (const bad of RENDER_NOT_CONTAINS) expect(html).not.toContain(bad);
    expect(html).not.toMatch(RENDER_NO_PUA);
    // 新前端不写内联事件处理器（图片失败由页面捕获阶段的 error 监听接）
    expect(html).not.toMatch(/\son[a-z]+="/i);
  });

  test("列表续写与缩进", () => {
    for (const [v, caret, want] of LIST_ENTER_CASES) expect(ntListEnter(v, caret)).toEqual(want as never);
    for (const [v, caret, out, want] of LIST_INDENT_CASES) expect(ntListIndent(v, caret, out)).toEqual(want as never);
  });

  test("搜索高亮先切词再转义", () => {
    for (const [text, terms, want] of MARK_CASES) expect(ntMark(text, terms)).toBe(want);
  });

  test("本机小仓库：淘汰最旧、坏数据当空、写满回 false", () => {
    const data = new Map<string, string>();
    let full = false;
    const storage = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => { if (full) throw new Error("quota"); data.set(k, v); } };
    const s = ntStore<{ text: string }>(storage, "k", 2);
    s.set("a", { text: "1" }); s.set("b", { text: "2" }); s.set("c", { text: "3" });
    expect(s.get("a")).toBeNull();
    expect(ntStore<{ text: string }>(storage, "k", 2).get("c")!.text).toBe("3");
    full = true;
    expect(s.set("d", { text: "4" })).toBe(false);
    data.set("k", "{");
    expect(ntStore(storage, "k", 2).get("c")).toBeNull();
  });
});

describe("新前端的地址 ↔ 路径", () => {
  test("相对路径进地址、绝对路径回服务端；越界和非 md 不认", () => {
    expect(relFromAbs("/v", "/v/work/inbox/a.md")).toBe("work/inbox/a.md");
    expect(relFromAbs("/v", "/vault-evil/a.md")).toBe("");
    expect(absFromRel("/v", "work/a.md")).toBe("/v/work/a.md");
    expect(absFromRel("/v", "/work/a.md")).toBe("/v/work/a.md");
    expect(absFromRel("/v", "../etc/passwd.md")).toBe("");
    expect(absFromRel("/v", "a.txt")).toBe("");
    expect(absFromRel("", "a.md")).toBe("");
    expect(relFromAbs("/v/", "/v/work/memory/goals.md")).toBe("work/memory/goals.md");
    expect(noteRelPath("/v", "/v/work/memory/goals.md")).toBe("work/memory/goals.md");
    expect(noteRelPath("/v", "work/memory/goals.md")).toBe("work/memory/goals.md");
    expect(noteRelPath("/v", "/vault-evil/goals.md")).toBe("");
    expect(noteRelPath("/v", "/v/work/../secret.md")).toBe("");
    expect(noteRelPath("/v", "work/goals.txt")).toBe("");
    expect(noteRoute("/v", "/v/work/memory/goals.md")).toEqual({ tab: "notes", path: "work/memory/goals.md", item: null });
    expect(noteRoute("", "/v/work/memory/goals.md")).toEqual({ tab: "notes", path: null, item: "/v/work/memory/goals.md" });

    // Windows 盘符绝对路径与反斜杠兼容
    const winVault = "C:\\Users\\Alice\\Documents\\ownward-vault";
    expect(relFromAbs(winVault, "C:\\Users\\Alice\\Documents\\ownward-vault\\work\\inbox\\a.md")).toBe("work/inbox/a.md");
    expect(relFromAbs(winVault, "c:\\Users\\Alice\\Documents\\ownward-vault\\notes\\daily.md")).toBe("notes/daily.md");
    expect(relFromAbs(winVault, "C:\\Users\\Alice\\Documents\\ownward-vault-evil\\a.md")).toBe("");
    expect(absFromRel(winVault, "work/inbox/a.md")).toBe("C:\\Users\\Alice\\Documents\\ownward-vault\\work\\inbox\\a.md");
    expect(noteRelPath(winVault, "C:\\Users\\Alice\\Documents\\ownward-vault\\work\\goals.md")).toBe("work/goals.md");
    expect(noteRelPath(winVault, "C:\\Users\\Alice\\other\\goals.md")).toBe("");
    expect(fileOf(new Map(), winVault, "C:\\Users\\Alice\\Documents\\ownward-vault\\notes\\deep\\想法.md")).toEqual({
      path: "C:\\Users\\Alice\\Documents\\ownward-vault\\notes\\deep\\想法.md",
      name: "想法",
      dir: "notes/deep",
      mtime: 0,
    });
  });
  test("列表里没有的篇目按路径推出名字和目录；树与名字过滤", () => {
    expect(fileOf(new Map(), "/v", "/v/notes/deep/想法.md")).toEqual({ path: "/v/notes/deep/想法.md", name: "想法", dir: "notes/deep", mtime: 0 });
    const tree = buildTree(files);
    expect(Object.keys(tree.dirs).sort()).toEqual(["notes", "work"]);
    expect(tree.dirs.notes.files.map((f) => f.name)).toEqual(["想法"]);
    expect(nameMatches(files, "desk read").map((f) => f.path)).toEqual(["/v/work/projects/desk/README.md"]);
  });
});

describe("紧凑列表展开（W8-B2）", () => {
  test("root + dir + name + .md 拼回绝对路径，mtime 秒 → 毫秒；根目录下的篇目不多一个斜杠", () => {
    const files = expandVaultList({ root: "/v", dirs: ["work/inbox", ""], files: [[0, "2026-11-04", 1_793_800_000], [1, "README", 5]] });
    expect(files).toEqual([
      { path: "/v/work/inbox/2026-11-04.md", name: "2026-11-04", dir: "work/inbox", mtime: 1_793_800_000_000 },
      { path: "/v/README.md", name: "README", dir: "", mtime: 5000 },
    ]);
    expect(expandVaultList({ root: "/", dirs: ["a"], files: [[0, "x", 1]] })[0].path).toBe("/a/x.md");
    expect(expandVaultList({ root: "C:\\Users\\Alice\\vault", dirs: ["work/inbox", ""], files: [[0, "note", 10], [1, "README", 2]] })).toEqual([
      { path: "C:\\Users\\Alice\\vault\\work\\inbox\\note.md", name: "note", dir: "work/inbox", mtime: 10_000 },
      { path: "C:\\Users\\Alice\\vault\\README.md", name: "README", dir: "", mtime: 2_000 },
    ]);
  });
  test("形状不对（旧 daemon 回数组 / 出错）给空列表，不炸", () => {
    expect(expandVaultList(null)).toEqual([]);
    expect(expandVaultList([] as never)).toEqual([]);
  });
});
