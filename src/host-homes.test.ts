import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";

// 隔离 daemon（契约快照 / dev-next）靠临时 HOME 挡住本机真实会话：会话目录必须现算、跟着 HOME 走
const ORIGINAL_HOME = process.env.HOME;
const roots: string[] = [];
const tmp = (p: string) => { const d = mkdtempSync(join(tmpdir(), p)); roots.push(d); return d; };
afterEach(() => { process.env.HOME = ORIGINAL_HOME; for (const d of roots.splice(0)) rmSync(d, { recursive: true, force: true }); });

function fakeClaudeTranscript(home: string) {
  const dir = join(home, ".claude", "projects", "-repo-demo");
  mkdirSync(dir, { recursive: true });
  const line = (o: unknown) => JSON.stringify(o);
  writeFileSync(join(dir, "11111111-2222-4333-8444-555555555555.jsonl"), [
    line({ type: "user", cwd: "/repo/demo", entrypoint: "cli", message: { role: "user", content: "看一下这个仓库的测试为什么挂了，顺便把日志贴出来" } }),
    line({ type: "assistant", cwd: "/repo/demo", message: { role: "assistant", content: [{ type: "text", text: "好的，我先跑一遍测试。".repeat(10) }] } }),
  ].join("\n") + "\n");
}

function fakeCodexRollout(home: string) {
  const dir = join(home, ".codex", "sessions", "2026", "11", "04");
  mkdirSync(dir, { recursive: true });
  const id = "019a0000-0000-7000-8000-000000000001";
  const lines = [
    { type: "session_meta", payload: { id, cwd: "/repo/demo", originator: "codex_cli_rs" } },
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "把 README 的安装步骤改成 bun" }] } },
    { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "改好了。".repeat(400) }] } },
  ];
  writeFileSync(join(dir, `rollout-2026-11-04T10-00-00-${id}.jsonl`), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
}

function fakeAgyTranscript(home: string) {
  const root = join(home, ".gemini", "antigravity-cli");
  const dir = join(root, "brain", "22222222-3333-4444-8555-666666666666", ".system_generated", "logs");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "transcript.jsonl"), [
    JSON.stringify({ type: "USER_INPUT", created_at: "2026-11-27T08:00:00Z", content: "<USER_REQUEST>\n看看 agy 的外部会话列表\n</USER_REQUEST>" }),
  ].join("\n") + "\n");
  writeFileSync(join(root, "history.jsonl"), JSON.stringify({ conversationId: "22222222-3333-4444-8555-666666666666", workspace: "/repo/demo" }) + "\n");

  const appRoot = join(home, ".gemini", "antigravity");
  const appDir = join(appRoot, "brain", "33333333-4444-4555-8666-777777777777", ".system_generated", "logs");
  mkdirSync(appDir, { recursive: true });
  writeFileSync(join(appDir, "transcript.jsonl"), [
    JSON.stringify({ type: "USER_INPUT", created_at: "2026-11-27T08:05:00Z", content: "<USER_REQUEST>\n来自 Antigravity App 的桌面会话\n</USER_REQUEST>" }),
  ].join("\n") + "\n");
}

describe("本机会话目录跟着 HOME 走", () => {
  test("cc / codex / agy 会话列表读的是当前 HOME，切到空 HOME 就为空（缓存不串）", async () => {
    const { listCcSessions, ccIdFromTranscript } = await import("./cc-sessions.ts");
    const { listCodexSessions } = await import("./codex-sessions.ts");
    const { listAgySessions } = await import("./agy-sessions.ts");
    const { claudeProjectsDir, agyBrainDir, agySessionRoots } = await import("./host-homes.ts");
    const full = tmp("ownward-home-full-"), empty = tmp("ownward-home-empty-");
    fakeClaudeTranscript(full); fakeCodexRollout(full); fakeAgyTranscript(full);

    process.env.HOME = full;
    expect(claudeProjectsDir()).toBe(join(full, ".claude", "projects"));
    expect(agyBrainDir()).toBe(join(full, ".gemini", "antigravity-cli", "brain"));
    expect(agySessionRoots()).toEqual([
      ["cli", join(full, ".gemini", "antigravity-cli")],
      ["app", join(full, ".gemini", "antigravity")],
    ]);
    expect(listCcSessions().map((s) => s.id)).toEqual(["-repo-demo/11111111-2222-4333-8444-555555555555"]);
    expect(listCodexSessions().map((s) => s.rolloutId)).toEqual(["019a0000-0000-7000-8000-000000000001"]);
    const agySessions = listAgySessions();
    expect(agySessions.map((s) => s.id).sort()).toEqual([
      "agy:22222222-3333-4444-8555-666666666666",
      "agy:app:33333333-4444-4555-8666-777777777777",
    ]);
    expect(agySessions.find((s) => s.id.startsWith("agy:app:"))).toMatchObject({
      source: "app",
      readOnly: true,
      project: "antigravity-app",
    });
    expect(ccIdFromTranscript(join(full, ".claude", "projects", "-repo-demo", "x.jsonl"))).toBe("-repo-demo/x");

    process.env.HOME = empty;
    expect(listCcSessions()).toEqual([]);
    expect(listCodexSessions()).toEqual([]);
    expect(listAgySessions()).toEqual([]);
    expect(ccIdFromTranscript(join(full, ".claude", "projects", "-repo-demo", "x.jsonl"))).toBeNull();
  });

  test("隔离 daemon（契约快照与 dev-next 共用的 isolatedEnv）：HOME 是空目录时 /api/cc/sessions、/api/attention 都为空", async () => {
    const { freePort, isolatedEnv, prepareRoot } = await import("../test/daemon-fixture.ts");
    const root = tmp("ownward-iso-daemon-"), dirs = prepareRoot(root), port = await freePort();
    const proc = Bun.spawn([process.execPath, resolve(import.meta.dir, "daemon.ts")], {
      cwd: resolve(import.meta.dir, ".."), env: isolatedEnv(dirs, { OWNWARD_TEST: "1", OWNWARD_TEST_PORT: String(port) }),
      stdout: "ignore", stderr: "ignore", stdin: "ignore",
    });
    try {
      const base = `http://127.0.0.1:${port}`;
      let up = false;
      for (let i = 0; i < 80 && !up; i++) {
        up = await fetch(`${base}/api/state`).then((r) => r.json()).then((j: any) => j?.pid === proc.pid).catch(() => false);
        if (!up) await Bun.sleep(250);
      }
      expect(up).toBe(true);
      expect(await fetch(`${base}/api/cc/sessions`).then((r) => r.json())).toEqual([]);
      expect(await fetch(`${base}/api/attention`).then((r) => r.json())).toEqual([]);
      // 读的是哪个 HOME 由上一条单测钉住（会话目录现算自 HOME）；这里钉住 isolatedEnv 确实把 HOME 换成了临时目录
      expect(dirs.home.startsWith(root)).toBe(true);
    } finally {
      proc.kill(); await proc.exited;
    }
  }, 30_000);
});
