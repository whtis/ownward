import { expect, test } from "bun:test";
import { jsonRes, useDomHarness } from "../../test/dom-harness.ts";

const diff = (a = "+one\n+two", b = "+three") => `diff --git a/a.ts b/a.ts
@@ -1 +1,2 @@
${a}
diff --git a/b.ts b/b.ts
@@ -1 +1 @@
${b}
`;
let patch = diff(), send = async () => jsonRes({ ok: true });
const { h, render, mount, act, until, click, inputValue, pressKey, calls } = useDomHarness({
  cleanupEach: true, lang: "zh-CN",
  fetch: ({ path }) => {
    if (path === "/api/dev/repo") return { branch: "feature", dirty: 2, diffStat: "2 files changed, 3 insertions(+)" };
    if (path === "/api/dev/repo/diff") return { ok: true, text: patch };
    if (path === "/api/dev/send") return send();
    return { ok: true, items: [], generatedAt: "", columns: {}, turns: [] };
  },
});
const get = (s: string) => document.querySelector<HTMLElement>(s)!;
const action = (act: string) => get(`[data-act="${act}"]`);
const posts = (id: string) => calls.filter((c) => c.path === "/api/dev/send" && c.body.id === id);
const drawer = async (id: string, extra = {}, itemId = id) => {
  const { Drawer } = await import("./Drawer.tsx");
  return h(Drawer, { item: { id: itemId }, model: { msgs: [], segs: [], base: 0 }, dev: { messages: [], turn: "idle", ...extra },
    sessionId: id, task: null, tab: "changes" });
};
async function switchTask(root: Element, id: string, extra = {}, itemId = id) {
  const next = await drawer(id, extra, itemId);
  await act(() => { render(next, root); });
  await until(() => get(".nx-file"));
}
async function note(file: number, line: number, text: string, end?: number) {
  const wrap = document.querySelectorAll(".nx-file-wrap")[file]!;
  if (!wrap.querySelector(".nx-dl")) await click(wrap.querySelector(".nx-file"));
  await click(wrap.querySelectorAll(".nx-dl")[line]);
  if (end !== undefined) {
    await click(wrap.querySelector("[data-act=range-end]"));
    await click(wrap.querySelectorAll(".nx-dl")[end]);
  }
  await click(wrap.querySelector("[data-act=add-note]"));
  await inputValue(get(".nx-review textarea"), text);
  await click(action("note-save"));
}

test("两文件三批注分事项与会话暂存，预览后变更须再确认，双击仅一轮，逐项定位复验", async () => {
  patch = diff();
  const root = await mount(await drawer("review-A"));
  await until(() => get(".nx-file"));
  await note(0, 0, "改两行", 1);
  await note(1, 0, "改另一个文件");
  await note(0, 1, "改第二行");
  await switchTask(root, "review-B");
  expect(get(".nx-review")).toBeNull();
  await switchTask(root, "review-A", {}, "review-A#2");
  expect(get(".nx-review")).toBeNull();
  await switchTask(root, "review-A");
  expect(document.querySelectorAll(".nx-note")).toHaveLength(3);
  await click(action("note-preview"));
  const preview = () => get(".nx-note-preview").textContent!;
  expect(preview()).toContain("a.ts +1–2");
  expect(preview()).toContain("b.ts +1");
  expect(preview()).toContain("> +one\n> +two");
  patch = diff("+insert\n+one\n+two");
  await click(action("note-send"));
  expect(posts("review-A")).toHaveLength(0);
  expect(preview()).toContain("a.ts +2–3");
  expect(get(".nx-review [role=alert]").textContent).toContain("重新核对预览");
  const actual = preview();
  await act(() => { action("note-send").click(); action("note-send").click(); });
  await until(() => get(".nx-note[data-kind=sent]"));
  expect(posts("review-A")).toHaveLength(1);
  expect(posts("review-A")[0]!.body.text).toBe(actual);
  expect(document.querySelectorAll(".nx-note[data-kind=sent]")).toHaveLength(3);
  patch = diff("+insert\n+other\n+one\n+two");
  await click(action("note-refresh"));
  expect(get(".nx-note").dataset.match).toBe("moved");
  await click(action("note-jump"));
  expect(document.querySelectorAll(".nx-dl[data-on=true]")).toHaveLength(2);
  patch = diff("+updated\n+other\n+one\n+two");
  await click(action("note-check"));
  expect(action("note-check").getAttribute("aria-pressed")).toBe("false");
  expect(get(".nx-review [role=alert]").textContent).toContain("重新复验");
  await click(action("note-check"));
  expect(action("note-check").getAttribute("aria-pressed")).toBe("true");
  patch = diff();
  await click(action("note-refresh"));
  expect(action("note-check").getAttribute("aria-pressed")).toBe("false");
});

test("定位不准要求重新选行，编辑不丢原文；有待决事项时禁止提交", async () => {
  patch = diff();
  const root = await mount(await drawer("review-C"));
  await until(() => get(".nx-file"));
  await note(0, 0, "保留这条");
  patch = diff("+one\n+one");
  await click(action("note-preview"));
  expect(get(".nx-note").dataset.match).toBe("ambiguous");
  expect(action("note-send")).toBeNull();
  await click(action("note-pick"));
  await click(document.querySelectorAll(".nx-dl")[1]);
  await click(action("add-note"));
  expect((get(".nx-review textarea") as HTMLTextAreaElement).value).toBe("保留这条");
  await pressKey("Enter", get(".nx-review textarea"), { ctrlKey: true });
  await switchTask(root, "review-C", { pending: [{ id: "ask" }] });
  await click(action("note-preview"));
  expect(get(".nx-note-preview").textContent).toContain("a.ts +2");
  expect((action("note-send") as HTMLButtonElement).disabled).toBe(true);
  await pressKey("Enter", action("note-send"), { ctrlKey: true });
  expect(posts("review-C")).toHaveLength(0);
});

test("发送中切走，网络异常后重开复用同一原文和幂等键，不会送到另一会话", async () => {
  patch = diff();
  let finish!: (res: Response) => void;
  send = () => new Promise((resolve) => { finish = resolve; });
  const root = await mount(await drawer("review-D"));
  await until(() => get(".nx-file"));
  await note(0, 0, "只给 D");
  await click(action("note-preview"));
  await click(action("note-send"));
  await until(() => finish);
  await switchTask(root, "review-E");
  await act(async () => { finish(jsonRes({ ok: false, msg: "网络错误" }, 503)); });
  expect(get(".nx-review")).toBeNull();
  await switchTask(root, "review-D");
  send = async () => jsonRes({ ok: true, queued: true });
  await click(action("note-preview"));
  await click(action("note-send"));
  expect(posts("review-D")).toHaveLength(2);
  expect(posts("review-D")[0]!.body.clientMutationId).toBeTruthy();
  expect(posts("review-D")[0]!.body).toEqual(posts("review-D")[1]!.body);
  expect(posts("review-E")).toHaveLength(0);
  expect(get(".nx-note").dataset.kind).toBe("sent");
});
