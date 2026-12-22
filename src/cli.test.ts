import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  clipSingleLine,
  extractAssistantOutcome,
  formatDurationCompact,
  formatHelp,
  formatRunnerProviders,
  formatShiftSchedule,
  parseCliArgs,
  resolveDaemonBaseUrl,
  summarizeTaskMessages,
  wantsHelp,
} from "./cli-helpers.ts";

const REPO_ROOT = join(import.meta.dir, "..");
const CLI_ENTRY = join(REPO_ROOT, "src", "cli.ts");
const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

async function runCli(
  args: string[],
  opts: {
    dataRoot: string;
    configRoot: string;
    pluginsRoot?: string;
    url?: string;
    cwd?: string;
    stdin?: string;
  },
) {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (k.startsWith("OWNWARD_")) continue;
    env[k] = v;
  }
  env.OWNWARD_DATA_ROOT = opts.dataRoot;
  env.OWNWARD_CONFIG_ROOT = opts.configRoot;
  env.OWNWARD_PLUGINS_ROOT = opts.pluginsRoot ?? join(opts.dataRoot, "plugins");
  if (opts.url) env.OWNWARD_URL = opts.url;

  const proc = Bun.spawn([process.execPath, CLI_ENTRY, ...args], {
    cwd: opts.cwd ?? REPO_ROOT,
    env,
    stdin: opts.stdin !== undefined ? new TextEncoder().encode(opts.stdin) : undefined,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

afterEach(() => {
  while (tmpDirs.length) {
    const dir = tmpDirs.pop()!;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("cli-helpers 纯函数", () => {
  test("parseCliArgs 支持布尔开关、键值对、=写法、短别名与 -- 分隔", () => {
    const parsed = parseCliArgs(
      ["--bg", "-e", "agy", "--model=opus", "proj", "--", "--not-a-flag"],
      {
        boolFlags: ["--bg"],
        valueFlags: ["--engine", "--model"],
        aliases: { "-e": "--engine" },
      },
    );
    expect(parsed.flags.has("--bg")).toBe(true);
    expect(parsed.values.get("--engine")).toBe("agy");
    expect(parsed.values.get("--model")).toBe("opus");
    expect(parsed.positionals).toEqual(["proj", "--not-a-flag"]);
    expect(parsed.unknownFlags).toEqual([]);
  });

  test("parseCliArgs 缺值参数抛出中文错误", () => {
    expect(() => parseCliArgs(["--engine"], { valueFlags: ["--engine"] })).toThrow("缺少取值");
  });

  test("wantsHelp 与 formatHelp 覆盖全局与别名子命令", () => {
    expect(wantsHelp(["list", "--help"])).toBe(true);
    expect(wantsHelp(["-h"])).toBe(true);
    expect(wantsHelp(["list"])).toBe(false);
    expect(formatHelp()).toContain("doctor");
    expect(formatHelp()).toContain("shift");
    expect(formatHelp()).toContain("engine");
    expect(formatHelp("share")).toContain("publish");
    expect(formatHelp("shifts")).toContain("history");
    expect(formatHelp("role")).toContain("roles");
  });

  test("resolveDaemonBaseUrl 优先 OWNWARD_URL 并裁剪尾斜杠", () => {
    expect(resolveDaemonBaseUrl(4517, { OWNWARD_URL: "http://127.0.0.1:4599/" })).toBe("http://127.0.0.1:4599");
    expect(resolveDaemonBaseUrl(4519, {})).toBe("http://127.0.0.1:4519");
  });

  test("formatShiftSchedule 格式化四种调度原语", () => {
    expect(formatShiftSchedule({ kind: "cron", expr: "45 8 * * *", tz: "Asia/Shanghai" })).toBe('cron "45 8 * * *" (Asia/Shanghai)');
    expect(formatShiftSchedule({ kind: "every", everyMs: 1_800_000 })).toBe("every 30m");
    expect(formatShiftSchedule({ kind: "every", everyMs: 7_200_000 })).toBe("every 2h");
    expect(formatShiftSchedule({ kind: "at", at: "2026-12-20T09:00:00Z" })).toBe("at 2026-12-20T09:00:00Z");
    expect(formatShiftSchedule({ kind: "dates", dates: ["2026-12-10", "2026-12-11", "2026-12-12", "2026-12-13"] })).toBe("dates 2026-12-10,2026-12-11,2026-12-12 (+1)");
  });

  test("extractAssistantOutcome 正确区分进行中、成功回复、派发与 orphan", () => {
    const busy = extractAssistantOutcome({ busy: ["u1"], messages: [] }, "u1");
    expect(busy.settled).toBe(false);

    const done = extractAssistantOutcome({
      busy: [],
      messages: [
        { id: "u1", role: "user", text: "hi", ts: "2026-12-10T00:00:00Z" },
        { id: "a1", role: "assistant", replyTo: "u1", text: "你好", ts: "2026-12-10T00:00:02Z" },
      ],
    }, "u1");
    expect(done.settled).toBe(true);
    expect(done.hasError).toBe(false);
    expect(done.replies).toHaveLength(1);

    const orphan = extractAssistantOutcome({ busy: [], orphans: ["u2"], messages: [] }, "u2");
    expect(orphan.settled).toBe(true);
    expect(orphan.orphan).toBe(true);
    expect(orphan.hasError).toBe(true);
  });

  test("summarizeTaskMessages 默认过滤工具流仅留用户/助手消息并支持截断", () => {
    const digest = summarizeTaskMessages([
      { role: "user", text: "请检查状态", ts: "t1" },
      { role: "tool", name: "Bash", text: "ls -la", ts: "t2" },
      { role: "assistant", text: "a".repeat(120), ts: "t3" },
    ], { maxChars: 60 });
    expect(digest).toHaveLength(2);
    expect(digest[0]!.role).toBe("user");
    expect(digest[1]!.text.length).toBe(60);
    expect(digest[1]!.text.endsWith("…")).toBe(true);
  });

  test("clipSingleLine、formatDurationCompact 与 formatRunnerProviders", () => {
    expect(clipSingleLine("第一行\n  第二行", 20)).toBe("第一行 第二行");
    expect(formatDurationCompact("2026-12-10T00:00:00Z", "2026-12-10T00:15:00Z")).toBe("15m");
    expect(formatRunnerProviders([
      { id: "claude", state: "ready" },
      { id: "codex", state: "degraded" },
      "agy",
    ])).toEqual(["claude", "codex:degraded", "agy"]);
  });
});

describe("own CLI 隔离端到端测试（P0 + P1）", () => {
  test("--help / help <subcmd> 返回 0，未知命令返回 1", async () => {
    const root = makeTempDir("own-cli-help-");
    const env = { dataRoot: join(root, "data"), configRoot: join(root, "cfg") };
    mkdirSync(env.dataRoot, { recursive: true });
    mkdirSync(env.configRoot, { recursive: true });

    const r1 = await runCli(["--help"], env);
    expect(r1.code).toBe(0);
    expect(r1.stdout).toContain("Ownward V4 CLI");
    expect(r1.stdout).toContain("doctor");
    expect(r1.stdout).toContain("shift");

    const r2 = await runCli(["share", "--help"], env);
    expect(r2.code).toBe(0);
    expect(r2.stdout).toContain("own shares publish");

    const r3 = await runCli(["not-a-real-cmd"], env);
    expect(r3.code).toBe(1);
    expect(r3.stderr).toContain("未知命令");
  });

  test("share publish / list / update / rollback / visibility / reset-code / delete 全生命周期", async () => {
    const root = makeTempDir("own-cli-share-");
    const dataRoot = join(root, "data");
    const configRoot = join(root, "cfg");
    const shareDir = join(root, "shares");
    const workDir = join(root, "work");
    mkdirSync(dataRoot, { recursive: true });
    mkdirSync(configRoot, { recursive: true });
    mkdirSync(workDir, { recursive: true });
    writeFileSync(join(configRoot, "config.json"), JSON.stringify({
      vault: { root: join(root, "vault") },
      share: { dir: shareDir, publicBaseUrl: "https://example.test", defaultExpireDays: 7 },
    }));

    const v1File = join(workDir, "report.html");
    const v2File = join(workDir, "report-v2.html");
    writeFileSync(v1File, "<!doctype html><html><head><title>R1</title></head><body><h1>V1</h1></body></html>");
    writeFileSync(v2File, "<!doctype html><html><head><title>R2</title></head><body><h1>V2</h1></body></html>");

    const env = { dataRoot, configRoot, cwd: workDir };
    const pub = await runCli(["share", "publish", "report.html", "--title", "测试报告", "--visibility", "passcode", "--expire", "14", "--json"], env);
    expect(pub.code, pub.stderr).toBe(0);
    const pubJson = JSON.parse(pub.stdout);
    const token = pubJson.entry.token as string;
    expect(pubJson.action).toBe("created");
    expect(pubJson.url).toContain(`/share/code/${token}#code=${pubJson.passcode}`);
    expect(pubJson.plainUrl).toContain(`/share/code/${token}`);
    expect(pubJson.passcode).toBeTruthy();

    const listed = await runCli(["shares", "list", "--json"], env);
    expect(listed.code, listed.stderr).toBe(0);
    expect(JSON.parse(listed.stdout).some((s: any) => s.token === token)).toBe(true);

    const upd = await runCli(["shares", "update", token, "report-v2.html", "--note", "第二版", "--json"], env);
    expect(upd.code, upd.stderr).toBe(0);
    expect(JSON.parse(upd.stdout).revision).toBe(2);

    const expDays = await runCli(["shares", "expire", token, "3"], env);
    expect(expDays.code, expDays.stderr).toBe(0);
    expect(expDays.stdout).toContain("有效期已修改");

    const expDate = await runCli(["shares", "expire", token, "2027-02-20"], env);
    expect(expDate.code, expDate.stderr).toBe(0);
    expect(expDate.stdout).toContain("2027-02-20");

    const expPerm = await runCli(["shares", "expire", token, "permanent"], env);
    expect(expPerm.code, expPerm.stderr).toBe(0);
    expect(expPerm.stdout).toContain("永久有效");

    const expPast = await runCli(["shares", "expire", token, "2020-01-01"], env);
    expect(expPast.code).toBe(1);
    expect(expPast.stderr).toContain("不能早于当前时间");

    const rb = await runCli(["shares", "rollback", token, "1"], env);
    expect(rb.code, rb.stderr).toBe(0);
    expect(rb.stdout).toContain("已回滚至 v1");

    const vis = await runCli(["shares", "visibility", token, "link"], env);
    expect(vis.code, vis.stderr).toBe(0);
    expect(vis.stdout).toContain(`/share/link/${token}`);

    const del = await runCli(["shares", "delete", token], env);
    expect(del.code, del.stderr).toBe(0);
    expect(del.stdout).toContain("已删除分享");
  });

  test("shift list / enable / disable / history 管理本地 shifts.json", async () => {
    const root = makeTempDir("own-cli-shift-");
    const dataRoot = join(root, "data");
    const configRoot = join(root, "cfg");
    mkdirSync(dataRoot, { recursive: true });
    mkdirSync(configRoot, { recursive: true });
    writeFileSync(join(configRoot, "config.json"), JSON.stringify({ vault: { root: join(root, "vault") } }));
    writeFileSync(join(dataRoot, "shifts.json"), JSON.stringify({
      version: 1,
      jobs: [{
        id: "morning-brief",
        name: "晨间简报",
        enabled: true,
        schedule: { kind: "cron", expr: "30 8 * * *", tz: "Asia/Shanghai" },
        prompt: "汇总今日待办",
        roleId: "owner-internal",
        sessionTarget: "isolated",
        delivery: "announce",
        state: { nextRunAtMs: Date.now() + 3_600_000, consecutiveErrors: 0, lastStatus: "ok" },
        recentRuns: [{
          runAt: "2026-12-10T00:30:00.000Z",
          scheduledFor: "2026-12-10T00:30:00.000Z",
          endedAt: "2026-12-10T00:31:00.000Z",
          taskId: "20261210-abcd",
          status: "ok",
          summary: "一切正常",
        }],
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-10T00:31:00.000Z",
      }],
    }));

    const env = { dataRoot, configRoot };
    const listRes = await runCli(["shift", "list"], env);
    expect(listRes.code, listRes.stderr).toBe(0);
    expect(listRes.stdout).toContain("morning-brief");
    expect(listRes.stdout).toContain("晨间简报");

    const disRes = await runCli(["shift", "disable", "morning-brief", "--json"], env);
    expect(disRes.code, disRes.stderr).toBe(0);
    expect(JSON.parse(disRes.stdout).enabled).toBe(false);

    const enRes = await runCli(["shift", "enable", "morning-brief", "--json"], env);
    expect(enRes.code, enRes.stderr).toBe(0);
    expect(JSON.parse(enRes.stdout).enabled).toBe(true);
    expect(JSON.parse(enRes.stdout).state.nextRunAtMs).toBeGreaterThan(0);

    const histRes = await runCli(["shift", "history", "morning-brief"], env);
    expect(histRes.code, histRes.stderr).toBe(0);
    expect(histRes.stdout).toContain("一切正常");
    expect(histRes.stdout).toContain("20261210-abcd");
  });

  test("engine show / set / reset 原子更新本机 config.json", async () => {
    const root = makeTempDir("own-cli-engine-");
    const dataRoot = join(root, "data");
    const configRoot = join(root, "cfg");
    mkdirSync(dataRoot, { recursive: true });
    mkdirSync(configRoot, { recursive: true });
    writeFileSync(join(configRoot, "config.json"), JSON.stringify({ vault: { root: join(root, "vault") } }));

    const env = { dataRoot, configRoot };
    const setRes = await runCli(["engine", "set", "claude", "--model", "opus", "--effort", "high", "--json"], env);
    expect(setRes.code, setRes.stderr).toBe(0);
    const setJson = JSON.parse(setRes.stdout);
    expect(setJson.activeEngine).toEqual({ provider: "claude", model: "opus", effort: "high" });
    const persisted = JSON.parse(readFileSync(join(configRoot, "config.json"), "utf8"));
    expect(persisted.activeEngine).toEqual({ provider: "claude", model: "opus", effort: "high" });

    const resetRes = await runCli(["engine", "reset", "--json"], env);
    expect(resetRes.code, resetRes.stderr).toBe(0);
    expect(JSON.parse(resetRes.stdout).activeEngine).toEqual({ provider: "", model: "", effort: "" });

    const badRes = await runCli(["engine", "set", "invalid-engine"], env);
    expect(badRes.code).toBe(1);
    expect(badRes.stderr).toContain("不支持的引擎");
  });

  test("roles / tasks / logs 支持过滤、--runner 切换与 --json 纯净 stdout", async () => {
    const root = makeTempDir("own-cli-roles-");
    const dataRoot = join(root, "data");
    const configRoot = join(root, "cfg");
    const vaultRoot = join(root, "vault");
    mkdirSync(join(dataRoot, "logs"), { recursive: true });
    mkdirSync(configRoot, { recursive: true });
    mkdirSync(join(vaultRoot, "roles", "owner-demo"), { recursive: true });
    mkdirSync(join(vaultRoot, "roles", "old-lead"), { recursive: true });
    mkdirSync(join(vaultRoot, "roles", "broken-role"), { recursive: true });

    writeFileSync(join(configRoot, "config.json"), JSON.stringify({ vault: { root: vaultRoot } }));
    writeFileSync(join(vaultRoot, "roles", "owner-demo", "role.json"), JSON.stringify({
      id: "owner-demo",
      name: "Demo Owner",
      description: "负责 Demo 项目",
      icon: "star",
      color: "#5b8def",
      type: "project",
      parentRoleId: "",
      primaryProject: "demo",
      projects: ["demo"],
      dirs: ["/tmp/demo"],
      origin: "auto",
      history: [],
      instructions: "",
      status: "active",
      createdAt: "2026-12-01T00:00:00Z",
      updatedAt: "2026-12-01T00:00:00Z",
    }));
    writeFileSync(join(vaultRoot, "roles", "old-lead", "role.json"), JSON.stringify({
      id: "old-lead",
      name: "归档负责人",
      description: "历史角色",
      icon: "star",
      color: "#888888",
      type: "lead",
      parentRoleId: "",
      primaryProject: "",
      projects: [],
      dirs: [],
      origin: "",
      history: [],
      instructions: "",
      status: "archived",
      createdAt: "2026-11-01T00:00:00Z",
      updatedAt: "2026-11-01T00:00:00Z",
    }));
    // 故意放入一份坏 role.json，验证内部 log() 不会污染 --json stdout
    writeFileSync(join(vaultRoot, "roles", "broken-role", "role.json"), "{bad json");

    writeFileSync(join(dataRoot, "tasks.json"), JSON.stringify([
      {
        id: "20261210-r1",
        project: "demo",
        cwd: "/tmp/demo",
        task: "正在运行的任务",
        mode: "agy-bg",
        roleId: "owner-demo",
        roleName: "Demo Owner",
        startedAt: "2026-12-10T01:00:00Z",
        status: "running",
      },
      {
        id: "20261210-d1",
        project: "other",
        cwd: "/tmp/other",
        task: "已完成任务",
        mode: "claude-bg",
        roleId: "other-role",
        startedAt: "2026-12-10T00:00:00Z",
        endedAt: "2026-12-10T00:05:00Z",
        status: "done",
      },
    ]));
    writeFileSync(join(dataRoot, "logs", "daemon-v4.log"), "d1\nd2\nd3\n");
    writeFileSync(join(dataRoot, "logs", "runner-v4.log"), "r1\nr2\nr3\n");

    const env = { dataRoot, configRoot };
    const rolesActive = await runCli(["roles", "--json"], env);
    expect(rolesActive.code, rolesActive.stderr).toBe(0);
    expect(JSON.parse(rolesActive.stdout).map((r: any) => r.id)).toEqual(["owner-demo"]);

    const rolesAll = await runCli(["roles", "--all", "--json"], env);
    expect(rolesAll.code, rolesAll.stderr).toBe(0);
    expect(JSON.parse(rolesAll.stdout).map((r: any) => r.id).sort()).toEqual(["old-lead", "owner-demo"]);

    const tasksRunning = await runCli(["tasks", "--running", "--role", "owner-demo", "--json"], env);
    expect(tasksRunning.code, tasksRunning.stderr).toBe(0);
    expect(JSON.parse(tasksRunning.stdout).map((t: any) => t.id)).toEqual(["20261210-r1"]);

    const dLog = await runCli(["logs", "-n", "2"], env);
    expect(dLog.code).toBe(0);
    expect(dLog.stdout).toContain("d3");

    const rLog = await runCli(["logs", "--runner", "-n", "2"], env);
    expect(rLog.code).toBe(0);
    expect(rLog.stdout).toContain("r3");
  });

  test("ask / task show|send|stop / doctor 对接本地 daemon HTTP 接口", async () => {
    const root = makeTempDir("own-cli-http-");
    const dataRoot = join(root, "data");
    const configRoot = join(root, "cfg");
    mkdirSync(dataRoot, { recursive: true });
    mkdirSync(configRoot, { recursive: true });
    writeFileSync(join(configRoot, "config.json"), JSON.stringify({ vault: { root: join(root, "vault") } }));
    writeFileSync(join(dataRoot, "tasks.json"), JSON.stringify([{
      id: "20261210-t9",
      project: "internal",
      cwd: "/tmp/internal",
      branch: "ownward/t9",
      task: "检查 CLI",
      mode: "agy-bg",
      roleId: "owner-internal",
      roleName: "ownward Owner",
      startedAt: "2026-12-10T01:00:00Z",
      status: "running",
    }]));

    const received: { path: string; body: any }[] = [];
    let pollCount = 0;
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        const body = req.method === "POST" ? await req.json().catch(() => null) : null;
        received.push({ path: url.pathname, body });

        if (url.pathname === "/api/state") {
          return Response.json({ pid: process.pid, build: "abc123456789", staging: false });
        }
        if (url.pathname === "/api/system/connectors") {
          return Response.json([{ id: "lark", status: "connected" }]);
        }
        if (url.pathname === "/api/assistant/send") {
          return Response.json({ ok: true, id: "msg-cli-1", msg: "已收到" });
        }
        if (url.pathname === "/api/assistant") {
          pollCount++;
          if (pollCount === 1) {
            return Response.json({ name: "TIS.ME", busy: ["msg-cli-1"], orphans: [], messages: [] });
          }
          return Response.json({
            name: "TIS.ME",
            busy: [],
            orphans: [],
            messages: [
              { id: "msg-cli-1", role: "user", text: "你好", ts: "2026-12-10T01:00:00Z" },
              {
                id: "reply-1",
                role: "assistant",
                replyTo: "msg-cli-1",
                text: "已安排处理",
                dispatch: { taskId: "20261210-t9", roleName: "ownward Owner", mode: "new" },
                ts: "2026-12-10T01:00:02Z",
              },
            ],
          });
        }
        if (url.pathname === "/api/dev/messages") {
          return Response.json({
            turn: "idle",
            control: "ownward",
            pending: [{ decisionId: "dec-1" }],
            messages: [
              { role: "user", text: "检查一下", ts: "t1" },
              { role: "assistant", text: "全部正常", ts: "t2" },
            ],
          });
        }
        if (url.pathname === "/api/dev/send") {
          return Response.json({ ok: true, queued: false, msg: "已发送", commandId: "cmd-1", runId: "run-1" });
        }
        if (url.pathname === "/api/dev/interrupt") {
          return Response.json({ ok: true, msg: "已请求中断" });
        }
        return new Response("not found", { status: 404 });
      },
    });

    try {
      const env = { dataRoot, configRoot, url: `http://127.0.0.1:${server.port}` };

      const docRes = await runCli(["doctor", "--json"], env);
      expect(docRes.code, docRes.stderr).toBe(0);
      const docJson = JSON.parse(docRes.stdout);
      expect(docJson.daemon.reachable).toBe(true);
      expect(docJson.connectors.ok).toBe(true);

      const askRes = await runCli(["ask", "帮我看下状态", "--wait", "--engine", "agy"], env);
      expect(askRes.code, askRes.stderr).toBe(0);
      expect(askRes.stdout).toContain("已安排处理");
      expect(askRes.stdout).toContain("20261210-t9");
      const sendReq = received.find((r) => r.path === "/api/assistant/send");
      expect(sendReq?.body?.engine).toEqual({ provider: "agy" });
      expect(String(sendReq?.body?.cid || "")).toMatch(/^cli:/);

      const showRes = await runCli(["task", "show", "20261210-t9"], env);
      expect(showRes.code, showRes.stderr).toBe(0);
      expect(showRes.stdout).toContain("全部正常");
      expect(showRes.stdout).toContain("待人工确认请求");

      const followRes = await runCli(["task", "send", "20261210-t9", "顺便跑一下测试"], env);
      expect(followRes.code, followRes.stderr).toBe(0);
      expect(followRes.stdout).toContain("已发送");

      const stopRes = await runCli(["task", "stop", "20261210-t9"], env);
      expect(stopRes.code, stopRes.stderr).toBe(0);
      expect(stopRes.stdout).toContain("已请求中断");
    } finally {
      server.stop(true);
    }
  });

  test("status --json、task show 离线降级与 stdin 管道输入", async () => {
    const root = makeTempDir("own-cli-offline-");
    const dataRoot = join(root, "data");
    const configRoot = join(root, "cfg");
    mkdirSync(dataRoot, { recursive: true });
    mkdirSync(configRoot, { recursive: true });
    writeFileSync(join(configRoot, "config.json"), JSON.stringify({ vault: { root: join(root, "vault") } }));
    writeFileSync(join(dataRoot, "tasks.json"), JSON.stringify([{
      id: "20261210-off1",
      project: "demo",
      cwd: "/tmp/demo",
      task: "离线任务",
      mode: "claude-bg",
      startedAt: "2026-12-10T01:00:00Z",
      status: "running",
    }]));

    const env = { dataRoot, configRoot, url: "http://127.0.0.1:1" };
    const st = await runCli(["status", "--json"], env);
    expect(st.code, st.stderr).toBe(0);
    const stJson = JSON.parse(st.stdout);
    expect(stJson.daemon.running).toBe(false);
    expect(stJson.tasks).toEqual({ total: 1, running: 1 });
    expect(typeof stJson.engine.resolved.providerId).toBe("string");

    const showOff = await runCli(["task", "show", "20261210-off1"], env);
    expect(showOff.code, showOff.stderr).toBe(0);
    expect(showOff.stdout).toContain("离线任务");
    expect(showOff.stdout).toContain("仅展示本地任务快照");

    const sendOff = await runCli(["task", "send", "20261210-off1", "-"], { ...env, stdin: "通过管道追问" });
    expect(sendOff.code).toBe(1);
    expect(sendOff.stderr).toContain("无法连接 Ownward daemon");
  });

  test("work 校验非法引擎与互斥 worktree 开关", async () => {
    const root = makeTempDir("own-cli-work-");
    const env = { dataRoot: join(root, "data"), configRoot: join(root, "cfg") };
    mkdirSync(env.dataRoot, { recursive: true });
    mkdirSync(env.configRoot, { recursive: true });

    const r1 = await runCli(["work", root, "测试", "--engine", "bogus"], env);
    expect(r1.code).toBe(1);
    expect(r1.stderr).toContain("不支持的引擎");

    const r2 = await runCli(["work", root, "测试", "--worktree", "--no-worktree"], env);
    expect(r2.code).toBe(1);
    expect(r2.stderr).toContain("不能同时指定");
  });
});
