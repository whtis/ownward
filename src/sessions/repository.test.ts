import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { canRecoverSessionLock, claimStaleSessionLock, SESSION_LOCK_STALE_MS, SessionRepository, SessionRepositoryError, writeAllSync, type SessionStore } from "./repository.ts";

const roots: string[] = [];
const fresh = () => { const r = mkdtempSync(join(tmpdir(), "ownward-sessions-")); roots.push(r); return r; };
afterEach(() => { while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true }); });
// 新 Codex 会话没指定型号时跟随 $CODEX_HOME/config.toml（defaultCodexModel）。钉一个空的 CODEX_HOME，
// 别吃跑测试这台机器的 ~/.codex——不然「默认型号」断言在配了 gpt-6-astra 的机器上红、别处绿（SELF.md 守则 6）
const savedCodexHome = process.env.CODEX_HOME, isolatedCodexHome = mkdtempSync(join(tmpdir(), "ownward-codex-home-"));
beforeAll(() => { process.env.CODEX_HOME = isolatedCodexHome; });
afterAll(() => { if (savedCodexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = savedCodexHome; rmSync(isolatedCodexHome, { recursive: true, force: true }); });
function json(root: string, rel: string, value: unknown) {
  const file = join(root, rel); mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2));
}
function task(id: string, mode: string, startedAt?: string) { return { id, mode, cwd: `/${id}`, startedAt }; }

