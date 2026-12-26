// 从真实的 N 监听器走到工作区，连同弹层回焦、异步分块和非受控草稿一起验证。
import { expect, test } from "bun:test";
import { useDomHarness } from "../../test/dom-harness.ts";

const roles = ["erp", "ops"].map((id) => ({
  id, name: id.toUpperCase(), primaryProject: id, projects: [id], dirs: [], status: "active", type: "project", origin: "auto",
}));
const { win, h, act, mount, until, pressKey, inputValue, settle, calls } = useDomHarness({
  url: "http://127.0.0.1:4517/?tab=work&item=assistant", cleanupEach: true,
  routes: {
    "/api/roles": { ok: true, roles },
    "/api/assistant": { messages: [] },
    "/api/work/items": { items: [], columns: { "needs-you": 0, running: 0, done: 0 } },
    "/api/work/role-sessions": { ok: true, items: [], roles: [], total: 0 },
    "/api/dev/recent": [],
    "/api/sessions/archived": { ok: true, archived: {} },
    "/api/projects": [],
  },
});

async function openWithN() {
  await pressKey("n");
  await until(() => document.activeElement?.matches(".nx-picker .nx-search") && document.querySelector('[data-key="role:erp"]'));
}
async function confirm(selector = ".nx-draft .nx-input") {
  // 不等计时器或下一帧，下一键已经要能打字。
  const enter = await pressKey("Enter", null, {}, 0);
  expect(enter.defaultPrevented).toBe(true);
  expect(document.querySelector(".nx-picker")).toBeNull();
  const body = document.querySelector<HTMLTextAreaElement>(selector)!;
  expect(body).toBeTruthy();
  expect(document.activeElement === body).toBe(true);
  return body;
}

test("N → 方向键选角色 → Enter：草稿末尾立即续写，长按确认不派发，移焦后不夺回", async () => {
  const { App } = await import("../app.tsx");
  const { getDraft, setDraft } = await import("../work/drafts.ts");
  const { route } = await import("../router.ts");
  setDraft("new:role:erp", "旧草稿");
  setDraft("new:role:ops", "其他角色");
  const root = await mount(h(App, {}));
  const opener = await until(() => root.querySelector<HTMLButtonElement>(".nx-sb-icbtn"));
  opener.focus();
  await openWithN();
  await pressKey("ArrowDown");
  const body = await confirm();
  expect(route.value.item).toBe("new:role:erp");
  expect([body.value, body.selectionStart, body.selectionEnd]).toEqual(["旧草稿", 3, 3]);
  await pressKey("Enter", null, { repeat: true }, 0);
  await pressKey("Enter", null, { isComposing: true }, 0);
  await pressKey("n", null, {}, 0);
  body.setRangeText("n正文", body.selectionStart, body.selectionEnd, "end");
  await act(() => body.dispatchEvent(new Event("input", { bubbles: true })));
  await settle();
  expect(document.activeElement === body).toBe(true);
  expect(getDraft("new:role:erp")).toBe("旧草稿n正文");
  expect(getDraft("new:role:ops")).toBe("其他角色");
  expect(calls.some((c) => c.path === "/api/assistant/dispatch-role")).toBe(false);

  // 同一地址重选，不能靠重新挂载来触发。因 happy-dom 不执行原生 Tab，直接模拟用户移到附件按钮。
  const attach = root.querySelector<HTMLButtonElement>(".nx-draft .nx-attach")!;
  attach.focus();
  await openWithN();
  await inputValue(document.activeElement, "erp");
  expect((await confirm()) === body).toBe(true);
  attach.focus();
  await settle();
  expect(document.activeElement === attach).toBe(true);
  await openWithN();
  await pressKey("Escape");
  await until(() => document.activeElement === attach);
});

test("窄屏 N 新建暂避会话浮层，手动仍可打开；选指定目录直接写任务正文", async () => {
  const { App } = await import("../app.tsx");
  const { navigate } = await import("../router.ts");
  const { setMattersOpen } = await import("../state/work.ts");
  navigate({ tab: "work", item: "assistant" });
  setMattersOpen(true);
  const width = win.innerWidth;
  win.happyDOM.setViewport({ width: 820 });
  try {
    const root = await mount(h(App, {}));
    // 在已聚焦的新建输入框中按 N 是输入字母，离开编辑区才是全局快捷键。
    (await until(() => root.querySelector<HTMLButtonElement>('[data-act="choose-role"]'))).focus();
    await openWithN();
    await inputValue(document.activeElement, "ops");
    const body = await confirm();
    await settle();
    expect(document.activeElement === body).toBe(true);
    expect(root.querySelector("#nx-role-matters")).toBeNull();
    expect(localStorage.getItem("ownward-role-matters-open")).toBe("true");
    await act(() => root.querySelector<HTMLButtonElement>(".nx-rw-matters-toggle")!.click());
    await until(() => root.querySelector('#nx-role-matters[aria-modal="true"]'));
    await pressKey("Escape");
    await until(() => !root.querySelector("#nx-role-matters"));
    await openWithN();
    await pressKey("ArrowUp");
    await confirm("#nx-w-task");
  } finally {
    win.happyDOM.setViewport({ width });
    setMattersOpen(false);
  }
});
