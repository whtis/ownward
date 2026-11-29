// GET /api/decisions 的排序与截断：ApprovalService.list / listPage + parseDecisionsLimit（纯读，直接往 DecisionStore 里写记录）
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { ApprovalService, DECISIONS_LIMIT_DEFAULT, DECISIONS_LIMIT_MAX, parseDecisionsLimit } from "./service.ts";
import { decisionStore } from "./store.ts";
import type { Decision } from "./decision.ts";

const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });

function seeded(rows: { id: string; state: Decision["state"]; requestedAt: string; at?: string; taskId?: string }[]) {
  const root = mkdtempSync(join(tmpdir(), "ownward-decisions-list-")); roots.push(root);
  const store = decisionStore(root);
  for (const r of rows) store.append({
    id: r.id, taskId: r.taskId ?? "t", sessionId: "s", requestId: r.id, runId: "run", kind: "bash",
    subject: { toolName: "Bash", brief: r.id } as any, policy: null, state: r.state, requestedAt: r.requestedAt,
    ...(r.at ? { outcome: { by: "human", choice: "allow", at: r.at } as any } : {}),
  });
  return new ApprovalService(root);
}

test("decided：按 outcome.at（没有就 requestedAt）降序，同一时刻按 id 定序；limit 截前 N 条，total 是截断前总数", () => {
  const svc = seeded([
    { id: "a", state: "decided", requestedAt: "2026-11-04T01:00:00.000Z", at: "2026-11-04T05:00:00.000Z" },
    { id: "b", state: "decided", requestedAt: "2026-11-04T04:00:00.000Z", at: "2026-11-04T04:30:00.000Z" },
    { id: "c", state: "decided", requestedAt: "2026-11-04T06:00:00.000Z" },                                   // 没有 outcome：按 requestedAt
    { id: "e", state: "decided", requestedAt: "2026-11-04T02:00:00.000Z", at: "2026-11-04T05:00:00.000Z" },  // 与 a 同一时刻
    { id: "d", state: "decided", requestedAt: "2026-11-04T02:00:00.000Z", at: "2026-11-04T05:00:00.000Z" },
    { id: "p", state: "pending", requestedAt: "2026-11-04T07:00:00.000Z" },
  ]);
  expect(svc.list({ state: "decided" }).map((d) => d.id)).toEqual(["c", "a", "d", "e", "b"]);
  expect(svc.listPage({ state: "decided", limit: 2 })).toMatchObject({ total: 5 });
  expect(svc.listPage({ state: "decided", limit: 2 }).items.map((d) => d.id)).toEqual(["c", "a"]);
  expect(svc.list({ state: "decided", limit: 1 }).map((d) => d.id)).toEqual(["c"]);
});

test("pending：按 requestedAt 升序（先来的先答），同一时刻按 id 定序", () => {
  const svc = seeded([
    { id: "late", state: "pending", requestedAt: "2026-11-04T09:00:00.000Z" },
    { id: "y", state: "pending", requestedAt: "2026-11-04T08:00:00.000Z" },
    { id: "x", state: "pending", requestedAt: "2026-11-04T08:00:00.000Z" },
    { id: "early", state: "pending", requestedAt: "2026-11-04T07:00:00.000Z" },
    { id: "done", state: "decided", requestedAt: "2026-11-04T01:00:00.000Z", at: "2026-11-04T10:00:00.000Z" },
  ]);
  expect(svc.list({ state: "pending" }).map((d) => d.id)).toEqual(["early", "x", "y", "late"]);
  expect(svc.list({ state: "pending", limit: 2 }).map((d) => d.id)).toEqual(["early", "x"]);
  // 不带 state：新→旧（按最近一次变化）
  expect(svc.list().map((d) => d.id)).toEqual(["done", "late", "x", "y", "early"]);
});

