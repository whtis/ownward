// 看板卡的 diffstat（src/work-diffstat.ts，work-items.ts withDiffstat 调用）。git 用注入的假执行器数调用次数，
// 最后一组用临时仓库跑真实 git，对齐 repo-panel.ts 的任务 diff 口径（startHead 基线 + 未跟踪文件）。
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { computeDiffstat, createDiffstatCache, type DiffstatGit } from "./work-diffstat.ts";
import type { WorkItem } from "./work-items.ts";

const roots: string[] = [];
const dir = () => { const d = mkdtempSync(join(tmpdir(), "ownward-diffstat-")); roots.push(d); return d; };
afterEach(() => { while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true }); });

/** 假 git：按子命令回固定输出，记下每次调用；delayMs 模拟慢 git（测并发上限） */
function fakeGit(o: { numstat?: string; untracked?: string[]; ancestor?: boolean; fail?: string; delayMs?: number } = {}) {
  const calls: string[][] = [];
  let active = 0, maxActive = 0;
  const git: DiffstatGit = async (args) => {
    calls.push(args); active++; maxActive = Math.max(maxActive, active);
    try {
      if (o.delayMs) await Bun.sleep(o.delayMs);
      const sub = args[2];
      if (o.fail === sub) return { code: 128, stdout: "" };
      if (sub === "merge-base") return { code: o.ancestor === false ? 1 : 0, stdout: "" };
      if (sub === "diff") return { code: 0, stdout: o.numstat ?? "" };
      if (sub === "ls-files") return { code: 0, stdout: (o.untracked ?? []).map((f) => f + "\0").join("") };
      return { code: 1, stdout: "" };
    } finally { active--; }
  };
  return { git, calls, max: () => maxActive };
}
const card = (o: Partial<WorkItem> & { id: string }): WorkItem => ({
  kind: "task", title: o.id, headline: o.id, who: { roleName: "r", project: "p" }, column: "done", reason: "", pending: 0, nodes: [], conclusion: "",
  lastAt: 1000, links: { sessionId: o.id }, seen: false, fresh: false, acts: [], ...o,
});

describe("computeDiffstat", () => {
  test("numstat 汇总 + 未跟踪文件按实际行数计入 add；二进制计文件不计行", async () => {
    const cwd = dir();
    writeFileSync(join(cwd, "new.ts"), "a\nb\nc");          // 3 行（末行没换行也算）
    writeFileSync(join(cwd, "blob.bin"), Buffer.from([1, 0, 2, 10]));
    const g = fakeGit({ numstat: "3\t1\tsrc/a.ts\n-\t-\timg.png\n10\t0\told => new\n", untracked: ["new.ts", "blob.bin", "gone.txt"] });
    expect(await computeDiffstat(cwd, "abc1234", g.git)).toEqual({ files: 6, add: 16, del: 1 });
    expect(g.calls.filter((c) => ["merge-base", "diff", "ls-files"].includes(c[2])).map((c) => c.slice(2).join(" "))).toEqual([
      "merge-base --is-ancestor abc1234 HEAD",
      "diff --numstat abc1234",
      "ls-files --others --exclude-standard -z",
    ]);
  });
  test("startHead 不再是 HEAD 的祖先（rebase / 换仓）回退 HEAD；没有 startHead 直接 HEAD", async () => {
    const cwd = dir();
    const g = fakeGit({ ancestor: false });
    await computeDiffstat(cwd, "abc1234", g.git);
    expect(g.calls[1].slice(2)).toEqual(["diff", "--numstat", "HEAD"]);
    const h = fakeGit();
    await computeDiffstat(cwd, undefined, h.git);
    expect(h.calls.map((c) => c[2])).toEqual(["diff", "ls-files"]);
  });
  test("cwd 不在 → null 且不跑 git；git 出错（不是仓库）→ null（不是 0）", async () => {
    const g = fakeGit();
    expect(await computeDiffstat("/nonexistent/ownward-x", "abc1234", g.git)).toBeNull();
    expect(g.calls).toEqual([]);
    expect(await computeDiffstat(dir(), undefined, fakeGit({ fail: "diff" }).git)).toBeNull();
    expect(await computeDiffstat(dir(), undefined, fakeGit({ fail: "ls-files" }).git)).toBeNull();
    expect(await computeDiffstat("relative/path", undefined, g.git)).toBeNull();
  });
});

