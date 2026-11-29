import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { queryRoleSessions, RoleSessionsQueryError, type RoleAttentionDecision } from "./role-sessions.ts";
import type { DevRecentItem } from "./role-sessions.ts";
import type { WorkTask } from "./dispatch.ts";

const AT = Date.parse("2026-11-14T09:00:00.000Z");
function row(id: string, patch: Partial<DevRecentItem> = {}): DevRecentItem {
  return { id, project: "project", title: `标题 ${id}`, askTitle: `原话 ${id}`, roleId: "reporter", roleName: "周报助手",
    mode: "claude-bg", backend: "claude", providerId: "claude", status: "exited", exitCode: 0, uncertain: false,
    runnerState: { pending: [], turn: "idle" }, startedAt: new Date(AT).toISOString(), lastAt: AT,
    msgs: 2, userMsgs: 1, last: `答复 ${id}`, ...patch };
}
function task(source: DevRecentItem, patch: Partial<WorkTask> = {}): WorkTask {
  return { id: source.id, project: source.project, projectDir: "/fixture/project", cwd: "/fixture/project",
    task: source.askTitle, title: source.title, mode: source.mode as WorkTask["mode"], engine: true, startedAt: source.startedAt,
    status: source.status as WorkTask["status"], exitCode: source.exitCode, roleId: source.roleId, roleName: source.roleName, kind: source.kind as WorkTask["kind"], ...patch };
}
function query(rows: DevRecentItem[], search = "", options: { tasks?: WorkTask[]; archived?: (id: string, lastAt: number) => boolean; decisions?: RoleAttentionDecision[] } = {}) {
  return queryRoleSessions({ rows, tasks: options.tasks ?? rows.map((r) => task(r)), params: new URLSearchParams(search),
    isArchived: options.archived ?? (() => false), decisions: options.decisions, now: AT });
}
function decision(taskId: string, kind: RoleAttentionDecision["kind"] = "tool", at = AT, extra: Partial<RoleAttentionDecision> = {}): RoleAttentionDecision {
  return { id: `${taskId}:${kind}`, taskId, kind, state: "pending", requestedAt: new Date(at).toISOString(), ...extra };
}

