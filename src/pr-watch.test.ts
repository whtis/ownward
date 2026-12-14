import { describe, expect, test } from "bun:test";
import { ciFailedText, diffPr, feedbackText, fromOwner, parseThreadKey, prKeysInText, prThreadKey, type PrSnapshot } from "./pr-watch.ts";

const snap = (o: Partial<PrSnapshot> = {}): PrSnapshot => ({ state: "OPEN", url: "https://github.com/o/r/pull/7", headRefOid: "h1", baseRefName: "integration", comments: [], reviews: [], inline: [], checks: [], ...o });
const human = { login: "alice", is_bot: false };

describe("PR 线程", () => {
  test("threadKey 来回转；任务原文里的 PR 链接认得出", () => {
    expect(prThreadKey("https://github.com/o/r/pull/7")).toBe("github:o/r#7");
    expect(parseThreadKey("github:o/r#7")).toEqual({ repo: "o/r", number: "7" });
    expect(prKeysInText("看下 https://github.com/o/r/pull/7 和 https://github.com/o/r/pull/7#discussion_r1 还有 https://github.com/o/x/issues/3")).toEqual(["github:o/r#7"]);
  });
  test("刚订阅：现有的都算看过，不当新反馈", () => {
    const r = diffPr(snap({ comments: [{ id: "1", author: human, body: "老评论" }] }), undefined);
    expect(r.events).toEqual([]);
    expect(r.seen.ids).toContain("c:1");
  });
  test("新的人工评论、要求修改、行内评论算反馈；机器人和只点批准的不算", () => {
    const seen = diffPr(snap(), undefined).seen;
    const r = diffPr(snap({
      comments: [{ id: "1", author: human, body: "这里要判空" }, { id: "2", author: { login: "coderabbitai[bot]" }, body: "bot" }],
      reviews: [{ id: "a", author: { login: "bob" }, state: "CHANGES_REQUESTED", body: "" }, { id: "b", author: { login: "bob" }, state: "APPROVED", body: "" }, { id: "c", author: { login: "bob" }, state: "COMMENTED", body: "" }],
      inline: [{ id: 9, user: "carol", userType: "User", path: "a.go", line: 12, body: "命名不对" }, { id: 10, user: "Copilot", userType: "Bot", path: "b.go", body: "x" }],
    }), seen);
    const fb = r.events.find((e) => e.kind === "feedback") as any;
    expect(fb.items.map((x: any) => `${x.kind}:${x.who}`)).toEqual(["comment:alice", "review:bob", "inline:carol"]);
    expect(diffPr(snap({ comments: [{ id: "1", author: human, body: "这里要判空" }] }), r.seen).events).toEqual([]);   // 不重复报
  });
  test("CI：当前提交红了报一次；推了新提交再红再报；全绿报一次", () => {
    let seen = diffPr(snap(), undefined).seen;
    const red = (head: string) => snap({ headRefOid: head, checks: [{ name: "test", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "https://github.com/o/r/actions/runs/123/job/4" }, { name: "lint", status: "COMPLETED", conclusion: "SUCCESS" }] });
    let r = diffPr(red("h1"), seen); expect(r.events).toEqual([{ kind: "ci-failed", head: "h1", checks: [{ name: "test", url: "https://github.com/o/r/actions/runs/123/job/4" }] }]); seen = r.seen;
    expect(diffPr(red("h1"), seen).events).toEqual([]);
    r = diffPr(red("h2"), seen); expect(r.events[0]?.kind).toBe("ci-failed"); seen = r.seen;
    const green = snap({ headRefOid: "h3", checks: [{ name: "test", status: "COMPLETED", conclusion: "SUCCESS" }, { context: "legacy", state: "SUCCESS" }] });
    r = diffPr(green, seen); expect(r.events).toEqual([{ kind: "ci-green", head: "h3" }]);
    expect(diffPr(green, r.seen).events).toEqual([]);
    expect(diffPr(snap({ headRefOid: "h4", checks: [{ name: "test", status: "IN_PROGRESS" }] }), r.seen).events).toEqual([]);   // 没跑完不报
  });
  test("写给 agent 的话：谁、在哪、说了什么；CI 给看日志的命令", () => {
    expect(feedbackText("github:o/r#7", [{ kind: "inline", who: "carol", where: "a.go:12", text: "命名不对" }])).toContain("@carol（a.go:12）：命名不对");
    const t = ciFailedText("github:o/r#7", { kind: "ci-failed", head: "abcdef1234", checks: [{ name: "test", url: "https://github.com/o/r/actions/runs/123/job/4" }] });
    expect(t).toContain("gh run view 123 --log-failed -R o/r");
    expect(t).toContain("不要为了让 CI 过去而改测试");
  });
  test("正文去掉 HTML 注释和标签", () => {
    expect(feedbackText("github:o/r#7", [{ kind: "review", who: "bob", text: "<!-- ccr -->\n<details><summary>1 issue</summary>\n\n要判空</details>" }])).toContain("@bob：1 issue\n\n要判空");
  });
  test("订阅者本人的评论是指令", () => {
    expect(fromOwner([{ kind: "comment", who: "whtis", text: "x" }], "whtis")).toBe(true);
    expect(fromOwner([{ kind: "comment", who: "alice", text: "x" }], "whtis")).toBe(false);
  });
});

