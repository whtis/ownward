import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { isAgyPresenceLocked } from "../../agy-sessions.ts";
import { AgyRunnerProvider } from "../../providers/agy/adapter.ts";
import { RunnerServer } from "../../runner/server.ts";
import { KernelSessionService, mergeExternalHistory } from "./service.ts";
import type { DevMsg } from "./types.ts";

const ORIGINAL_HOME = process.env.HOME;
const roots: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];
const fresh = (prefix: string) => { const d = (realpathSync.native ?? realpathSync)(mkdtempSync(join(tmpdir(), prefix))); roots.push(d); return d; };

afterEach(async () => {
  if (ORIGINAL_HOME === undefined) delete process.env.HOME;
  else process.env.HOME = ORIGINAL_HOME;
  for (const fn of cleanups.splice(0).reverse()) await fn();
  Bun.gc(true);
  for (const d of roots.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

async function until(pred: () => Promise<boolean> | boolean, timeout = 3_000): Promise<boolean> {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await pred()) return true;
    await Bun.sleep(20);
  }
  return false;
}

describe("mergeExternalHistory 纯函数增量扣重", () => {
  const msg = (role: "user" | "assistant", text: string, ts: string): DevMsg => ({ role, text, ts });

  test("只追加终端期间新增消息，同文连续追问按多重集合扣重且不重复", () => {
    const projected = [
      msg("user", "继续", "2026-11-27T08:00:00Z"),
      msg("assistant", "第一轮完成", "2026-11-27T08:00:05Z"),
    ];
    const native = [
      msg("user", "继续", "2026-11-27T08:00:00Z"),
      msg("assistant", "第一轮完成", "2026-11-27T08:00:05Z"),
      msg("user", "继续", "2026-11-27T08:05:00Z"),
      msg("assistant", "终端第二轮完成", "2026-11-27T08:05:05Z"),
    ];
    const merged = mergeExternalHistory(projected, [], native);
    expect(merged).toEqual([
      { role: "user", text: "继续", ts: "2026-11-27T08:05:00Z", name: "external-sync" },
      { role: "assistant", text: "终端第二轮完成", ts: "2026-11-27T08:05:05Z", name: "external-sync" },
    ]);
    // 再次同步无新消息时返回 null
    expect(mergeExternalHistory([...projected, ...merged!], merged!, native)).toBeNull();
  });
});

describe("agy 会话释放 → 终端续聊 → 重新接管全链路", () => {
  test("释放停进程、外部持锁拒接管、释锁接管同步终端新对话且零重复、再续聊走新进程 session/resume", async () => {
    const dataRoot = fresh("ownward-agy-ctl-data-");
    const fakeHome = fresh("ownward-agy-ctl-home-");
    const repo = join(dataRoot, "repo");
    mkdirSync(repo, { recursive: true });
    process.env.HOME = fakeHome;

    const nativeId = "native-agy-roundtrip";
    const fakeAgyCmd = [process.execPath, join(import.meta.dir, "../../providers/agy/testing/fake-agy.ts")];
    const provider = new AgyRunnerProvider(fakeAgyCmd, {
      ...process.env,
      HOME: fakeHome,
      NODE_ENV: "test",
      OWNWARD_AGY_FAKE: "1",
      FAKE_AGY_SESSION_ID: nativeId,
    }, { dataRoot });
    const server = new RunnerServer(dataRoot, (id) => {
      if (id !== "agy") throw new Error(`unexpected provider ${id}`);
      return provider;
    });
    server.start();
    cleanups.push(async () => { await provider.close(); server.stop(); });

    const service = new KernelSessionService(dataRoot, { roots: [repo] });
    await service.create({ taskId: "task-agy", providerId: "agy", cwd: repo }, { roots: [repo], access: "workspace" });

    // 1) Ownward 跑第 1 轮
    await service.send("task-agy", { text: "第一轮在 Ownward" });
    expect(await until(async () => {
      const st = await service.state("task-agy");
      return st.turn === "idle" && st.messages.some((m) => m.role === "assistant" && m.text.includes("reply:第一轮在 Ownward"));
    })).toBe(true);

    const state1 = await service.state("task-agy");
    expect(state1.resume?.cmd).toContain("agy --conversation");
    expect(state1.resume?.cmd).toContain(nativeId);
    const pid1 = /pid:(\d+)/.exec(state1.messages.find((m) => m.role === "assistant")!.text)?.[1];
    expect(pid1).toBeTruthy();

    // 2) 释放输入权 → 立刻停掉常驻 agy acp 进程
    const released = await service.acquireControl("task-agy", "observing");
    expect(released).toMatchObject({ control: "observing", released: true, deferred: false });
    await expect(service.send("task-agy", { text: "未持有输入权不能发" })).rejects.toMatchObject({ code: "SESSION_CONTROL_REQUIRED" });

    // 3) 模拟外部终端 agy 写入新对话并持有 presence 锁
    const logDir = join(fakeHome, ".gemini", "antigravity-cli", "brain", nativeId, ".system_generated", "logs");
    const lockDir = join(fakeHome, ".gemini", "antigravity-cli", "presence");
    mkdirSync(logDir, { recursive: true });
    mkdirSync(lockDir, { recursive: true });
    const transcriptFile = join(logDir, "transcript.jsonl");
    const lockFile = join(lockDir, `${nativeId}.lock`);
    writeFileSync(lockFile, "");

    const t1User = state1.messages.find((m) => m.role === "user")!.ts!;
    const t1Asst = state1.messages.find((m) => m.role === "assistant")!;
    const t1EndMs = Math.max(Date.parse(t1User) || 0, Date.parse(t1Asst.ts || "") || 0);
    const t2User = new Date(t1EndMs + 10).toISOString();
    const t2Asst = new Date(t1EndMs + 20).toISOString();
    writeFileSync(transcriptFile, [
      JSON.stringify({ type: "USER_INPUT", created_at: t1User, content: "<USER_REQUEST>\n第一轮在 Ownward\n</USER_REQUEST>" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", created_at: t1Asst.ts, content: t1Asst.text }),
      JSON.stringify({ type: "USER_INPUT", created_at: t2User, content: "<USER_REQUEST>\n第二轮在终端\n</USER_REQUEST>" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", created_at: t2Asst, content: "终端里的回复内容" }),
    ].join("\n") + "\n");
    await Bun.sleep(30);

    if (process.platform === "darwin" || process.platform === "linux") {
      const summaryDbPath = join(fakeHome, ".gemini", "antigravity-cli", "conversation_summaries.db");
      const sdb = new Database(summaryDbPath);
      sdb.run("PRAGMA journal_mode=WAL");
      sdb.run(`CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT "",
        workspace_uris TEXT NOT NULL DEFAULT "[]",
        status TEXT NOT NULL DEFAULT "CASCADE_RUN_STATUS_RUNNING",
        last_modified_time TEXT NOT NULL DEFAULT "",
        parent_conversation_id TEXT NOT NULL DEFAULT "",
        nesting_depth INTEGER NOT NULL DEFAULT 0
      )`);
      sdb.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, '', 0)")
        .run(nativeId, "Roundtrip", JSON.stringify([`file://${repo}`]), "CASCADE_RUN_STATUS_RUNNING", new Date().toISOString());
      sdb.close();

      const holderScript = `
        import { dlopen, FFIType } from "bun:ffi";
        import { openSync } from "fs";
        process.on("SIGTERM", () => process.exit(0));
        const lib = dlopen(process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6", {
          flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
        });
        const fd = openSync(${JSON.stringify(lockFile)}, "r+");
        if (lib.symbols.flock(fd, 2 | 4) !== 0) process.exit(2);
        console.log("LOCKED");
        setInterval(() => {}, 60_000); // Keep the lock holder alive until SIGTERM, including on Bun 1.5+.
      `;
      const holder = Bun.spawn([process.execPath, "--eval", holderScript], { stdout: "pipe", stderr: "pipe" });
      try {
        const chunk = await holder.stdout.getReader().read();
        expect(new TextDecoder().decode(chunk.value)).toContain("LOCKED");
        // 3a) 终端正在跑轮次（RUNNING）时拒绝接管且不杀进程
        const cliService = new KernelSessionService(dataRoot, {
          roots: [repo],
          agyLockRelease: { isReleasableHolder: (p) => p.pid === holder.pid },
        });
        await expect(cliService.acquireControl("task-agy", "ownward")).rejects.toMatchObject({ code: "SESSION_EXTERNAL_ACTIVE" });
        expect(isAgyPresenceLocked(nativeId)).toBe(true);

        // 3b) 终端轮次结束（IDLE）但窗口仍未关：非 CLI 持有者拒杀，CLI 持有者自动结束释锁并完成接管
        const sdb2 = new Database(summaryDbPath);
        sdb2.run("UPDATE conversation_summaries SET status = 'CASCADE_RUN_STATUS_IDLE'");
        sdb2.close();
        await expect(service.acquireControl("task-agy", "ownward")).rejects.toMatchObject({ code: "SESSION_EXTERNAL_ACTIVE" });
        expect(isAgyPresenceLocked(nativeId)).toBe(true);

        const takenFromIdle = await cliService.acquireControl("task-agy", "ownward");
        expect(takenFromIdle.control).toBe("ownward");
        expect(isAgyPresenceLocked(nativeId)).toBe(false);
      } finally {
        try { holder.kill(); } catch { /* already exited */ }
        await holder.exited;
      }
    }

    // 4) 接管输入幂等，并验证已自动增量同步终端期间的新对话（无重复）
    const taken = await service.acquireControl("task-agy", "ownward");
    expect(taken.control).toBe("ownward");
    const state2 = await service.state("task-agy");
    const users2 = state2.messages.filter((m) => m.role === "user").map((m) => m.text);
    const assts2 = state2.messages.filter((m) => m.role === "assistant").map((m) => m.text);
    expect(users2).toEqual(["第一轮在 Ownward", "第二轮在终端"]);
    expect(assts2).toHaveLength(2);
    expect(assts2[1]).toBe("终端里的回复内容");

    // 5) 回到 Ownward 发第 3 轮 → 必须启动新 agy acp 进程并走 session/resume
    await service.send("task-agy", { text: "第三轮回到 Ownward" });
    expect(await until(async () => {
      const st = await service.state("task-agy");
      return st.turn === "idle" && st.messages.some((m) => m.role === "assistant" && m.text.includes("reply:第三轮回到 Ownward"));
    })).toBe(true);
    const state3 = await service.state("task-agy");
    const reply3 = state3.messages.find((m) => m.role === "assistant" && m.text.includes("reply:第三轮回到 Ownward"))!.text;
    const pid2 = /pid:(\d+)/.exec(reply3)?.[1];
    expect(pid2).toBeTruthy();
    expect(pid2).not.toBe(pid1);
    expect(reply3).toContain("resumed:true");

    // 6) 再次释放 → 终端加第 4 轮 → refreshHistory 同步不产生重复
    await service.acquireControl("task-agy", "observing");
    appendFileSync(transcriptFile, [
      JSON.stringify({ type: "USER_INPUT", created_at: new Date(Date.now() + 4_000).toISOString(), content: "<USER_REQUEST>\n第三轮回到 Ownward\n</USER_REQUEST>" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", created_at: new Date(Date.now() + 5_000).toISOString(), content: reply3 }),
      JSON.stringify({ type: "USER_INPUT", created_at: new Date(Date.now() + 6_000).toISOString(), content: "<USER_REQUEST>\n第四轮又去终端\n</USER_REQUEST>" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", created_at: new Date(Date.now() + 7_000).toISOString(), content: "第四轮回复" }),
    ].join("\n") + "\n");
    const refreshed = await service.refreshHistory("task-agy");
    expect(refreshed.messages.filter((m) => m.role === "user").map((m) => m.text)).toEqual([
      "第一轮在 Ownward",
      "第二轮在终端",
      "第三轮回到 Ownward",
      "第四轮又去终端",
    ]);
  });

  test("adoptSessionCandidate 支持外部 agy 会话建卡为 agy-bg 并保持幂等", async () => {
    const root = fresh("ownward-adopt-agy-");
    const repo = join(root, "repo"), checkout = join(root, "linked"), cwd = join(checkout, "subdir");
    const git = (...args: string[]) => expect(Bun.spawnSync(["git", ...args]).exitCode).toBe(0);
    git("init", "-q", repo);
    git("-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgSign=false", "commit", "-q", "--allow-empty", "-m", "fixture");
    git("-C", repo, "worktree", "add", "-q", "--detach", checkout, "HEAD");
    mkdirSync(cwd);
    const q = (v: unknown) => JSON.stringify(v);
    const script = [
      `const {adoptSessionCandidate}=await import(${q(join(process.cwd(), "src/dev-routes.ts"))});`,
      `const {loadTasks}=await import(${q(join(process.cwd(), "src/dispatch.ts"))});`,
      `const {SessionRepository}=await import(${q(join(process.cwd(), "src/sessions/repository.ts"))});`,
      `const {useVaultForTest,createRole}=await import(${q(join(process.cwd(), "src/roles.ts"))});`,
      `useVaultForTest(${q(join(root,"vault"))},[""]);`,
      `const role=createRole({id:"owner-test",type:"project",name:"test Owner",primaryProject:"repo",projects:["repo"],dirs:[${q(repo)}],scope:""});if(!role.ok)throw new Error(role.msg);`,
      `const base={provider:"agy",nativeId:"conv-agy-adopt-1",cwd:${q(cwd)},project:"repo"};`,
      `const [first,concurrent]=await Promise.all([adoptSessionCandidate({...base,title:"接管外部 agy"}),adoptSessionCandidate({...base,title:"并发接管"})]);`,
      `const second=await adoptSessionCandidate({...base,title:"重复接管 agy"});`,
      `const sess=new SessionRepository(${q(root)}).getByTaskId(first.id);`,
      `console.log(JSON.stringify({first,second,concurrent,ids:loadTasks().map(t=>t.id),sess}));`,
    ].join("");
    const proc = Bun.spawn([process.execPath, "--eval", script], {
      cwd: process.cwd(),
      env: { ...process.env, OWNWARD_DATA_ROOT: root },
      stdout: "pipe", stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect(code, err).toBe(0);
    const r = JSON.parse(out.trim().split("\n").at(-1)!);
    expect(r.first.mode).toBe("agy-bg");
    expect(r.first.kind).toBe("adopted");
    expect(r.first.roleId).toBe("owner-test");
    expect(r.second.id).toBe(r.first.id);
    expect(r.concurrent.id).toBe(r.first.id);
    expect(r.ids).toEqual([r.first.id]);
    expect(r.sess).toMatchObject({ providerId: "agy", nativeRef: "conv-agy-adopt-1", control: "ownward" });
  });
});