describe("role workspace sessions", () => {
  test("filters before paging across more than 100 interleaved histories; summaries are complete", () => {
    const rows = Array.from({ length: 363 }, (_, i) => row(`task-${String(i).padStart(3, "0")}`,
      { roleId: ["reporter", "reporter-extra", "owner"][i % 3], lastAt: AT - i * 1000 }));
    const page = query(rows, "role=reporter&limit=100");
    expect(page.items).toHaveLength(100);
    expect(page.items.every((r) => r.roleId === "reporter")).toBe(true);
    expect(page.total).toBe(121);
    expect(page.roles.map((r) => [r.roleId, r.total])).toEqual([["reporter", 121], ["reporter-extra", 121], ["owner", 121]]);
    const last = query(rows, `role=reporter&limit=100&cursor=${page.nextCursor}`);
    expect(last.items).toHaveLength(21);
    expect(last.items.at(-1)!.id).toBe("task-360");
    expect(last.nextCursor).toBeNull();
    expect(new Set([...page.items, ...last.items].map((r) => r.id)).size).toBe(121);
  });

  test("equal timestamp pages have deterministic descending start/id order without skips", () => {
    const rows = Array.from({ length: 220 }, (_, i) => row(`task-${String(i).padStart(3, "0")}`,
      { startedAt: new Date(AT + i % 2 * 1000).toISOString() }));
    const ids: string[] = [];
    let cursor: string | null = null;
    do {
      const page = query([...rows].reverse(), `role=reporter&limit=17${cursor ? `&cursor=${cursor}` : ""}`);
      ids.push(...page.items.map((r) => r.id)); cursor = page.nextCursor;
    } while (cursor);
    const expected = [...rows].sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt) || b.id.localeCompare(a.id)).map((r) => r.id);
    expect(ids).toEqual(expected);
    expect(new Set(ids).size).toBe(220);
  });

  test("role summaries precede query/role/page filters and count pending and running sessions", () => {
    const rows = [row("one", { runnerState: { pending: [], turn: "running" } }),
      row("two", { runnerState: { pending: [{ toolName: "AskUserQuestion", brief: "选项" }], turn: "running" } }),
      row("other", { roleId: "owner", roleName: "Owner", lastAt: AT - 1 })];
    const result = query(rows, "role=reporter&q=one&limit=1");
    expect(result.items.map((r) => r.id)).toEqual(["one"]);
    expect(result.total).toBe(1);
    expect(result.roles).toContainEqual(expect.objectContaining({ roleId: "reporter", total: 2, running: 1, pending: 1 }));
    expect(result.roles).toContainEqual(expect.objectContaining({ roleId: "owner", total: 1 }));
    expect(query(rows, "role=nonexistent").total).toBe(0);
  });

  test("the role entry picks the newest active session even beyond the first page", () => {
    const running = { pending: [], turn: "running" };
    const rows = [row("idle-main", { kind: "role-main", msgs: 0 }),
      row("archived", { runnerState: running }), row("retired", { kind: "role-main", runnerState: running }),
      row("uncertain", { runnerState: running, uncertain: true }), row("other-role", { roleId: "other", runnerState: running }),
      ...Array.from({ length: 6 }, (_, i) => row(`history-${i}`, { lastAt: AT - i * 1000 })),
      row("blocked", { lastAt: AT - 6000 }), row("pipeline", { lastAt: AT - 7000 }),
      row("older-running-main", { kind: "role-main", lastAt: AT - 8000, runnerState: running })];
    const tasks = rows.map((r) => task(r, r.id === "retired" ? { mainNoRepo: true } : r.id === "pipeline"
      ? { pipeline: { kind: "coding", status: "running", runs: [] } } : {}));
    const options = { tasks, archived: (id: string) => id === "archived" };
    const page = query(rows, "role=reporter&includeArchived=1&limit=5", { ...options, decisions: [decision("blocked")] });
    expect(page.items.map((r) => r.id)).not.toContain("blocked");
    expect(page.roles.find((r) => r.roleId === "reporter")?.activeTaskId).toBe("blocked");
    expect(query(rows, "role=reporter&q=idle-main", { ...options, decisions: [decision("idle-main", "signoff")] }).roles[0].activeTaskId).toBe("pipeline");
    expect(query(rows.filter((r) => r.id === "idle-main"), "role=reporter").roles[0].activeTaskId).toBeUndefined();
  });

  test("an idle role's history is capped at five in descending activity order", () => {
    const rows = Array.from({ length: 7 }, (_, i) => row(`history-${i}`, { lastAt: AT + i * 1000 }));
    const page = query([...rows, row("different-role", { lastAt: AT + 8000, roleId: "other" })], "role=reporter&includeArchived=1&limit=5", {
      archived: (id) => id === "history-5",
    });
    expect(page.items.map((r) => r.id)).toEqual(["history-6", "history-5", "history-4", "history-3", "history-2"]);
    expect(page.items[1].archived).toBe(true);
    expect(page.roles.find((r) => r.roleId === "reporter")?.activeTaskId).toBeUndefined();
  });

  test("attention targets the oldest distinct task beyond first 30/global 100 and advances when handled", () => {
    const rows = Array.from({ length: 240 }, (_, i) => row(`task-${String(i).padStart(3, "0")}`, { lastAt: AT - i * 1000,
      runnerState: { pending: i === 219 ? [{ toolName: "Bash" }] : [], turn: "idle" } }));
    const old = decision("task-219", "bash", AT - 60_000), second = decision("task-159", "question", AT - 30_000);
    const first = query(rows, "role=reporter&limit=30", { decisions: [old, decision("task-219", "question", AT - 45_000), second] });
    expect(first.items.some((r) => r.id === "task-219")).toBe(false);
    expect(first.roles[0].attention).toEqual({ count: 2, taskId: "task-219", requestedAt: old.requestedAt });
    const handled = query(rows, "role=reporter&q=does-not-match", { decisions: [old, { ...old, state: "decided" }, second] });
    expect(handled.items).toEqual([]);
    expect(handled.roles[0].attention).toEqual({ count: 1, taskId: "task-159", requestedAt: second.requestedAt });
    const allHandled = query(rows, "", { decisions: [{ ...old, state: "decided" }, { ...second, state: "expired" }] });
    expect(allHandled.roles[0].attention).toBeUndefined();
    expect(allHandled.roles[0].pending).toBe(0); // Cached Runner pending must not resurrect a decided request.
  });

  test("attention includes all human request kinds and pipeline gates, excludes unread results/running/failure FYIs", () => {
    const ids = ["tool", "bash", "question", "signoff", "waiting", "stopped", "release", "unread", "running", "failed"];
    const rows = ids.map((id) => row(id, id === "signoff" ? { kind: "role-main", msgs: 0, lastAt: AT - 10 * 86_400_000 } :
      id === "running" ? { runnerState: { pending: [], turn: "running" } } : id === "failed" ? { exitCode: 1 } : {}));
    const tasks = rows.map((r) => task(r, ["waiting", "stopped", "release"].includes(r.id) ? {
      pipeline: { kind: "coding", status: r.id === "release" ? "done" : r.id as "waiting" | "stopped", runs: [] },
    } : {}));
    const decisions = (["tool", "bash", "question", "signoff"] as const).map((kind, i) => decision(kind, kind, AT - (i + 1) * 1000));
    const result = query(rows, "", { tasks, decisions });
    expect(result.roles[0].attention?.count).toBe(7);
    expect(result.roles[0].attention?.taskId).toBe("signoff");
    const releasedTasks = tasks.map((t) => t.pipeline ? { ...t, pipeline: { ...t.pipeline, status: "done" as const, released: true } } : t);
    expect(query(rows, "", { tasks: releasedTasks, decisions: [] }).roles[0].attention).toBeUndefined();
  });

  test("archived/stale prior-run requests do not count; a genuinely new request restores attention", () => {
    const rows = [row("archived"), row("new-activity"), row("prior-run"), row("terminal")];
    const tasks = rows.map((r) => task(r, r.id === "prior-run" ? { runId: "new-run" } :
      r.id === "terminal" ? { endedAt: new Date(AT + 2000).toISOString() } : {}));
    const decisions = [decision("archived", "signoff", AT - 1000), decision("new-activity", "question", AT + 2000),
      decision("prior-run", "tool", AT, { runId: "old-run" }), decision("terminal", "tool", AT)];
    const result = query(rows, "includeArchived=1", { tasks, decisions,
      archived: (id, lastAt) => ["archived", "new-activity"].includes(id) && lastAt <= AT + 1000 });
    expect(result.roles[0].attention).toEqual({ count: 1, taskId: "new-activity", requestedAt: new Date(AT + 2000).toISOString() });
    expect(result.items.find((r) => r.id === "archived")?.archived).toBe(true);
    expect(result.items.find((r) => r.id === "new-activity")?.archived).toBe(false);
    expect(query(rows, "archived=1", { tasks, decisions, archived: () => true }).roles[0].attention).toBeUndefined();
  });

  test("attention uses exact role IDs and stable task-id ties, including unassigned", () => {
    const rows = [row("z"), row("a"), row("other", { roleId: "other" }), row("unassigned", { roleId: undefined })];
    const decisions = rows.map((r) => decision(r.id));
    const result = query(rows, "role=reporter", { decisions });
    expect(result.roles.find((r) => r.roleId === "reporter")?.attention).toEqual({ count: 2, taskId: "a", requestedAt: new Date(AT).toISOString() });
    expect(result.roles.find((r) => r.roleId === "other")?.attention?.taskId).toBe("other");
    expect(result.roles.find((r) => r.roleId === "")?.attention?.taskId).toBe("unassigned");
  });

  test("existing main identity comes from full history before paging/search, with active main preferred", () => {
    const rows = Array.from({ length: 160 }, (_, i) => row(`task-${i}`, { lastAt: AT - i * 1000 }));
    rows[150] = row("consult-main", { kind: "role-main", lastAt: AT - 150_000 });
    rows.push(row("archived-main", { kind: "role-main", lastAt: AT - 160_000 }));
    const tasks = [task(rows.at(-1)!), ...rows.slice(0, -1).map((r) => task(r))];
    const result = query(rows, "includeArchived=1&q=task&limit=30", { tasks, archived: (id) => id === "archived-main" });
    expect(result.items.some((r) => r.kind === "role-main")).toBe(false);
    expect(result.roles[0].mainTaskId).toBe("consult-main");
    const retired = tasks.map((t) => t.id === "consult-main" ? { ...t, mainNoRepo: true } : t);
    expect(query(rows, "includeArchived=1", { tasks: retired }).roles[0].mainTaskId).toBe("archived-main");
  });

  test("independentTotal counts all query matches without subtracting a main outside the filtered page", () => {
    const rows = Array.from({ length: 65 }, (_, i) => row(`independent-${i}`, { title: "matching work", askTitle: "matching work", lastAt: AT - i * 1000 }));
    rows.push(row("main", { kind: "role-main", title: "long conversation", askTitle: "long conversation", lastAt: AT - 100_000 }));
    const filtered = query(rows, "role=reporter&q=matching&limit=30");
    expect(filtered.items).toHaveLength(30);
    expect(filtered.total).toBe(65);
    expect(filtered.independentTotal).toBe(65);
    expect(filtered.roles[0].mainTaskId).toBe("main");
    expect(query(rows).total).toBe(66);
    expect(query(rows).independentTotal).toBe(65);
    expect(query(rows, "q=long").total).toBe(1);
    expect(query(rows, "q=long").independentTotal).toBe(0);
  });

  test("exact ownership preserves historical IDs and never infers a role from names", () => {
    const rows = [row("known"), row("historical", { roleId: "deleted-role", roleName: "周报助手" }),
      row("unassigned", { roleId: undefined, roleName: "周报助手" })];
    expect(query(rows, "role=reporter").items.map((r) => r.id)).toEqual(["known"]);
    expect(query(rows, "role=deleted-role").items.map((r) => r.id)).toEqual(["historical"]);
    const result = query(rows, "unassigned=1");
    expect(result.items.map((r) => r.id)).toEqual(["unassigned"]);
    expect(result.roles).toContainEqual(expect.objectContaining({ roleId: "", roleName: "", total: 1 }));
  });

  test("archive scopes are complementary and new activity restores a session", () => {
    const rows = [row("archived"), row("returned", { lastAt: AT + 1 }), row("live")];
    const archive = { archived: AT, returned: AT };
    const options = { archived: (id: string, at: number) => id in archive && at <= archive[id] };
    expect(query(rows, "", options).items.map((r) => r.id)).toEqual(["returned", "live"]);
    const gone = query(rows, "archived=1", options);
    expect(gone.items.map((r) => r.id)).toEqual(["archived"]);
    expect(gone.items[0].archived).toBe(true);
    expect(gone.roles[0].total).toBe(1);
    expect(query(rows, "includeArchived=1", options).items).toHaveLength(3);
  });

  test("authoritative empty tasks survive index lag, preserve role-main and provider, exclude internal tasks", () => {
    const tasks = [task(row("empty"), { status: "running", exitCode: undefined, mode: "codebuddy-bg" }),
      task(row("main"), { kind: "role-main" }), task(row("unknown"), { uncertain: true }),
      ...(["routine", "evolve", "org-main"] as const).map((kind) => task(row(kind), { kind })),
      task(row("terminal"), { engine: false, mode: "terminal" })];
    const result = query([], "includeArchived=1", { tasks });
    expect(result.items.map((r) => r.id).sort()).toEqual(["empty", "main", "unknown"]);
    expect(result.items.find((r) => r.id === "empty")).toMatchObject({ providerId: "codebuddy", msgs: 0, last: "", runnerState: { pending: [], turn: "" } });
    expect(result.items.find((r) => r.id === "main")!.kind).toBe("role-main");
    expect(result.items.find((r) => r.id === "unknown")!.uncertain).toBe(true);
    expect(result.roles[0]).toMatchObject({ total: 3, running: 1 });
    expect(result.items.every((r) => !("runId" in r) && !("commandId" in r))).toBe(true);
  });

  test("only returns client fields, keeps input untouched and searches titles/previews case-insensitively", () => {
    const source = { ...row("one", { askTitle: "Draft WEEKLY report" }), ik: "runner:private", task: "server source", modelInput: true };
    const result = query([source], "q=weekly");
    expect(result.items).toHaveLength(1);
    expect(result.items[0]).not.toHaveProperty("ik");
    expect(result.items[0]).not.toHaveProperty("task");
    expect(result.items[0]).not.toHaveProperty("modelInput");
    expect(source.ik).toBe("runner:private");
    expect(source).not.toHaveProperty("archived");
  });

  test("cursor validates format, query scope, unknown anchors and anchor changes", () => {
    const rows = [row("a"), row("b"), row("c")];
    const first = query(rows, "role=reporter&limit=1");
    for (const cursor of ["", "%%%", "e30", Buffer.from("null").toString("base64url"), "x".repeat(4097)]) {
      expect(() => query(rows, `cursor=${encodeURIComponent(cursor)}`)).toThrow(RoleSessionsQueryError);
    }
    for (const scope of ["role=owner", "unassigned=1", "role=reporter&q=other", "role=reporter&includeArchived=1", "role=reporter&archived=1"]) {
      expect(() => query(rows, `${scope}&cursor=${first.nextCursor}`)).toThrow(RoleSessionsQueryError);
    }
    const parsed = JSON.parse(Buffer.from(first.nextCursor!, "base64url").toString());
    const unknown = Buffer.from(JSON.stringify({ ...parsed, id: "does-not-exist" })).toString("base64url");
    expect(() => query(rows, `role=reporter&cursor=${unknown}`)).toThrow(RoleSessionsQueryError);
    expect(() => query(rows.map((r) => r.id === parsed.id ? { ...r, lastAt: AT + 1 } : r), `role=reporter&cursor=${first.nextCursor}`)).toThrow(RoleSessionsQueryError);
  });

  test("rejects ambiguous/malformed filters and bounds page size", () => {
    for (const params of ["role=", "role=%20", "role=reporter&unassigned=1", "unassigned=true", "archived=0", "includeArchived=false",
      "archived=1&includeArchived=1", "role=a&role=b", "q=a&q=b", "limit=0", "limit=-1", "limit=1.5", "limit=no", "limit=", "limit=Infinity"]) {
      expect(() => query([], params), params).toThrow(RoleSessionsQueryError);
    }
    const rows = Array.from({ length: 150 }, (_, i) => row(String(i)));
    expect(query(rows).items).toHaveLength(30);
    expect(query(rows, "limit=10000").items).toHaveLength(100);
    expect(query([])).toEqual({ ok: true, items: [], nextCursor: null, total: 0, independentTotal: 0, roles: [] });
  });

  test("HTTP endpoint includes new tasks despite warm cache; legacy recent remains unchanged", async () => {
    const root = mkdtempSync(join(tmpdir(), "ownward-role-sessions-")), data = join(root, "data"), cwd = join(root, "project");
    try {
      mkdirSync(cwd); mkdirSync(join(data, "tasks"), { recursive: true });
      const existing = task(row("existing"), { projectDir: cwd, cwd });
      writeFileSync(join(data, "tasks.json"), JSON.stringify([existing]));
      writeFileSync(join(data, "tasks/existing.session.json"), JSON.stringify({ messages: [{ role: "user", text: "先前问题" }, { role: "assistant", text: "先前回答" }], lastActivityAt: AT }));
      writeFileSync(join(root, "config.json"), JSON.stringify({ vault: { root: join(root, "vault") }, architecture: { allowedRoots: [cwd] } }));
      const script = `
        const {handleWorkbench} = await import(${JSON.stringify(join(import.meta.dir, "workbench.ts"))});
        const {addTask} = await import(${JSON.stringify(join(import.meta.dir, "dispatch.ts"))});
        const call = async (path, method="GET") => { const u=new URL("http://localhost"+path); const r=await handleWorkbench(new Request(u,{method}),u); return {status:r.status,body:await r.json()}; };
        const initial=await call("/api/work/role-sessions?role=reporter");
        addTask(${JSON.stringify(task(row("new-empty"), { projectDir: cwd, cwd, status: "running", exitCode: undefined }))});
        const fresh=await call("/api/work/role-sessions?role=reporter"),recent=await call("/api/dev/recent"),invalid=await call("/api/work/role-sessions?role=reporter&unassigned=1"),method=await call("/api/work/role-sessions","POST");
        const {decisionStore}=await import(${JSON.stringify(join(import.meta.dir, "kernel/approval/store.ts"))});
        const store=decisionStore(${JSON.stringify(data)}),request={id:"new-empty:fixture",taskId:"new-empty",sessionId:"new-empty",requestId:"fixture",runId:"fixture-run",kind:"question",subject:{toolName:"AskUserQuestion",brief:"选择一个选项"},policy:null,state:"pending",requestedAt:new Date().toISOString()};
        store.append(request);
        const attention=await call("/api/work/role-sessions?role=reporter");
        store.append({...request,state:"decided",outcome:{by:"human",choice:"answer",answer:"继续",at:new Date().toISOString(),via:"web"}});
        const handled=await call("/api/work/role-sessions?role=reporter");
        console.log(JSON.stringify({initial,fresh,recent,invalid,method,attention,handled}));`;
      const proc = Bun.spawn([process.execPath, "--eval", script], { cwd: import.meta.dir,
        env: { ...process.env, HOME: root, OWNWARD_CONFIG_ROOT: root, OWNWARD_DATA_ROOT: data, OWNWARD_SOURCE_ROOT: join(import.meta.dir, "..") }, stdout: "pipe", stderr: "pipe" });
      const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      expect(code, err).toBe(0);
      const result = JSON.parse(out.trim().split("\n").at(-1)!);
      expect(result.initial.status).toBe(200);
      expect(result.initial.body.items.map((r: any) => r.id)).toEqual(["existing"]);
      expect(result.fresh.body.items.map((r: any) => r.id).sort()).toEqual(["existing", "new-empty"]);
      expect(result.fresh.body.total).toBe(2);
      expect(result.recent.body.map((r: any) => r.id)).toEqual(["existing"]);
      expect(result.invalid.status).toBe(400);
      expect(result.invalid.body.errorCode).toBe("ROLE_SESSIONS_QUERY_INVALID");
      expect(result.method.status).toBe(405);
      expect(result.attention.body.roles[0].attention).toMatchObject({ count: 1, taskId: "new-empty" });
      expect(result.handled.body.roles[0].attention).toBeUndefined();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
