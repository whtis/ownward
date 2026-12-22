import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { threadControls } from "./assistant.ts";

test("同一引擎的其他话题不能在当前话题被停止、撤回或结束等待", () => {
  const controls = threadControls([
    { active: { commandId: "a", messageId: "other", waiting: false },
      queued: [{ queueId: "q1", messageId: "other" }, { queueId: "q2", messageId: "mine" }] },
    { queued: [], stalled: { commandId: "b", messageId: "unknown" } },
    { queued: [], active: { commandId: "c", messageId: "mine", waiting: false } },
  ], new Set(["mine"]));
  expect(controls).toHaveLength(2);
  expect(controls[0].active).toBeUndefined();
  expect(controls[0].queued.map((q) => q.queueId)).toEqual(["q2"]);
  expect(controls[1].active?.commandId).toBe("c");
});

test("旧话题能从正文或归档摘要找回，详情保留多轮且不混入其他会话", async () => {
  const root = mkdtempSync(join(tmpdir(), "ownward-history-"));
  try {
    const data = join(root, "data");
    mkdirSync(join(data, "assistant"), { recursive: true });
    mkdirSync(join(data, "tasks"));
    const ts = (n: number) => new Date(Date.UTC(2026, 10, 4, 9, 0, n)).toISOString();
    const messages = [
      { id: "first", role: "user", text: "周五的评审", ts: ts(0) },
      { id: "r1", role: "assistant", replyTo: "first", text: "稿".repeat(4500) + "正文匹配检索词", ts: ts(1) },
      { id: "unrelated", role: "user", text: "另外一个话题", ts: ts(2) },
      { id: "u2", role: "user", text: "再确认时间", threadId: "first", ts: ts(3) },
      { id: "r2", role: "assistant", replyTo: "u2", text: "上午十点开始", ts: ts(4) },
      { id: "notice", role: "assistant", text: "### 🔔 定时播报 · 已隐藏", ts: ts(5) },
      { id: "revived", role: "user", text: "已重新活跃，正文匹配", ts: ts(6) },
      ...Array.from({ length: 210 }, (_, i) => ({ id: "new-" + i, role: "user", text: "最近的话题", ts: ts(7 + i) })),
    ];
    writeFileSync(join(data, "assistant/thread.jsonl"), messages.map((m) => JSON.stringify(m)).join("\n") + "\n");
    writeFileSync(join(data, "assistant/archived.json"), JSON.stringify({ first: ts(5), revived: ts(1) }));
    writeFileSync(join(data, "archived-sessions.json"), JSON.stringify({ real: Date.parse(ts(95)) }));
    const tasks = ["real", "noisy", "org"].map((id) => ({
      id, cwd: root, roleName: id === "noisy" ? "设计" : "文案编辑", project: "paper", title: "讨论选题", task: "讨论选题",
      mode: "claude-bg", engine: true, startedAt: ts(0), status: "exited", exitCode: 0,
      ...(id === "org" ? { kind: "org-main" } : {}),
    }));
    writeFileSync(join(data, "tasks.json"), JSON.stringify(tasks));
    for (const { id } of tasks) {
      writeFileSync(join(data, "tasks", id + ".session.json"), JSON.stringify({
        messages: Array.from({ length: id === "real" ? 2 : 230 }, (_, i) => ({
          role: i % 2 === 0 ? "user" : "assistant", text: "正文命中", ts: ts(i),
        })),
        lastActivityAt: Date.parse(ts(id === "real" ? 2 : 230)),
      }));
    }
    const script = `
      const { handleWorkbench } = await import(${JSON.stringify(join(import.meta.dir, "workbench.ts"))});
      const get = async (path) => {
        const u = new URL("http://localhost" + path);
        const r = await handleWorkbench(new Request(u), u);
        return r.ok ? r.json() : r.status;
      };
      const search = q => get("/api/search?history=1&q=" + encodeURIComponent(q));
      const scoped = (scope, q) => get("/api/search?history=1&limit=1&scope=" + scope + "&q=" + encodeURIComponent(q));
      const result = {
        assistantOnly: await scoped("assistant", "正文"), rolesOnly: await scoped("roles", "正文匹配"),
        archivedThread: await scoped("archived", "正文匹配"), archivedTask: await scoped("archived", "正文命中"),
        activeTask: await scoped("roles", "正文命中"),
        recent: (await get("/api/assistant")).messages.map(m => m.id),
        legacy: await get("/api/search?q="), archived: await search(""),
        text: await search("检索词"), role: await search("编辑 PAPER"), duplicates: await search("正文命中"),
        focused: await get("/api/assistant?threadId=first"), reply: await get("/api/assistant?threadId=r2"),
        missing: await get("/api/assistant?threadId=missing"), empty: await get("/api/assistant?threadId="),
        hidden: await get("/api/assistant?threadId=notice"),
      };
      // 同步记录人工重试，进程在异步派发链启动前退出。
      const { assistantSend, assistantState } = await import(${JSON.stringify(join(import.meta.dir, "assistant.ts"))});
      const retry = (cid) => assistantSend("另外一个话题", cid, undefined, undefined, [], undefined, "unrelated", "unrelated");
      const first = retry("retry-1"), second = retry("retry-2");
      const state = assistantState(200, undefined, "unrelated");
      console.log("__RESULT__" + JSON.stringify({ ...result, first, second, state }));
      process.exit(0);
    `;
    const proc = Bun.spawn([process.execPath, "--eval", script], {
      env: { ...process.env, OWNWARD_DATA_ROOT: data, OWNWARD_CONFIG_ROOT: root }, stdout: "pipe", stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect(code, err).toBe(0);
    const res = JSON.parse(out.split("__RESULT__").at(-1)!);
    expect(res.recent).toHaveLength(200);
    expect(res.recent).not.toContain("first");
    expect(res.legacy.hits).toEqual([]);
    expect(res.archived).toEqual(JSON.parse(readFileSync(join(import.meta.dir, "../test/contract/payloads/assistant_history.json"), "utf8")));
    expect(res.text.hits[0]).toMatchObject({ taskId: "as:first", archived: true });
    expect(res.text.hits[0].snippet).toContain("检索词");
    expect(res.role.hits.map((h: any) => h.taskId)).toEqual(["real"]);
    expect(res.duplicates.hits.map((h: any) => h.taskId)).toEqual(["noisy", "real"]);
    expect(res.assistantOnly.hits[0].taskId).toBe("as:revived");
    expect(res.rolesOnly.hits).toEqual([]);
    expect(res.archivedThread.hits[0].taskId).toBe("as:first");
    expect(res.archivedTask.hits[0].taskId).toBe("real");
    expect(res.activeTask.hits[0].taskId).toBe("noisy");
    expect(res.focused.messages.map((m: any) => m.id)).toEqual(["first", "r1", "u2", "r2"]);
    expect(res.focused.messages[1].text).toEndWith("检索词");
    expect(res.focused.orphans).toEqual([]);
    expect(res.reply).toEqual(res.focused);
    expect(res.missing).toBe(404);
    expect(res.empty).toBe(400);
    expect(res.hidden).toBe(404);
    expect(res.first.ok).toBeTrue();
    expect(res.second.id).toBe(res.first.id);
    expect(res.state.orphans).toEqual([]);
    expect(res.state.busy).toEqual([res.first.id]);
    expect(res.state.messages[1].resendOf).toBe("unrelated");
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 15000);