describe("SessionRepository dual read", () => {
  test("remove：删掉一条会话记录、别的不动、重复删回 false；接力链上的拒绝", () => {
    const root = fresh(), cwd = join(root, "repo"); mkdirSync(cwd);
    const repo = new SessionRepository(root), a = repo.reserve({ taskId: "a", providerId: "claude", cwd }), b = repo.reserve({ taskId: "b", providerId: "claude", cwd });
    expect(repo.remove(a.id)).toBe(true);
    expect(new SessionRepository(root).list().map((s) => s.id)).toEqual([b.id]);
    expect(repo.getByTaskId("a")).toBeNull();
    expect(repo.remove(a.id)).toBe(false);
    const moved = repo.handoff({ taskId: "b", expectedSessionId: b.id, providerId: "codex", reason: "quota" });
    expect(() => repo.remove(moved.previous.id)).toThrow("SESSION_REMOVE_LINKED");
    expect(() => repo.remove(moved.current.id)).toThrow("SESSION_REMOVE_LINKED");
    expect(new SessionRepository(root).list()).toHaveLength(2);
  });
  test("history reset is durable two-phase and idempotent",()=>{const root=fresh(),cwd=join(root,"repo");mkdirSync(cwd);const repo=new SessionRepository(root);repo.bind({taskId:"reset",providerId:"claude",nativeRef:"old-ref",cwd});expect(repo.beginHistoryReset("reset","command-reset").pendingHistoryReset).toMatchObject({commandId:"command-reset",previousNativeRef:"old-ref"});expect(()=>repo.beginHistoryReset("reset","other-command")).toThrow("SESSION_HISTORY_RESET_PENDING");expect(repo.finishHistoryReset("reset","command-reset",true)).toMatchObject({nativeRef:null,historyResetCommandId:"command-reset",previousRefs:["old-ref"]});expect(repo.finishHistoryReset("reset","command-reset",true).nativeRef).toBeNull();});

  test("archived orphan provenance is strict, remains readable and every repository mutation fails closed", () => {
    const root=fresh(),stamp="2026-01-01T00:00:00.000Z",hash="a".repeat(64),record={id:"archived",providerId:"claude",nativeRef:"native-kept",previousRefs:[],cwd:"/gone",control:"external",taskIds:[],recoverable:true,source:"legacy",createdAt:stamp,updatedAt:stamp,archive:{state:"orphaned-task-link",originalTaskRefs:["lost-task"],migrationId:"stage6-kernel-sessions-v1",reason:"task-record-missing",sourceAggregateSha256:hash}};
    json(root,"kernel/sessions.json",{schemaVersion:1,sessions:[record]});const repo=new SessionRepository(root);
    expect(repo.getById("archived")).toMatchObject({nativeRef:"native-kept",taskIds:[],archive:{originalTaskRefs:["lost-task"]}});
    expect(repo.getByTaskId("lost-task")).toBeNull();
    for(const mutate of[()=>repo.setControl("archived","ownward"),()=>repo.updateGrants("archived",{access:"workspace"}),()=>repo.clearNativeRef("archived"),()=>repo.bind({taskId:"lost-task",providerId:"claude",nativeRef:"native-kept",cwd:"/gone"})])expect(mutate).toThrow("SESSION_ARCHIVED_READ_ONLY");
    for(const bad of[{...record,taskIds:["lost-task"]},{...record,archive:{...record.archive,extra:true}},{...record,archive:{...record.archive,sourceAggregateSha256:"bad"}}]){json(root,"kernel/sessions.json",{schemaVersion:1,sessions:[bad]});expect(()=>new SessionRepository(root).list()).toThrow(SessionRepositoryError);}
  });
  test("primary store is the exclusive read view and legacy misses cannot become phantom sessions", () => {
    const root = fresh();
    json(root, "tasks.json", [task("legacy", "claude-bg", "2026-01-01")]);
    json(root, "tasks/legacy.session.json", { toolSessionId: "native" });
    const store: SessionStore = { schemaVersion: 1, sessions: [{
      id: "repo", providerId: "claude", nativeRef: "repo-native", cwd: "/repo", control: "observing",
      taskIds: ["repo-task"], recoverable: true, source: "native",
      createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
    }] };
    json(root, "kernel/sessions.json", store);
    const repo = new SessionRepository(root);
    expect(repo.getByTaskId("legacy")).toBeNull();
    expect(repo.getByTaskId("repo-task")).toMatchObject({ id: "repo", cwd: "/repo", control: "observing" });
  });

  test("corrupt new store fails closed instead of falling back", () => {
    const root = fresh();
    json(root, "tasks.json", [task("legacy", "claude-bg", "2026-01-01")]);
    mkdirSync(join(root,"kernel")); writeFileSync(join(root, "kernel/sessions.json"), "{");
    expect(() => new SessionRepository(root).list()).toThrow(SessionRepositoryError);
  });

  test("primary reads isolate both healthy and corrupt legacy meta", () => {
    const root = fresh();
    json(root, "tasks.json", [task("bad", "claude-bg", "2026-01-01"), task("good", "claude-bg", "2026-01-02")]);
    mkdirSync(join(root, "tasks"), { recursive: true });
    writeFileSync(join(root, "tasks/bad.session.json"), "{");
    json(root, "tasks/good.session.json", { toolSessionId: "good-native" });
    json(root, "kernel/sessions.json", { schemaVersion: 1, sessions: [{
      id: "persisted", providerId: "codex", nativeRef: "00000000-0000-4000-8000-000000000002", cwd: "/persisted", control: "ownward",
      taskIds: ["persisted-task"], recoverable: true, source: "native",
      createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
    }] });
    const repo = new SessionRepository(root);
    expect(repo.getByTaskId("persisted-task")?.id).toBe("persisted");
    expect(repo.getByTaskId("good")).toBeNull();
    expect(repo.getByTaskId("bad")).toBeNull();
  });

  test("atomic writes use private mode and writeAllSync retries short writes", () => {
    const bytes = new TextEncoder().encode("abcdef");
    const chunks: string[] = [];
    writeAllSync(123, bytes, ((_fd: number, data: Uint8Array, offset: number, length: number) => {
      const count = Math.min(2, length);
      chunks.push(new TextDecoder().decode(data.subarray(offset, offset + count)));
      return count;
    }));
    expect(chunks.join("")).toBe("abcdef");
    expect(() => writeAllSync(123, bytes, () => 0)).toThrow("写入无进展");
    const root = fresh();
    new SessionRepository(root).reserve({ taskId: "private", providerId: "claude", cwd: "/repo" });
    if (process.platform !== "win32") expect(statSync(join(root, "kernel/sessions.json")).mode & 0o777).toBe(0o600);
  });

  test("delayed native bind is synchronous and merges an existing native identity", () => {
    const root = fresh();
    const repo = new SessionRepository(root);
    repo.bind({ taskId: "first", providerId: "claude", nativeRef: "native", cwd: "/first", control: "observing" });
    const merged = repo.bind({ taskId: "late", providerId: "claude", nativeRef: "native", cwd: "/late", control: "ownward" });
    expect(merged.taskIds).toEqual(["first", "late"]);
    expect(new SessionRepository(root).list()).toHaveLength(1);
    expect(new SessionRepository(root).getByTaskId("late")?.nativeRef).toBe("native");
  });

  test("reserve fixes canonical identity before native bind and merge keeps the reserved id", () => {
    const root = fresh(), repo = new SessionRepository(root);
    const reserved = repo.reserve({ taskId: "reserved-task", providerId: "claude", cwd: "/reserved" });
    expect(reserved).toMatchObject({ id: "reserved-task", nativeRef: null, recoverable: false });
    repo.bind({ taskId: "older-task", providerId: "claude", nativeRef: "native-shared", cwd: "/older" });
    const bound = repo.bind({ taskId: "reserved-task", providerId: "claude", nativeRef: "native-shared", cwd: "/reserved" });
    expect(bound).toMatchObject({ id: "reserved-task", nativeRef: "native-shared", recoverable: true });
    expect(bound.taskIds).toEqual(["older-task", "reserved-task"]);
    expect(new SessionRepository(root).findByNative("claude", "native-shared")?.id).toBe("reserved-task");
  });

  test("两个进程并发 reserve 经显式 CAS 重试后不丢身份", async () => {
    const root = fresh(), moduleUrl = new URL("./repository.ts", import.meta.url).href;
    const children = ["task-a", "task-b"].map((taskId) => Bun.spawn([process.execPath, "-e", `
      const {SessionRepository,SessionRepositoryError}=await import(${JSON.stringify(moduleUrl)});
      for(let n=0;;n++){try{new SessionRepository(${JSON.stringify(root)}).reserve({taskId:${JSON.stringify(taskId)},providerId:"codex",cwd:"/${taskId}"});break}catch(e){if(!(e instanceof SessionRepositoryError)||n>=30)throw e;await Bun.sleep(5)}}
    `], { stdout: "ignore", stderr: "pipe" }));
    expect(await Promise.all(children.map((p) => p.exited))).toEqual([0, 0]);
    const repo = new SessionRepository(root);
    expect(repo.list().map((s) => s.id).sort()).toEqual(["task-a", "task-b"]);
    expect(repo.getByTaskId("task-a")?.id).toBe("task-a");
    expect(repo.getByTaskId("task-b")?.id).toBe("task-b");
  });

  test("native ref rotation keeps history searchable", () => {
    const root = fresh();
    const repo = new SessionRepository(root);
    repo.bind({ taskId: "task", providerId: "claude", nativeRef: "old-ref", cwd: "/task", control: "observing" });
    repo.bind({ taskId: "task", providerId: "claude", nativeRef: "new-ref", cwd: "/task", control: "ownward" });
    expect(repo.getByTaskId("task")).toMatchObject({ nativeRef: "new-ref", previousRefs: ["old-ref"] });
    expect(repo.findByNative("claude", "old-ref")?.id).toBe("task");
    expect(repo.findByNative("claude", "new-ref")?.id).toBe("task");
    expect(new SessionRepository(root).list()).toHaveLength(1);
  });

  test("identical bind is a true no-op while changed cwd/control are persisted", async () => {
    const root = fresh();
    const repo = new SessionRepository(root);
    repo.bind({ taskId: "task", providerId: "codex", nativeRef: "00000000-0000-4000-8000-000000000005", providerHome: "codex-alt", cwd: "/one", control: "observing" });
    const file = join(root, "kernel/sessions.json");
    const before = readFileSync(file, "utf8"), mtime = statSync(file).mtimeMs;
    await Bun.sleep(5);
    repo.bind({ taskId: "task", providerId: "codex", nativeRef: "00000000-0000-4000-8000-000000000005", providerHome: "codex-alt", cwd: "/one", control: "observing" });
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(statSync(file).mtimeMs).toBe(mtime);
    repo.bind({ taskId: "task", providerId: "codex", nativeRef: "00000000-0000-4000-8000-000000000005", providerHome: "codex-alt", cwd: "/two", control: "ownward" });
    expect(repo.getByTaskId("task")).toMatchObject({ cwd: "/two", control: "ownward", providerHome: join(process.env.HOME || (require("os") as typeof import("os")).homedir(), ".codex-alt") });
  });

  test("control lease is persisted by stable Session identity", () => {
    const root = fresh(), repo = new SessionRepository(root); repo.reserve({ taskId: "task", providerId: "claude", cwd: "/repo" });
    expect(repo.setControl("task", "observing").control).toBe("observing");
    expect(new SessionRepository(root).getByTaskId("task")?.control).toBe("observing");
  });

  test("first-run reservation persists provider options and grants atomically", () => {
    const root = fresh(), repo = new SessionRepository(root);
    repo.reserve({
      taskId: "first-run", providerId: "codex", cwd: "/repo", providerHome: "/tmp/codex-home",
      access: "full-access", extraDirs: ["/shared-b", "/shared-a", "/shared-b"], model: "gpt-5.2-codex", effort: "high",
    });
    expect(new SessionRepository(root).getByTaskId("first-run")).toMatchObject({
      providerHome: "/tmp/codex-home", access: "full-access", extraDirs: ["/shared-a", "/shared-b"],
      model: "gpt-5.2-codex", effort: "high",
    });
  });

  test("new Codex reservations persist the server default model",()=>{const root=fresh(),repo=new SessionRepository(root);expect(repo.reserve({taskId:"default-codex",providerId:"codex",cwd:"/repo"})).toMatchObject({model:"gpt-5.6-sol"});expect(new SessionRepository(root).getByTaskId("default-codex")).toMatchObject({model:"gpt-5.6-sol"});expect(repo.reserve({taskId:"explicit-codex",providerId:"codex",cwd:"/repo",model:"gpt-custom"})).toMatchObject({model:"gpt-custom"});expect(repo.reserve({taskId:"claude",providerId:"claude",cwd:"/repo"}).model).toBeUndefined();});

  test("first-run options reject malformed values without creating a session", () => {
    const root = fresh(), repo = new SessionRepository(root);
    expect(() => repo.reserve({ taskId: "bad-home", providerId: "claude", cwd: "/repo", providerHome: "/tmp/claude" })).toThrow(SessionRepositoryError);
    expect(() => repo.reserve({ taskId: "bad-dir", providerId: "codex", cwd: "/repo", extraDirs: ["relative"] })).toThrow(SessionRepositoryError);
    expect(() => repo.reserve({ taskId: "bad-model", providerId: "codex", cwd: "/repo", model: "\0" })).toThrow(SessionRepositoryError);
    expect(() => repo.reserve({ taskId: "bad-effort", providerId: "claude", cwd: "/repo", effort: " ".repeat(2) })).toThrow(SessionRepositoryError);
    expect(repo.list()).toEqual([]);
  });

  test("Kernel grants and native reset survive daemon restart", () => {
    const root = fresh(), repo = new SessionRepository(root); repo.bind({ taskId: "task", providerId: "claude", nativeRef: "native", cwd: "/repo" });
    repo.updateGrants("task", { access: "bypass", addDirectory: "/extra" }); repo.clearNativeRef("task");
    expect(new SessionRepository(root).getByTaskId("task")).toMatchObject({ access: "bypass", extraDirs: ["/extra"], nativeRef: null, previousRefs: ["native"], recoverable: false });
  });

  test("stale lock recovery requires age and a dead owner", () => {
    const now = 1_000_000;
    const old = { pid: 42, token: "owner", at: now - SESSION_LOCK_STALE_MS };
    expect(canRecoverSessionLock(old, now, () => false)).toBe(true);
    expect(canRecoverSessionLock(old, now, () => true)).toBe(false);
    expect(canRecoverSessionLock({ ...old, at: now - SESSION_LOCK_STALE_MS + 1 }, now, () => false)).toBe(false);
  });

  test("two stale-lock recoverers cannot both claim or delete a successor lock", () => {
    const root = fresh();
    const lock = join(root, ".sessions.write.lock");
    const firstRecovery = `${lock}.recovery.first`;
    const secondRecovery = `${lock}.recovery.second`;
    json(root, ".sessions.write.lock", { pid: 999999, token: "stale-owner", at: 1 });
    // A 的 rename 是唯一成功的 claim；B 即使此前也读过 stale token，已不能碰正式路径。
    expect(claimStaleSessionLock(lock, firstRecovery, "stale-owner")).toBe(true);
    expect(claimStaleSessionLock(lock, secondRecovery, "stale-owner")).toBe(false);
    // A acquire 前，普通写者可能抢到新正式锁；A 只能清自己的 recovery，不能删 successor。
    json(root, ".sessions.write.lock", { pid: process.pid, token: "successor", at: Date.now() });
    rmSync(firstRecovery);
    expect(JSON.parse(readFileSync(lock, "utf8")).token).toBe("successor");
    expect(existsSync(secondRecovery)).toBe(false);
  });

  test("failed bind leaves the previous repository intact for later reconcile", () => {
    const root = fresh();
    const repo = new SessionRepository(root);
    repo.bind({ taskId: "task", providerId: "claude", nativeRef: "cc", cwd: "/repo" });
    const before = readFileSync(join(root, "kernel/sessions.json"), "utf8");
    expect(() => repo.bind({ taskId: "task", providerId: "codex", nativeRef: "cdx", cwd: "/repo" })).toThrow(SessionRepositoryError);
    expect(readFileSync(join(root, "kernel/sessions.json"), "utf8")).toBe(before);
  });
});

