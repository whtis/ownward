import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { pathToFileURL } from "url";
import {
  AGY_APP_READONLY_REASON, agySessionPath, clearAgyListCache, findAgySessionFresh, inspectAgySessionFile,
  isAgyPresenceLocked, isAgySessionExternallyActive, isAgyTurnRunning, listAgySessions, parseAgyStableId, readAgyMessages, releaseIdleAgyPresence, scanAgyHead,
} from "./agy-sessions.ts";
import { wrapRoleContext } from "./role-context.ts";

const roots: string[] = [];
const fresh = () => { const d = mkdtempSync(join(tmpdir(), "ownward-agy-sess-")); roots.push(d); return d; };
afterEach(() => {
  clearAgyListCache();
  Bun.gc(true);
  for (const d of roots.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

function writeTranscript(root: string, id: string, lines: unknown[], ageMs = 180_000): string {
  const dir = join(root, "brain", id, ".system_generated", "logs");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "transcript.jsonl");
  writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  const t = new Date(Date.now() - ageMs);
  utimesSync(file, t, t);
  return file;
}

function seedSummaryDb(root: string, rows: Array<{
  id: string; title?: string; cwd?: string; status?: string; modified?: string; parent?: string; depth?: number;
}>, wal = false) {
  const db = new Database(join(root, "conversation_summaries.db"));
  try {
    if (wal) db.run("PRAGMA journal_mode=WAL");
    db.run(`CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT "",
      workspace_uris TEXT NOT NULL DEFAULT "[]",
      status TEXT NOT NULL DEFAULT "CASCADE_RUN_STATUS_IDLE",
      last_modified_time TEXT NOT NULL DEFAULT "",
      parent_conversation_id TEXT NOT NULL DEFAULT "",
      nesting_depth INTEGER NOT NULL DEFAULT 0
    )`);
    const stmt = db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)");
    try {
      for (const r of rows) {
        const uris = r.cwd ? JSON.stringify([pathToFileURL(r.cwd).href]) : "[]";
        stmt.run(r.id, r.title ?? "", uris, r.status ?? "CASCADE_RUN_STATUS_IDLE", r.modified ?? new Date(Date.now() - 180_000).toISOString(), r.parent ?? "", r.depth ?? 0);
      }
    } finally {
      stmt.finalize();
    }
  } finally {
    db.close();
  }
}

describe("agy-sessions 外部会话发现与增量读取", () => {
  test("scanAgyHead 剥离 <USER_REQUEST> 与角色记忆信封并跳过 SYSTEM_MESSAGE", () => {
    const wrapped = wrapRoleContext({ id: "owner-x", name: "Owner", projects: ["x"] }, "secret role") + "帮我看下这个报错";
    const head = [
      JSON.stringify({ type: "SYSTEM_MESSAGE", content: "system prompt" }),
      JSON.stringify({ type: "USER_INPUT", content: `<USER_REQUEST>\n${wrapped}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\ntime\n</ADDITIONAL_METADATA>` }),
    ].join("\n");
    expect(scanAgyHead(head).firstUser).toBe("帮我看下这个报错");
  });

  test("listAgySessions 解析 SQLite workspace URI、过滤子代理，并在无 DB 时降级读取 history.jsonl", () => {
    const root = fresh();
    const repo = join(root, "my repo");
    mkdirSync(repo, { recursive: true });
    writeTranscript(root, "conv-main", [
      { type: "USER_INPUT", created_at: "2026-11-27T08:00:00Z", content: "<USER_REQUEST>\n检查构建配置\n</USER_REQUEST>" },
      { type: "PLANNER_RESPONSE", created_at: "2026-11-27T08:00:05Z", content: "好的" },
    ]);
    writeTranscript(root, "conv-sub", [
      { type: "USER_INPUT", created_at: "2026-11-27T08:01:00Z", content: "<USER_REQUEST>\nsubagent task\n</USER_REQUEST>" },
    ]);
    seedSummaryDb(root, [
      { id: "conv-main", title: "DB 标题", cwd: repo, status: "CASCADE_RUN_STATUS_IDLE" },
      { id: "conv-sub", title: "Subagent", cwd: repo, parent: "conv-main", depth: 1 },
    ]);

    const items = listAgySessions(20, root);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: "agy",
      id: "agy:conv-main",
      conversationId: "conv-main",
      cwd: repo,
      project: "my repo",
      firstUser: "检查构建配置",
      active: false,
    });
    expect(findAgySessionFresh("agy:conv-sub", root)).toBeNull();

    // 无 SQLite DB 时回退到 history.jsonl 拿 workspace
    const noDbRoot = fresh();
    const repo2 = join(noDbRoot, "proj-fallback");
    mkdirSync(repo2, { recursive: true });
    writeTranscript(noDbRoot, "conv-hist", [
      { type: "USER_INPUT", created_at: "2026-11-27T08:02:00Z", content: "<USER_REQUEST>\n从 history 拿目录\n</USER_REQUEST>" },
    ]);
    writeFileSync(join(noDbRoot, "history.jsonl"), JSON.stringify({ conversationId: "conv-hist", workspace: repo2, display: "从 history 拿目录" }) + "\n");
    const fallbackItems = listAgySessions(10, noDbRoot);
    expect(fallbackItems).toHaveLength(1);
    expect(fallbackItems[0]).toMatchObject({ id: "agy:conv-hist", cwd: repo2, project: "proj-fallback" });
  });

  test("WAL 模式 conversation_summaries.db 在连接关闭清掉 -shm/-wal 后仍可只读解析 cwd 并过滤子代理", () => {
    const base = fresh();
    const root = join(base, "agy wal space");
    const repo = join(base, "my repo");
    mkdirSync(root, { recursive: true });
    mkdirSync(repo, { recursive: true });
    writeTranscript(root, "conv-wal-main", [
      { type: "USER_INPUT", created_at: "2026-11-28T08:00:00Z", content: "<USER_REQUEST>\n看下 agy 活跃会话\n</USER_REQUEST>" },
    ]);
    writeTranscript(root, "conv-wal-sub", [
      { type: "USER_INPUT", created_at: "2026-11-28T08:01:00Z", content: "<USER_REQUEST>\n内部子代理\n</USER_REQUEST>" },
    ]);
    seedSummaryDb(root, [
      { id: "conv-wal-main", title: "WAL 主会话", cwd: repo, status: "CASCADE_RUN_STATUS_IDLE" },
      { id: "conv-wal-sub", title: "WAL 子代理", cwd: repo, parent: "conv-wal-main", depth: 1 },
    ], true);

    const items = listAgySessions(20, root);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      id: "agy:conv-wal-main",
      cwd: repo,
      project: "my repo",
      active: false,
    });
    expect(findAgySessionFresh("agy:conv-wal-main", root)?.meta.cwd).toBe(repo);
    expect(findAgySessionFresh("agy:conv-wal-sub", root)).toBeNull();
  });

  test("presence flock 区分 RUNNING 与 IDLE：RUNNING 拒接管，IDLE 空闲终端允许自动结束并释锁接管", async () => {
    if (process.platform !== "darwin" && process.platform !== "linux") return;
    const root = fresh();
    const repo = join(root, "repo");
    mkdirSync(repo, { recursive: true });
    writeTranscript(root, "conv-lock", [
      { type: "USER_INPUT", created_at: "2026-11-27T08:10:00Z", content: "<USER_REQUEST>\n测试锁\n</USER_REQUEST>" },
    ], 1_000);
    seedSummaryDb(root, [{ id: "conv-lock", cwd: repo, status: "CASCADE_RUN_STATUS_RUNNING", modified: new Date().toISOString() }], true);
    const lockDir = join(root, "presence");
    mkdirSync(lockDir, { recursive: true });
    const lockFile = join(lockDir, "conv-lock.lock");
    writeFileSync(lockFile, "");

    // 无进程持锁 → 即使 summary 残留 RUNNING，lock=false 说明进程已退出，不算 active
    expect(isAgyPresenceLocked("conv-lock", root)).toBe(false);
    expect(isAgyTurnRunning("conv-lock", root)).toBe(false);
    expect(inspectAgySessionFile(agySessionPath("agy:conv-lock", root), "conv-lock", root).active).toBe(false);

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

      // 1) 持锁且 RUNNING → active=true，releaseIdleAgyPresence 拒绝强杀
      expect(isAgyPresenceLocked("conv-lock", root)).toBe(true);
      expect(isAgySessionExternallyActive("conv-lock", root)).toBe(true);
      expect(isAgyTurnRunning("conv-lock", root)).toBe(true);
      expect(findAgySessionFresh("agy:conv-lock", root)?.meta.active).toBe(true);
      await expect(releaseIdleAgyPresence("conv-lock", root, { isReleasableHolder: () => true })).rejects.toThrow(/正在其他终端运行/);

      // 2) 轮次结束变为 IDLE，终端仍开着持锁 → active=false（不再误报正在写入）
      const db = new Database(join(root, "conversation_summaries.db"));
      db.run("UPDATE conversation_summaries SET status = 'CASCADE_RUN_STATUS_IDLE' WHERE conversation_id = 'conv-lock'");
      db.close();
      expect(isAgyPresenceLocked("conv-lock", root)).toBe(true);
      expect(isAgyTurnRunning("conv-lock", root)).toBe(false);
      expect(findAgySessionFresh("agy:conv-lock", root)?.meta.active).toBe(false);

      // 非 agy CLI 持有者默认不误杀
      await expect(releaseIdleAgyPresence("conv-lock", root)).rejects.toMatchObject({ code: "SESSION_EXTERNAL_ACTIVE" });
      expect(isAgyPresenceLocked("conv-lock", root)).toBe(true);

      // 空闲 agy CLI 持有者 → 自动发信号退出并等待 OS 释锁
      const rel = await releaseIdleAgyPresence("conv-lock", root, { isReleasableHolder: (p) => p.pid === holder.pid });
      expect(rel.releasedPids).toEqual([holder.pid]);
      expect(isAgyPresenceLocked("conv-lock", root)).toBe(false);
    } finally {
      try { holder.kill(); } catch { /* already exited */ }
      await holder.exited;
    }
  });

  test("路径穿越与非法 ID 均被拒绝", () => {
    const root = fresh();
    for (const bad of ["agy:../etc/passwd", "agy:a/b", "agy:", "other:123", "agy:a..b", "agy:cli:conv-1", "agy:app:", "agy:app:../etc/passwd", "agy:app:a/b"]) {
      expect(parseAgyStableId(bad)).toBeNull();
      expect(findAgySessionFresh(bad, root)).toBeNull();
      expect(() => agySessionPath(bad, root)).toThrow();
    }
  });

  test("双根扫描覆盖 Antigravity App（只读标识、空 cwd、分根配额防挤占、过滤聚合 DB 中的 CLI 摘要与子代理）", () => {
    const base = fresh();
    const cliRoot = join(base, "antigravity-cli");
    const appRoot = join(base, "antigravity");
    const repo = join(base, "repo");
    mkdirSync(repo, { recursive: true });

    // CLI 写入 3 个比 App 更新的会话，用于验证 limit=2 时 CLI 不会把较旧的 App 会话挤出列表
    writeTranscript(cliRoot, "cli-1", [{ type: "USER_INPUT", content: "<USER_REQUEST>\nCLI 会话 1\n</USER_REQUEST>" }], 10_000);
    writeTranscript(cliRoot, "cli-2", [{ type: "USER_INPUT", content: "<USER_REQUEST>\nCLI 会话 2\n</USER_REQUEST>" }], 20_000);
    writeTranscript(cliRoot, "cli-3", [{ type: "USER_INPUT", content: "<USER_REQUEST>\nCLI 会话 3\n</USER_REQUEST>" }], 30_000);
    seedSummaryDb(cliRoot, [
      { id: "cli-1", cwd: repo, status: "CASCADE_RUN_STATUS_IDLE" },
      { id: "cli-2", cwd: repo, status: "CASCADE_RUN_STATUS_IDLE" },
      { id: "cli-3", cwd: repo, status: "CASCADE_RUN_STATUS_IDLE" },
    ]);

    // App 写入 1 个无 workspace 的顶层会话（带 transcript_full 回退）+ 1 个子代理；
    // 且 App 的 conversation_summaries.db 同时包含 CLI 的摘要行（复刻真实本机行为）
    const appMainFile = writeTranscript(appRoot, "app-main", [
      { step_index: 1, type: "USER_INPUT", created_at: "2026-12-20T08:00:00Z", content: "<USER_REQUEST>\n复刻坦克大战\n</USER_REQUEST>" },
      { step_index: 2, type: "PLANNER_RESPONSE", created_at: "2026-12-20T08:00:05Z", content: "截断片段", truncated_fields: ["content"] },
    ], 180_000);
    writeFileSync(
      join(appRoot, "brain", "app-main", ".system_generated", "logs", "transcript_full.jsonl"),
      JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", content: "来自 transcript_full 的完整回复正文" }) + "\n",
    );
    writeTranscript(appRoot, "app-sub", [
      { type: "USER_INPUT", created_at: "2026-12-20T08:01:00Z", content: "<USER_REQUEST>\n子代理工作\n</USER_REQUEST>" },
    ], 170_000);
    seedSummaryDb(appRoot, [
      { id: "cli-1", title: "CLI 1 in App DB", cwd: repo, status: "CASCADE_RUN_STATUS_IDLE" },
      { id: "app-main", title: "坦克大战重制", cwd: "", status: "CASCADE_RUN_STATUS_IDLE" },
      { id: "app-sub", title: "App 子代理", cwd: "", parent: "app-main", depth: 1 },
    ], true);

    const dualRoots: ReadonlyArray<readonly ["cli" | "app", string]> = [["cli", cliRoot], ["app", appRoot]];
    const items = listAgySessions(2, dualRoots);
    expect(items.map((x) => x.id)).toEqual(["agy:cli-1", "agy:cli-2", "agy:app:app-main"]);
    expect(items[0]).toMatchObject({ source: "cli", cwd: repo });
    expect(items[0]?.readOnly).toBeUndefined();
    expect(items[2]).toMatchObject({
      kind: "agy",
      id: "agy:app:app-main",
      conversationId: "app-main",
      source: "app",
      readOnly: true,
      readOnlyReason: AGY_APP_READONLY_REASON,
      cwd: "",
      project: "antigravity-app",
      firstUser: "复刻坦克大战",
      active: false,
    });

    // 精确解析与增量读取（含 transcript_full 回退）
    const found = findAgySessionFresh("agy:app:app-main", dualRoots);
    expect(found?.path).toBe(appMainFile);
    expect(found?.meta.source).toBe("app");
    expect(found?.meta.readOnly).toBe(true);
    expect(findAgySessionFresh("agy:app:app-sub", dualRoots)).toBeNull();
    // 单根 CLI 查不到 App ID，防串根
    expect(findAgySessionFresh("agy:app:app-main", cliRoot)).toBeNull();

    const read = readAgyMessages(agySessionPath("agy:app:app-main", dualRoots), 0);
    expect(read.messages).toEqual([
      { role: "user", text: "复刻坦克大战", ts: "2026-12-20T08:00:00Z" },
      { role: "assistant", text: "来自 transcript_full 的完整回复正文", ts: "2026-12-20T08:00:05Z" },
    ]);
  });

  test("readAgyMessages 按字节增量读、归一化工具调用并透出 GENERIC 错误", () => {
    const root = fresh();
    const file = writeTranscript(root, "conv-read", [
      { type: "USER_INPUT", created_at: "2026-11-27T08:00:00Z", content: "<USER_REQUEST>\n跑一下测试\n</USER_REQUEST>" },
      {
        type: "PLANNER_RESPONSE", created_at: "2026-11-27T08:00:01Z",
        content: "我来运行测试",
        tool_calls: [{ name: "run_command", args: { CommandLine: "\"bun test\"" } }],
      },
      { type: "GENERIC", created_at: "2026-11-27T08:00:02Z", content: "普通工具输出" },
      { type: "GENERIC", created_at: "2026-11-27T08:00:03Z", error: { message: "rate limit" } },
    ]);

    const first = readAgyMessages(file, 0);
    expect(first.truncated).toBe(false);
    expect(first.messages).toEqual([
      { role: "user", text: "跑一下测试", ts: "2026-11-27T08:00:00Z" },
      { role: "assistant", text: "我来运行测试", ts: "2026-11-27T08:00:01Z" },
      { role: "tool", name: "Bash", text: "bun test", ts: "2026-11-27T08:00:01Z" },
      { role: "system", name: "error", text: "⚠️ rate limit", ts: "2026-11-27T08:00:03Z" },
    ]);

    // 增量追加一条带 ask_question 的规划响应，验证旁观流同时带可读摘要与结构化 askUser
    appendFileSync(file, JSON.stringify({
      step_index: 5,
      type: "PLANNER_RESPONSE",
      created_at: "2026-11-27T08:00:10Z",
      content: "全部通过，确认下一步：",
      tool_calls: [{
        name: "ask_question",
        args: {
          questions: JSON.stringify([{
            question: "是否生成收割报告？",
            is_multi_select: true,
            options: ["(Recommended) 写入 vault", "同步发飞书"],
          }]),
        },
      }],
    }) + "\n");
    const second = readAgyMessages(file, first.offset);
    expect(second.messages).toEqual([
      { role: "assistant", text: "全部通过，确认下一步：", ts: "2026-11-27T08:00:10Z" },
      {
        role: "tool",
        name: "AskUserQuestion",
        text: "是否生成收割报告？（可多选）\n  - 写入 vault（推荐）\n  - 同步发飞书",
        askUser: {
          id: "agy-ask-5-0",
          questions: [{
            id: "q1",
            question: "是否生成收割报告？",
            multiSelect: true,
            options: [
              { label: "写入 vault", description: "", recommended: true },
              { label: "同步发飞书", description: "" },
            ],
          }],
        },
        ts: "2026-11-27T08:00:10Z",
      },
    ]);
    expect(second.offset).toBeGreaterThan(first.offset);
  });
});
