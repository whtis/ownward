// Codex 预审：假的执行器，不跑真 codex。预审只是参考——这里也验它绝不改 Decision 的 state / outcome
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { ApprovalService, type PrecheckDeps } from "./service.ts";
import { withRememberLimit, type Decision } from "./decision.ts";
import { createLimiter, parsePrecheck, precheckArgv, type PrecheckExec } from "./precheck.ts";

const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function rig(exec: PrecheckExec, over: Partial<PrecheckDeps> = {}, kind: Decision["kind"] = "bash") {
  const root = mkdtempSync(join(tmpdir(), "ownward-precheck-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const calls: Parameters<PrecheckExec>[0][] = [];
  const svc = new ApprovalService(root, { onPending: () => {}, precheck: { enabled: () => true, timeoutSec: () => 7, bin: () => "codex-x", cwdOf: () => "/tmp", exec: (a) => { calls.push(a); return exec(a); }, ...over } });
  const d = svc.store.append(withRememberLimit({ id: "t:r1", taskId: "t", sessionId: "s", requestId: "r1", runId: "run", kind, subject: kind === "bash" ? { toolName: "Bash", command: "git push origin main", brief: "Bash: git push origin main" } : { toolName: "AskUserQuestion", brief: "?" }, policy: { verdict: "ask", why: "推受保护分支" }, state: "pending", requestedAt: new Date().toISOString() }));
  return { svc, d, calls };
}

describe("Codex 预审", () => {
  test("成功：只读参数、超时秒数、提示词带命令与策略 why；结果写 precheck，state 不变", async () => {
    const r = rig(async () => ({ code: 0, stdout: '{"risk":"high","summary":"推到 main，会绕过评审","concerns":["没有 PR"]}' }));
    await r.svc.startPrecheck(r.d);
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]).toMatchObject({ bin: "codex-x", cwd: "/tmp", timeoutMs: 7000, argv: ["codex-x", "exec", "--sandbox", "read-only", "--skip-git-repo-check", "--ephemeral", "-C", "/tmp", "-"] });
    expect(r.calls[0]!.input).toContain("git push origin main");
    expect(r.calls[0]!.input).toContain("推受保护分支");
    expect(r.svc.get("t:r1")).toMatchObject({ state: "pending", precheck: { by: "codex", risk: "high", summary: "推到 main，会绕过评审", concerns: ["没有 PR"] } });
    expect(r.svc.get("t:r1")!.outcome).toBeUndefined();
    // 同一条只预审一次
    expect(r.svc.startPrecheck(r.d)).toBeNull();
  });
  test("超时：写 error", async () => {
    const r = rig(async () => ({ code: 124, stdout: "" }));
    await r.svc.startPrecheck(r.d);
    expect(r.svc.get("t:r1")!.precheck).toMatchObject({ by: "codex", error: "超过 7 秒没回" });
    expect(r.svc.get("t:r1")!.state).toBe("pending");
  });
  test("非 JSON 输出：写 error", async () => {
    const r = rig(async () => ({ code: 0, stdout: "我觉得风险不大" }));
    await r.svc.startPrecheck(r.d);
    expect(r.svc.get("t:r1")!.precheck).toMatchObject({ error: "预审没有回 JSON" });
  });
  test("回来时已收敛：丢掉不写", async () => {
    let release!: () => void; const gate = new Promise<void>((res) => { release = res; });
    const r = rig(async () => { await gate; return { code: 0, stdout: '{"risk":"low","summary":"只读"}' }; });
    const p = r.svc.startPrecheck(r.d)!;
    await Bun.sleep(5);
    r.svc.store.append({ ...r.d, state: "decided", outcome: { by: "human", choice: "allow", at: new Date().toISOString() } });
    release(); await p;
    expect(r.svc.get("t:r1")!.precheck).toBeUndefined();
    expect(r.svc.get("t:r1")!.state).toBe("decided");
  });
  test("开关关着不跑；提问 / 拍板不预审", async () => {
    const off = rig(async () => ({ code: 0, stdout: "{}" }), { enabled: () => false });
    expect(off.svc.startPrecheck(off.d)).toBeNull();
    expect(off.calls).toEqual([]);
    const q = rig(async () => ({ code: 0, stdout: "{}" }), {}, "question");
    expect(q.svc.startPrecheck(q.d)).toBeNull();
  });
  test("parsePrecheck：容忍代码块；risk 非法 / 缺 summary 当失败；summary 截 60 字", () => {
    expect(parsePrecheck('```json\n{"risk":"medium","summary":"x"}\n```', "a")).toMatchObject({ risk: "medium", summary: "x" });
    expect(parsePrecheck('{"risk":"huge","summary":"x"}', "a")).toHaveProperty("error");
    expect(parsePrecheck('{"risk":"low"}', "a")).toHaveProperty("error");
    expect((parsePrecheck(JSON.stringify({ risk: "low", summary: "长".repeat(100) }), "a") as any).summary).toHaveLength(60);
    expect(precheckArgv("codex", "/x")).toContain("read-only");
  });
  test("最多同时 2 个，多的排队", async () => {
    const lim = createLimiter(2); let peak = 0, live = 0;
    const job = () => lim.run(async () => { live++; peak = Math.max(peak, live); await Bun.sleep(5); live--; });
    await Promise.all([job(), job(), job(), job(), job()]);
    expect(peak).toBe(2);
  });
});