describe("SessionRepository provider handoff",()=>{
  test("rolling back a second handoff restores the first handoff metadata byte-for-byte across restart",()=>{const root=fresh(),cwd=join(root,"repo"),repo=new SessionRepository(root);mkdirSync(cwd);const original=repo.reserve({taskId:"task",providerId:"claude",cwd});const first=repo.handoff({taskId:"task",expectedSessionId:original.id,providerId:"codex",reason:"first"}),before=structuredClone(first.current.handoff),ancestorBefore=structuredClone(first.previous.handoff);const second=repo.handoff({taskId:"task",expectedSessionId:first.current.id,providerId:"codebuddy",reason:"second"});repo.rollbackHandoff(second.current.id);const restarted=new SessionRepository(root);expect(restarted.getById(first.current.id)?.handoff).toEqual(before);expect(restarted.getById(first.previous.id)?.handoff).toEqual(ancestorBefore);expect(restarted.getByTaskId("task")?.id).toBe(first.current.id);});
  test("moves one task atomically, preserves the chain and can roll back a definite submit failure",()=>{const root=fresh(),cwd=join(root,"repo");mkdirSync(cwd);const repo=new SessionRepository(root),original=repo.reserve({taskId:"task",providerId:"claude",cwd,access:"workspace",extraDirs:[cwd]});const moved=repo.handoff({taskId:"task",expectedSessionId:original.id,providerId:"codex",model:"gpt-5.6-sol",reason:"quota"});expect(moved.previous).toMatchObject({providerId:"claude",taskIds:[],handoff:{successorId:moved.current.id,status:"superseded"}});expect(moved.current).toMatchObject({providerId:"codex",nativeRef:null,taskIds:["task"],cwd,access:"workspace",extraDirs:[cwd],handoff:{predecessorId:moved.previous.id,status:"active",reason:"quota"}});expect(new SessionRepository(root).getByTaskId("task")?.id).toBe(moved.current.id);expect(repo.rollbackHandoff(moved.current.id)).toMatchObject({providerId:"claude",taskIds:["task"]});expect(new SessionRepository(root).getById(moved.previous.id)?.handoff).toBeUndefined();expect(new SessionRepository(root).getById(moved.current.id)).toMatchObject({taskIds:[],handoff:{status:"failed"}});});
  test("same-provider handoff requires an option change and preserves immutable options plus lineage",()=>{const root=fresh(),cwd=join(root,"repo");mkdirSync(cwd);const repo=new SessionRepository(root);const original=repo.reserve({taskId:"task",providerId:"codex",cwd,providerHome:"/tmp/codex-alt",model:"gpt-5.6-sol",effort:"high"}),file=join(root,"kernel/sessions.json"),before=readFileSync(file,"utf8");expect(()=>repo.handoff({taskId:"task",expectedSessionId:original.id,providerId:"codex",model:"gpt-5.6-sol",effort:"high"})).toThrow("SESSION_HANDOFF_SAME_PROVIDER");expect(readFileSync(file,"utf8")).toBe(before);const moved=repo.handoff({taskId:"task",expectedSessionId:original.id,providerId:"codex",effort:"xhigh",reason:"deeper"});expect(moved.previous).toMatchObject({id:original.id,taskIds:[],model:"gpt-5.6-sol",effort:"high",handoff:{successorId:moved.current.id,status:"superseded"}});expect(moved.current).toMatchObject({providerId:"codex",providerHome:"/tmp/codex-alt",model:"gpt-5.6-sol",effort:"xhigh",taskIds:["task"],handoff:{predecessorId:original.id,status:"active",reason:"deeper"}});expect(new SessionRepository(root).getByTaskId("task")?.id).toBe(moved.current.id);});
  test("stale predecessor CAS rejects a second handoff without stealing task ownership",()=>{const root=fresh(),cwd=join(root,"repo"),repo=new SessionRepository(root);mkdirSync(cwd);const original=repo.reserve({taskId:"task",providerId:"claude",cwd}),first=repo.handoff({taskId:"task",expectedSessionId:original.id,providerId:"codex",reason:"first"}),before=readFileSync(join(root,"kernel/sessions.json"),"utf8");expect(()=>repo.handoff({taskId:"task",expectedSessionId:original.id,providerId:"codebuddy",reason:"stale"})).toThrow("SESSION_HANDOFF_STALE");expect(readFileSync(join(root,"kernel/sessions.json"),"utf8")).toBe(before);expect(new SessionRepository(root).getByTaskId("task")?.id).toBe(first.current.id);expect(new SessionRepository(root).getById(original.id)?.taskIds).toEqual([]);});
});