describe("createDiffstatCache", () => {
  test("只给 task 卡带；thread / ask / pr 原样；拿不到的不带字段", async () => {
    const cwd = dir(), g = fakeGit({ numstat: "2\t1\ta.ts\n" });
    const c = createDiffstatCache({ git: g.git });
    const items = [card({ id: "t1" }), card({ id: "t1#2", kind: "thread" }), card({ id: "as:x", kind: "ask" }), card({ id: "pr:o/r#1", kind: "pr" }), card({ id: "t2" }), card({ id: "t3" })];
    const out = await c.apply(items, [{ id: "t1", cwd }, { id: "t1#2", cwd }, { id: "t2", cwd: "/nonexistent/ownward-y" }]);
    expect(out[0].diffstat).toEqual({ files: 1, add: 2, del: 1 });
    expect(out.slice(1).map((x) => "diffstat" in x)).toEqual([false, false, false, false, false]);
  });

  test("在跑的 30s 内复用、过了重算；结束的只在 lastAt 变了才重算", async () => {
    let now = 0;
    const cwd = dir(), g = fakeGit({ numstat: "1\t0\ta\n" });
    const c = createDiffstatCache({ git: g.git, now: () => now });
    const tasks = [{ id: "run", cwd }, { id: "done", cwd }];
    const at = (lastRun: number, lastDone: number) => [card({ id: "run", column: "running", lastAt: lastRun }), card({ id: "done", lastAt: lastDone })];
    const diffs = () => g.calls.filter((x) => x[2] === "diff").length;
    await c.apply(at(1, 1), tasks); await c.idle();
    expect(diffs()).toBe(2);
    now = 29_000; await c.apply(at(2, 1), tasks); await c.idle();   // 在跑的 lastAt 变了也不算：30s 内复用
    expect(diffs()).toBe(2);
    now = 31_000; await c.apply(at(3, 1), tasks); await c.idle();
    expect(diffs()).toBe(3);                                         // 只有在跑的那个重算
    now = 999_000; await c.apply(at(3, 1), tasks); await c.idle();
    expect(diffs()).toBe(4);                                         // 结束的放多久都不重算
    await c.apply(at(3, 2), tasks); await c.idle();
    expect(diffs()).toBe(5);                                         // lastAt 变了才重算
  });

  test("同时最多 3 个任务在算（每个任务内 git 串行 → 最多 3 个 git 进程）", async () => {
    const cwd = dir(), g = fakeGit({ delayMs: 20 });
    const c = createDiffstatCache({ git: g.git, coldWaitMs: 5 });
    const ids = Array.from({ length: 10 }, (_, i) => `t${i}`);
    await c.apply(ids.map((id) => card({ id })), ids.map((id) => ({ id, cwd })));
    await c.idle();
    expect(g.max()).toBe(3);
    expect(c.stats.maxActive).toBe(3);
    expect(c.stats.computed).toBe(10);
  });

  test("冷启动当场等一会儿；等不到的这一帧不带，算完 onChange 补一帧；值没变不通知", async () => {
    const cwd = dir();
    let changes = 0;
    const slow = fakeGit({ numstat: "1\t1\ta\n", delayMs: 60 });
    const c = createDiffstatCache({ git: slow.git, coldWaitMs: 10, onChange: () => changes++ });
    const first = await c.apply([card({ id: "t" })], [{ id: "t", cwd }]);
    expect(first[0].diffstat).toBeUndefined();
    await c.idle();
    expect(changes).toBe(1);
    expect((await c.apply([card({ id: "t" })], [{ id: "t", cwd }]))[0].diffstat).toEqual({ files: 1, add: 1, del: 1 });
    // lastAt 变了重算，结果一样：不再通知；旧值在重算期间照给（stale-while-revalidate）
    const again = await c.apply([card({ id: "t", lastAt: 2 })], [{ id: "t", cwd }]);
    expect(again[0].diffstat).toEqual({ files: 1, add: 1, del: 1 });
    await c.idle();
    expect(changes).toBe(1);

    const fast = createDiffstatCache({ git: fakeGit({ numstat: "4\t0\ta\n" }).git, coldWaitMs: 2_000 });
    expect((await fast.apply([card({ id: "t" })], [{ id: "t", cwd }]))[0].diffstat).toEqual({ files: 1, add: 4, del: 0 });
  });

  test("cwd / startHead 变了（接力换目录）当冷启动重算，不给旧目录的值", async () => {
    const a = dir(), b = dir(), g = fakeGit({ numstat: "1\t0\ta\n" });
    const c = createDiffstatCache({ git: g.git });
    await c.apply([card({ id: "t" })], [{ id: "t", cwd: a }]);
    const out = await c.apply([card({ id: "t" })], [{ id: "t", cwd: b, startHead: "abc1234" }]);
    expect(g.calls.filter((x) => x[2] === "diff").map((x) => x[1])).toEqual([a, b]);
    expect(out[0].diffstat).toEqual({ files: 1, add: 1, del: 0 });
  });
});