import { watchOne, type WatchIO } from "./pr-watch-runner.ts";
import type { WorkTask } from "./dispatch.ts";

describe("PR 动静怎么进任务", () => {
  const KEY = "github:o/r#7";
  function io(snaps: PrSnapshot[], task: WorkTask, self = "whtis") {
    const store = new Map([[task.id, structuredClone(task)]]), calls: string[] = [];
    let i = 0;
    const x: WatchIO = {
      fetch: async () => snaps[Math.min(i++, snaps.length - 1)], self: async () => self,
      send: async (_t, text) => { calls.push(`send:${text.split("\n")[0]}`); },
      now: () => Date.parse("2026-11-03T10:00:00Z"),
      task: (id) => store.get(id), patch: (id, p) => { store.set(id, { ...store.get(id)!, ...p }); },
    };
    return { x, calls, get: () => store.get(task.id)! };
  }
  const base = { id: "t1", task: "x", cwd: "/w", startedAt: "2026-11-03T09:00:00Z", subscriptions: [KEY] } as unknown as WorkTask;
  const withComment = (who: string, id = "c1") => snap({ comments: [{ id, author: { login: who }, body: "这里要判空" }] });
  test("普通任务：本人的评论当追加发进去；别人的只攒起来，下次说话带上", async () => {
    const mine = io([snap(), withComment("whtis")], base);
    await watchOne(mine.get(), KEY, mine.x); await watchOne(mine.get(), KEY, mine.x);
    expect(mine.calls).toEqual(["send:【PR 上你的新评论】"]);
    const theirs = io([snap(), withComment("alice")], base);
    await watchOne(theirs.get(), KEY, theirs.x); await watchOne(theirs.get(), KEY, theirs.x);
    expect(theirs.calls).toEqual([]);
    expect(theirs.get().threadInbox?.[0]?.text).toContain("@alice：这里要判空");
  });
  test("PR 关了（没合）：退订", async () => {
    const h = io([snap({ state: "CLOSED" })], base);
    await watchOne(h.get(), KEY, h.x);
    expect(h.get().subscriptions).toEqual([]);
  });
  test("POST /api/tasks/unsubscribe 不被 GET /api/tasks/:id 正则遮蔽", async () => {
    const { handleWorkbench } = await import("./workbench.ts");
    const unsubUrl = new URL("http://127.0.0.1:4517/api/tasks/unsubscribe");
    const unsubRes = await handleWorkbench(new Request(unsubUrl.toString(), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: "__no_such_task__", key: KEY }),
    }), unsubUrl);
    expect(unsubRes).not.toBeNull();
    expect(unsubRes!.status).toBe(404);
    const unsubBody = await unsubRes!.json() as { ok: boolean; msg: string };
    expect(unsubBody.msg).not.toBe("任务不存在");
    expect(unsubBody).toEqual({ ok: false, msg: "没有这条订阅" });

    const getUrl = new URL("http://127.0.0.1:4517/api/tasks/__no_such_task__");
    const getRes = await handleWorkbench(new Request(getUrl.toString(), { method: "GET" }), getUrl);
    expect(getRes!.status).toBe(404);
    expect(await getRes!.json()).toEqual({ ok: false, msg: "任务不存在" });

    const logUrl = new URL("http://127.0.0.1:4517/api/tasks/__no_such_task__/log");
    expect(await handleWorkbench(new Request(logUrl.toString(), { method: "POST" }), logUrl)).toBeNull();
  });
});