describe("SessionRepository fork", () => {
  const origin = (root: string) => { const cwd = join(root, "repo"), extra = join(root, "extra"); mkdirSync(cwd); mkdirSync(extra); const repo = new SessionRepository(root); repo.reserve({ taskId: "origin", providerId: "claude", cwd, access: "full-access", extraDirs: [extra], model: "opus", effort: "high" }); repo.bind({ taskId: "origin", providerId: "claude", nativeRef: "origin-ref", cwd }); return { repo, cwd, extra }; };
  test("分叉继承原会话全部配置，原会话记录一个字段都不改", () => {
    const root = fresh(), { repo, cwd, extra } = origin(root), before = repo.getById("origin");
    const forked = repo.fork({ taskId: "fork", originId: "origin" });
    expect(forked).toMatchObject({ id: "fork", providerId: "claude", nativeRef: null, cwd, control: "ownward", taskIds: ["fork"], access: "full-access", extraDirs: [extra], model: "opus", effort: "high", source: "native", recoverable: false });
    expect(forked.fork).toMatchObject({ originSessionId: "origin", originNativeRef: "origin-ref", pending: true });
    expect(new SessionRepository(root).getById("origin")).toEqual(before!);
    // 同一原会话可以分叉多次，各自独立；原会话照常可以继续绑定新 ref
    expect(repo.fork({ taskId: "fork-2", originId: "origin" }).fork?.originNativeRef).toBe("origin-ref");
    expect(() => repo.fork({ taskId: "fork", originId: "origin" })).toThrow("SESSION_FORK_TASK_EXISTS");
  });
  test("bind 新 ref 兑现分叉；绑回原会话的 ref 会被唯一性挡住", () => {
    const root = fresh(), { repo, cwd } = origin(root); repo.fork({ taskId: "fork", originId: "origin" });
    expect(() => repo.bind({ taskId: "fork", providerId: "claude", nativeRef: "origin-ref", cwd })).toThrow("SESSION_FORK_REF_COLLISION");
    expect(new SessionRepository(root).getById("origin")).toMatchObject({ taskIds: ["origin"], nativeRef: "origin-ref" });
    const bound = repo.bind({ taskId: "fork", providerId: "claude", nativeRef: "fork-ref", cwd });
    expect(bound).toMatchObject({ nativeRef: "fork-ref", fork: { pending: false, originNativeRef: "origin-ref" } });
    expect(new SessionRepository(root).getById("origin")?.nativeRef).toBe("origin-ref");
  });
  test("/new 清空后分叉作废，下一轮全新开局；没有原生会话的原会话不能分叉", () => {
    const root = fresh(), { repo, cwd } = origin(root); repo.fork({ taskId: "fork", originId: "origin" });
    expect(repo.clearNativeRef("fork").fork?.pending).toBe(false);
    repo.fork({ taskId: "fork-reset", originId: "origin" }); expect(repo.resetHistory("fork-reset", "cmd").fork?.pending).toBe(false);
    repo.reserve({ taskId: "fresh", providerId: "claude", cwd }); expect(() => repo.fork({ taskId: "x", originId: "fresh" })).toThrow("SESSION_FORK_NATIVE_REF_REQUIRED");
  });
  test("坏的 fork 字段整条拒绝", () => {
    const root = fresh(), { repo } = origin(root); repo.fork({ taskId: "fork", originId: "origin" });
    const file = join(root, "kernel", "sessions.json"), raw = JSON.parse(readFileSync(file, "utf8"));
    for (const bad of [{ originSessionId: "origin", originNativeRef: "origin-ref", at: "nope", pending: true }, { originSessionId: "origin", originNativeRef: "origin-ref", at: "2026-10-09T00:00:00.000Z", pending: true, extra: 1 }, { originSessionId: "fork", originNativeRef: "r", at: "2026-10-09T00:00:00.000Z", pending: false }]) {
      const copy = structuredClone(raw); copy.sessions.find((s: any) => s.id === "fork").fork = bad; writeFileSync(file, JSON.stringify(copy));
      expect(() => new SessionRepository(root).list()).toThrow();
    }
  });
});