describe("真实 git：和任务 diff 同一口径", () => {
  function sh(cwd: string, ...args: string[]): string {
    const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
    if (r.exitCode !== 0) throw new Error(r.stderr.toString());
    return r.stdout.toString().trim();
  }
  test("startHead 之后 agent 自己提交的 + 工作区未提交的 + 未跟踪的都算；被忽略的不算；不是仓库 → null", async () => {
    const repo = dir();
    sh(repo, "init", "-q", "-b", "main");
    writeFileSync(join(repo, "a.txt"), "1\n2\n3\n"); writeFileSync(join(repo, ".gitignore"), "*.log\n");
    sh(repo, "add", "."); sh(repo, "commit", "-qm", "init");
    const startHead = sh(repo, "rev-parse", "HEAD");
    writeFileSync(join(repo, "a.txt"), "1\nTWO\n3\n4\n"); sh(repo, "commit", "-qam", "agent");   // +2 −1
    writeFileSync(join(repo, "a.txt"), "1\nTWO\n3\n4\n5\n");                                     // +1
    writeFileSync(join(repo, "n.txt"), "x\ny\n"); writeFileSync(join(repo, "debug.log"), "ignored\n");
    expect(await computeDiffstat(repo, startHead)).toEqual({ files: 2, add: 5, del: 1 });
    expect(await computeDiffstat(repo, "0000000000000000000000000000000000000000")).toEqual({ files: 2, add: 3, del: 0 });   // 基线失效回退 HEAD
    expect(await computeDiffstat(dir(), undefined)).toBeNull();
  });

  test("上游默认分支 fast-forward 合入任务分支后，computeDiffstat 剔除上游提交；原地 main 开发保持 startHead", async () => {
    const root = dir();
    const remote = join(root, "remote.git");
    const up = join(root, "up");
    const local = join(root, "local");
    sh(root, "init", "--bare", "-q", "-b", "develop", remote);
    sh(root, "clone", "-q", remote, up);
    writeFileSync(join(up, "base.txt"), "0\n");
    sh(up, "add", ".");
    sh(up, "commit", "-qm", "base");
    sh(up, "push", "-q", "-u", "origin", "develop");

    sh(root, "clone", "-q", remote, local);
    const startHead = sh(local, "rev-parse", "HEAD");

    // 上游新增 2 个大提交
    writeFileSync(join(up, "up1.txt"), "1\n2\n3\n4\n5\n");
    sh(up, "add", ".");
    sh(up, "commit", "-qm", "upstream 1");
    writeFileSync(join(up, "up2.txt"), "a\nb\nc\n");
    sh(up, "add", ".");
    sh(up, "commit", "-qm", "upstream 2");
    sh(up, "push", "-q", "origin", "develop");
    sh(local, "fetch", "-q", "origin");

    // 任务分支 fast-forward 合入 origin/develop（含自定义默认分支 origin/HEAD -> origin/develop）
    sh(local, "checkout", "-q", "-b", "ownward/ff-test");
    sh(local, "merge", "--ff-only", "-q", "origin/develop");
    expect(await computeDiffstat(local, startHead)).toEqual({ files: 0, add: 0, del: 0 });

    // 再提交任务自己的 1 个文件
    writeFileSync(join(local, "feature.ts"), "export const ok = true;\nexport const n = 2;\n");
    sh(local, "add", "feature.ts");
    sh(local, "commit", "-qm", "feat: own change");
    expect(await computeDiffstat(local, startHead)).toEqual({ files: 1, add: 2, del: 0 });

    // 原地默认分支开发（推送到 origin/develop 后仍保持 startHead）
    sh(local, "checkout", "-q", "develop");
    sh(local, "merge", "--ff-only", "-q", "origin/develop");
    const directStart = sh(local, "rev-parse", "HEAD");
    writeFileSync(join(local, "direct.ts"), "line1\nline2\nline3\n");
    sh(local, "add", "direct.ts");
    sh(local, "commit", "-qm", "direct commit");
    sh(local, "push", "-q", "origin", "develop");
    expect(await computeDiffstat(local, directStart)).toEqual({ files: 1, add: 3, del: 0 });
  });
});