test("limit 解析：缺省 200、上限 1000、非正整数拒收", () => {
  expect(parseDecisionsLimit(null)).toBe(DECISIONS_LIMIT_DEFAULT);
  expect(parseDecisionsLimit("")).toBe(200);
  expect(parseDecisionsLimit("50")).toBe(50);
  expect(parseDecisionsLimit("1")).toBe(1);
  expect(parseDecisionsLimit("5000")).toBe(DECISIONS_LIMIT_MAX);
  expect(DECISIONS_LIMIT_MAX).toBe(1000);
  for (const bad of ["0", "-1", "1.5", "abc", "1e3", " 5"]) expect(parseDecisionsLimit(bad)).toBeNull();
});

describe("Decision.rememberLimit：派生字段三端直接用（移动端 M2 提的缺口）", () => {
  const row = (requestId: string, subject: Decision["subject"], extra: Partial<Decision> = {}) => ({
    id: `t:${requestId}`, taskId: "t", sessionId: "s", requestId, runId: "run", kind: "bash" as const, subject, policy: null, state: "pending" as const, requestedAt: "2026-11-04T00:00:00.000Z", ...extra,
  });
  test("list / get 都带 rememberLimit，且和会话 DTO pending[] 同一条规则", () => {
    const root = mkdtempSync(join(tmpdir(), "ownward-decisions-limit-")); roots.push(root);
    const store = decisionStore(root);
    store.append(row("force", { toolName: "Bash", command: "git push --force origin x", brief: "" }));
    store.append(row("ls", { toolName: "Bash", command: "ls && rm -rf /tmp/x", brief: "" }));
    store.append(row("plain", { toolName: "Bash", command: "bun test", brief: "" }));
    store.append(row("credentials", { toolName: "Bash", command: "cat .env", brief: "" }, { policy: { verdict: "ask", why: "碰到凭据" }, rememberLimit: "any" }));
    store.append(row("q", { toolName: "AskUserQuestion", brief: "选哪个", question: "选哪个" }, { kind: "question", policy: null }));
    store.append(row("allowed", { toolName: "Bash", command: "bun test", brief: "" }, { policy: { verdict: "allow", why: "白名单" } }));
    store.append(row("assign", { toolName: "Bash", command: "FOO=1", brief: "" }));
    const svc = new ApprovalService(root), by = Object.fromEntries(svc.list().map((d) => [d.requestId, d.rememberLimit]));
    expect(by).toEqual({ force: "session", ls: "session", plain: "any", credentials: "none", q: "none", allowed: "none", assign: "none" });
    expect(svc.get("t:force")?.rememberLimit).toBe("session");
    // 落盘的行也是完整快照：另一个进程（own CLI / 下一次启动）读出来不用再算
    const lines = readFileSync(join(root, "kernel", "decisions.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines.every((l) => ["none", "session", "any"].includes(l.rememberLimit))).toBe(true);
  });
  test("升级前写的旧行没有 rememberLimit：读出来补齐，不改写文件", () => {
    const root = mkdtempSync(join(tmpdir(), "ownward-decisions-legacy-")); roots.push(root);
    mkdirSync(join(root, "kernel"), { recursive: true });
    const legacy = row("old", { toolName: "Bash", command: "sudo rm -rf /", brief: "" }) as Record<string, unknown>;
    const raw = JSON.stringify(legacy) + "\n" + JSON.stringify({ ...legacy, id: "t:bad", requestId: "bad", rememberLimit: "whatever" }) + "\n"
      + JSON.stringify({ ...legacy, id: "t:ask", requestId: "ask", policy: { verdict: "ask", why: "碰到凭据" }, rememberLimit: "any" }) + "\n";
    writeFileSync(join(root, "kernel", "decisions.jsonl"), raw);
    const svc = new ApprovalService(root);
    expect(svc.get("t:old")?.rememberLimit).toBe("session");
    expect(svc.get("t:bad")?.rememberLimit).toBe("session");   // 不合法的值也按规则重算
    expect(svc.get("t:ask")?.rememberLimit).toBe("none");
    expect(svc.overlayPending("s", [{ requestId: "ask" }])).toMatchObject([{ rememberLimit: "none" }]);
    expect(readFileSync(join(root, "kernel", "decisions.jsonl"), "utf8")).toBe(raw);   // 只读不改写
  });
});
