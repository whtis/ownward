import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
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
      inline: [{ id: 9, reviewId: "c", user: "carol", userType: "User", path: "a.go", line: 12, body: "命名不对" }, { id: 10, reviewId: "c", user: "Copilot", userType: "Bot", path: "b.go", body: "x" }],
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
    expect(fromOwner([{ kind: "comment", who: "whtis", text: "x" }, { kind: "review", who: "alice", text: "y" }], "whtis")).toBe(false);
    expect(fromOwner([], "whtis")).toBe(false);
  });
});

import { fetchPr, prTracking, watchOne, type WatchIO } from "./pr-watch-runner.ts";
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
  const createdAt = "2026-11-03T10:01:00Z";
  const withComment = (who: string, id = "c1") => snap({ comments: [{ id, author: { login: who }, body: "这里要判空", createdAt }] });
  test("PR 等待仅依据当前检查与明确评审请求，重跑、无证据、草稿和合并都能撤掉旧状态", async () => {
    const job = { name: "build", status: "IN_PROGRESS", detailsUrl: "https://github.com/o/r/actions/runs/482/job/4" };
    const h = io([
      snap({ checks: [{ name: "build", status: "COMPLETED", conclusion: "FAILURE" }, job] }),
      snap({ reviewDecision: "REVIEW_REQUIRED", checks: [{ name: "build", status: "COMPLETED", conclusion: "SUCCESS" }] }),
      snap({ checks: [{ state: "EXPECTED", targetUrl: "https://github.com/other/repo/actions/runs/600" }] }),
      snap({ reviewRequested: true }), snap({ reviewRequested: true, isDraft: true }),
      snap({ checks: [{ name: "x" }] }), snap({ reviewDecision: "CHANGES_REQUESTED" }),
      snap({ checks: [{ name: "test", status: "COMPLETED", conclusion: "SUCCESS" }] }),
      snap({ state: "MERGED", checks: [job] }),
    ], base);
    const rows = () => prTracking(h.get(), h.x.now());
    expect(rows()[0].state).toBe("checking");
    await watchOne(h.get(), KEY, h.x);
    expect(rows()).toEqual([{ repo: "o/r", number: "7", state: "ci", check: "build", runId: "482", checkedAt: h.x.now(), staleAt: h.x.now() + 600_000 }]);
    for (const state of ["review", "ci", "review", "open", "open", "changes", "passed", "merged"] as const) {
      await watchOne(h.get(), KEY, h.x);
      expect(rows()[0].state).toBe(state);
      expect(rows()[0].runId).toBeUndefined();
    }
    expect(h.calls).toEqual([]);
    expect(h.get().threadInbox).toBeUndefined();
  });
  test("他人评论、CI 失败和失败的刷新只留原始上下文，不投递也不更新上次检查时间", async () => {
    const h = io([snap(), { ...withComment("alice"), checks: [{ context: "build", state: "FAILURE" }] }], base);
    await watchOne(h.get(), KEY, h.x);
    await watchOne(h.get(), KEY, h.x);
    const now = h.x.now();
    h.x.fetch = async () => { throw new Error("gh offline"); };
    h.x.now = () => now + 601_000;
    await expect(watchOne(h.get(), KEY, h.x)).rejects.toThrow("gh offline");
    expect(prTracking(h.get(), h.x.now())[0]).toMatchObject({ state: "failed", checkedAt: now, staleAt: now + 600_000 });
    expect(h.get().threadInbox).toHaveLength(2);
    expect(h.calls).toEqual([]);
    expect(prTracking(h.get(), now + 14 * 86_400_000)[0].state).toBe("untracked");
    expect(prTracking({ ...h.get(), subscriptions: [] }, now)[0].state).toBe("untracked");
    expect(prTracking({ ...h.get(), subscriptions: [], threadSeen: {}, subscribedAt: { [KEY]: base.startedAt } }, now)).toEqual([{ repo: "o/r", number: "7", state: "untracked" }]);
    expect(prTracking({ ...base, subscriptions: [] }, now)).toEqual([]);
  });
  test("一件事同时跟踪两个 PR，各自取本次提交最近的同名检查，旧失败和检查时间不串", async () => {
    const other = "github:o/r#8";
    const failed = { name: "build", workflowName: "CI", status: "COMPLETED", conclusion: "FAILURE", startedAt: "2026-11-03T09:00:00Z" };
    const running = { name: "build", workflowName: "CI", status: "IN_PROGRESS", startedAt: "2026-11-03T10:10:00Z", detailsUrl: "https://github.com/o/r/actions/runs/482" };
    const h = io([snap({ checks: [failed] }), snap({ url: "https://github.com/o/r/pull/8", checks: [running, failed] }),
      snap({ checks: [{ ...running, status: "COMPLETED", conclusion: "SUCCESS" }, failed] })], { ...base, subscriptions: [KEY, other] });
    await watchOne(h.get(), KEY, h.x);
    const first = h.x.now();
    h.x.now = () => first + 660_000;
    await watchOne(h.get(), other, h.x);
    const rows = prTracking(h.get(), h.x.now());
    expect(rows[0]).toMatchObject({ number: "7", state: "failed", checkedAt: first, staleAt: first + 600_000 });
    expect(rows[1]).toMatchObject({ number: "8", state: "ci", checkedAt: h.x.now(), runId: "482" });
    await watchOne(h.get(), KEY, h.x);
    expect(prTracking(h.get(), h.x.now()).map(p => p.state)).toEqual(["passed", "ci"]);
    expect(h.get().threadInbox?.map(i => i.key)).toEqual([KEY]);
    expect(h.calls).toEqual([]);
  });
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
  const mixed = snap({
    comments: [{ id: "1", author: human, body: "讨论", createdAt }],
    reviews: [{ id: "1", author: { login: "whtis" }, body: "我的意见", state: "COMMENTED", submittedAt: createdAt }],
    inline: [{ id: 1, reviewId: "1", user: "bob", body: "行内意见", createdAt }],
    checks: [{ name: "lint", status: "COMPLETED", conclusion: "FAILURE" }],
  });
  test("同轮不同作者按条分流，只有本人送进会话，别人的评论和 CI 留给下次对话", async () => {
    const h = io([snap(), mixed], base);
    const sent: string[] = [];
    h.x.send = async (_, text) => { sent.push(text); };
    await watchOne(h.get(), KEY, h.x);
    expect(await watchOne(h.get(), KEY, h.x)).toBe(3);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("我的意见");
    expect(sent[0]).not.toContain("讨论");
    expect(sent[0]).not.toContain("行内意见");
    const inbox = h.get().threadInbox!;
    expect(inbox.map(x => x.kind)).toEqual(["feedback", "ci-failed"]);
    expect(inbox[0].text).toContain("讨论");
    expect(inbox[0].text).toContain("行内意见");
    expect(inbox[0].text).not.toContain("我的意见");
    expect(inbox[1].text).toContain("lint");
    expect(await watchOne(h.get(), KEY, h.x)).toBe(0);
  });
  test("送给 Kernel 的幂等键符合字符与长度限制，同文不同上游 id 分别投递", async () => {
    const h = io([snap(), withComment("whtis", "1"), withComment("whtis", "2")], base);
    const ids: string[] = [];
    h.x.send = async (_, _text, id) => { ids.push(id); };
    for (let n = 0; n < 3; n++) await watchOne(h.get(), KEY, h.x);
    expect(new Set(ids).size).toBe(2);
    for (const id of ids) expect(id).toMatch(/^[A-Za-z0-9._:-]{1,128}$/);
  });
  test("关闭时送达未知，重启后用原文原键重试，再收尾；上下文不重复", async () => {
    const h = io([snap(), { ...mixed, state: "CLOSED" }], base);
    const attempts: { text: string; id: string }[] = [];
    h.x.send = async (_, text, id) => { attempts.push({ text, id }); throw new Error("unavailable"); };
    await watchOne(h.get(), KEY, h.x);
    await watchOne(h.get(), KEY, h.x);
    expect(h.get().subscriptions).toEqual([KEY]);
    expect(h.get().threadInbox).toHaveLength(2);
    const next = io([snap({ state: "CLOSED" })], JSON.parse(JSON.stringify(h.get())));
    next.x.send = async (_, text, id) => { attempts.push({ text, id }); };
    await watchOne(next.get(), KEY, next.x);
    expect(attempts).toHaveLength(2);
    expect(attempts[1]).toEqual(attempts[0]);
    expect(next.get().subscriptions).toEqual([]);
    expect(next.get().threadInbox).toHaveLength(2);
  });
  test("身份暂不可用时保留反馈；查询身份期间人工退订则不再触发", async () => {
    const h = io([snap(), withComment("whtis")], base);
    await watchOne(h.get(), KEY, h.x);
    h.x.self = async () => "";
    await watchOne(h.get(), KEY, h.x);
    expect(h.get().threadInbox ?? []).toEqual([]);
    h.x.self = async () => "whtis";
    await watchOne(h.get(), KEY, h.x);
    expect(h.calls).toHaveLength(1);
    const removed = io([snap(), withComment("whtis")], base);
    await watchOne(removed.get(), KEY, removed.x);
    removed.x.self = async () => { removed.x.patch(base.id, { subscriptions: [] }); return "whtis"; };
    await watchOne(removed.get(), KEY, removed.x);
    expect(removed.calls).toEqual([]);
  });
  test("评论读取失败不能用空数组建立首次订阅基线或提前退订", async () => {
    await expect(fetchPr(KEY, async (args) => args[1] === "pr"
      ? { code: 0, stdout: JSON.stringify(snap()), stderr: "" }
      : { code: 1, stdout: "", stderr: "unavailable" })).rejects.toThrow();
  });
  test("完整分页建基线，删除前页评论不重发旧的第 101 条，超限整批拒绝", async () => {
    let comments = Array.from({ length: 101 }, (_, i) => withComment("whtis", String(i + 1)).comments[0]);
    const read = () => fetchPr(KEY, async args => {
      const page = Number(new URL(args[2], "https://example.org/").searchParams.get("page") ?? 1);
      const data = args[1] === "pr" ? snap() : args[2].includes("/issues/") ? comments.slice((page - 1) * 100, page * 100) : [];
      return { code: 0, stderr: "", stdout: JSON.stringify(data) };
    });
    const h = io([], base);
    h.x.fetch = read;
    await watchOne(h.get(), KEY, h.x);
    expect(h.get().threadSeen?.[KEY]?.ids).toHaveLength(101);
    comments.shift();
    await watchOne(h.get(), KEY, h.x);
    expect(h.calls).toEqual([]);
    comments = Array.from({ length: 401 }, (_, i) => withComment("whtis", String(i + 1)).comments[0]);
    await expect(watchOne(h.get(), KEY, h.x)).rejects.toThrow(/400/);
    expect(h.get().threadSeen?.[KEY]?.ids).toHaveLength(101);
    expect(h.calls).toEqual([]);
  });
  test("评审草稿、作废的评审和缺少父评审的行内评论绝不触发，提交后只收一次", async () => {
    const review = (id: string, state: string) => ({ id, state, author: { login: "whtis" }, body: state, submittedAt: state === "PENDING" ? undefined : createdAt });
    const snapshot = (state: string) => snap({
      reviews: [review("1", state), review("2", "DISMISSED")],
      inline: ["1", "2", "3"].map(reviewId => ({ id: reviewId, reviewId, body: "行内" + reviewId, user: "whtis", createdAt })),
    });
    const h = io([snap(), snapshot("PENDING"), snapshot("COMMENTED")], base);
    const sent: string[] = [];
    h.x.send = async (_, text) => { sent.push(text); };
    await watchOne(h.get(), KEY, h.x);
    await watchOne(h.get(), KEY, h.x);
    expect(sent).toEqual([]);
    expect(h.get().threadSeen?.[KEY]?.ids).not.toContain("r:1");
    expect(h.get().threadSeen?.[KEY]?.ids).not.toContain("i:1");
    await watchOne(h.get(), KEY, h.x);
    await watchOne(h.get(), KEY, h.x);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("COMMENTED");
    expect(sent[0]).toContain("行内1");
    expect(sent[0]).not.toMatch(/行内[23]|DISMISSED/);
  });
  test("拒绝损坏的游标与缺失幂等键的待发评论", async () => {
    for (const broken of [{}, { ids: ["c:1"], pendingOwner: { login: "whtis", text: "旧评论" } }]) {
      const h = io([withComment("whtis")], { ...base, threadSeen: { [KEY]: broken as any } });
      await expect(watchOne(h.get(), KEY, h.x)).rejects.toThrow(/游标/);
      expect(h.calls).toEqual([]);
      expect(h.get().threadSeen?.[KEY]).toEqual(broken as any);
    }
  });
  test("迁移旧空快照时，过滤旧评论和旧评审，只投递上次轮询后提交的反馈", async () => {
    const old = "2026-11-03T09:31:00Z";
    const h = io([snap({
      comments: [
        { id: "1", author: { login: "whtis" }, body: "订阅前", createdAt: "2026-11-02T10:00:00Z" },
        { id: "2", author: { login: "whtis" }, body: "旧快照漏读", createdAt: old },
        { id: "3", author: { login: "whtis" }, body: "新评论", createdAt },
      ],
      reviews: [{ id: "4", author: { login: "whtis" }, body: "旧评审", state: "COMMENTED", submittedAt: old }],
    })], { ...base, threadSeen: { [KEY]: { ids: [], at: "2026-11-03T10:00:00Z" } } });
    const sent: string[] = [];
    h.x.send = async (_, text) => { sent.push(text); };
    await watchOne(h.get(), KEY, h.x);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("新评论");
    expect(sent[0]).not.toMatch(/订阅前|旧快照漏读|旧评审/);
  });
  test("真实巡检尊重已归档会话，恢复后只将本人的追加持久排队一次", () => {
    const root = mkdtempSync(join(tmpdir(), "ownward-pr-watch-"));
    try {
      const script = `
        import { mock } from "bun:test";
        import assert from "node:assert/strict";
        const util = await import("./util.ts");
        const snapshot = ${JSON.stringify(mixed)};
        const posted = new Date().toISOString();
        snapshot.comments[0].createdAt = snapshot.reviews[0].submittedAt = snapshot.inline[0].createdAt = posted;
        let requests = 0;
        mock.module("./util.ts", () => ({ ...util, run: async args => {
          assert.equal(args[0], "gh");
          requests++;
          const stdout = args[1] === "pr" ? JSON.stringify({ ...snapshot, statusCheckRollup: snapshot.checks })
            : args[2] === "user" ? "whtis"
            : JSON.stringify(args[2].includes("/reviews") ? snapshot.reviews
              : args[2].includes("/issues/") ? snapshot.comments : snapshot.inline);
          return { code: 0, stdout, stderr: "" };
        }}));
        const { archiveSession, restoreSession } = await import("./archived-sessions.ts");
        const { addTask, loadTasks } = await import("./dispatch.ts");
        const { SessionRepository } = await import("./sessions/repository.ts");
        const { SessionInputQueueStore, parseQueued } = await import("./kernel/sessions/input-queue.ts");
        const { sweepPrWatch } = await import("./pr-watch-runner.ts");
        const taskId = "pr-test", key = "github:o/r#7", cwd = util.DATA;
        const session = new SessionRepository(cwd).reserve({ taskId, providerId: "claude", cwd });
        const queue = new SessionInputQueueStore(cwd);
        queue.push(session.id, parseQueued("先前输入"));
        const startedAt = new Date(Date.now() - 60_000).toISOString();
        addTask({ id: taskId, mode: "claude-bg", engine: true, cwd, startedAt,
          subscriptions: [key], threadSeen: { [key]: { ids: [], at: startedAt } } });
        archiveSession(taskId);
        await sweepPrWatch();
        assert.equal(requests, 0);
        restoreSession(taskId);
        await sweepPrWatch();
        await sweepPrWatch();
        const rows = queue.list(session.id);
        assert.equal(rows.length, 2);
        assert.equal(rows[1].solo, true);
        assert.match(rows[1].text, /我的意见/);
        assert.doesNotMatch(rows[1].text, /讨论|行内意见/);
        assert.equal(loadTasks()[0].threadInbox.length, 2);
        assert.equal(loadTasks()[0].threadSeen[key].pendingOwner, undefined);
        // 无角色任务同样要等入队后再清上下文，且迟到的客户端重试不能带走后来到的评论。
        const { handleWorkbench } = await import("./workbench.ts");
        const { updateTask } = await import("./dispatch.ts");
        const repo = new SessionRepository(cwd);
        const send = async () => {
          const url = new URL("http://localhost/api/dev/send");
          const response = await handleWorkbench(new Request(url, {
            method: "POST", body: JSON.stringify({ id: taskId, clientMutationId: "pr-user-1", text: "跟进" }),
          }), url);
          return response.json();
        };
        repo.setControl(session.id, "observing");
        assert.equal((await send()).ok, false);
        assert.equal(loadTasks()[0].threadInbox.length, 2);
        repo.setControl(session.id, "ownward");
        assert.equal((await send()).queued, true);
        assert.equal(loadTasks()[0].threadInbox.length, 0);
        const later = [{ key, at: posted, kind: "feedback", text: "新评论" }];
        updateTask(taskId, { threadInbox: later });
        assert.equal((await send()).queued, true);
        assert.deepEqual(loadTasks()[0].threadInbox, later);
        const after = queue.list(session.id);
        assert.equal(after.length, 3);
        assert.match(after[2].text, /行内意见/);
        assert.doesNotMatch(after[2].text, /新评论/);
      `;
      const proc = Bun.spawnSync([process.execPath, "--eval", script], {
        cwd: import.meta.dir,
        env: { ...process.env, HOME: root, OWNWARD_CONFIG_ROOT: root, OWNWARD_DATA_ROOT: root,
          OWNWARD_SOURCE_ROOT: join(import.meta.dir, ".."), OWNWARD_CONFIG_OVERLAY: "", OWNWARD_V4_OVERLAY: "" },
      });
      expect(proc.exitCode, proc.stdout.toString() + proc.stderr.toString()).toBe(0);
    } finally { rmSync(root, { recursive: true, force: true }); }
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
