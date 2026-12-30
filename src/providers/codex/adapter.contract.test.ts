import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createBreaker } from "../../heartbeat-breaker.ts";
import { RunnerClient } from "../../runner/client.ts";
import { stageRunnerAttachment } from "../../runner/attachments.ts";
import { auditRunnerBlobs, RunnerEventJournal } from "../../runner/journals.ts";
import { RunnerServer } from "../../runner/server.ts";
import { codexEffortFlag } from "./effort.ts";
import { CodexRunnerProvider } from "./adapter.ts";
import { buildCodexArgs, CODEX_EFFORTS, CODEX_MODEL_EFFORTS, CODEX_PROVIDER_CAPABILITIES, DEFAULT_CODEX_MODEL, parseCodexOptions, parseCodexStartInput } from "./protocol.ts";
import { codexAgentToolArgs } from "../../agent-tools.ts";
import { compactConfig, type CompactConf } from "../../compact-policy.ts";
import { forkRolloutText } from "./fork.ts";
import { readAgentImage } from "../../runner/agent-images.ts";
import { RUNNER_MAX_FRAME_BYTES } from "../../runner/protocol.ts";

const roots: string[] = [], providers: CodexRunnerProvider[] = [];
afterEach(async () => { for (const p of providers.splice(0)) await p.close(); for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });
const opts = { access: "workspace-write" as const, extraDirs: [] as string[], home: { kind: "default" as const }, model: "gpt-5.5", effort: "high" as const };
const NATIVE = "019ffae9-ad07-7ef0-ab0a-761b9a426650", OLD_NATIVE = "019ffae9-ad07-7ef0-ab0a-761b9a426651", OTHER_NATIVE = "019ffae9-ad07-7ef0-ab0a-761b9a426652";
const cmd = [process.execPath, join(import.meta.dir, "testing", "fake-codex.ts")];
const body = (id: string, text: string, sessionId = `session-${id}`) => ({ commandId: id, kind: "start-run", runId: `run-${id}`, sessionId, providerId: "codex", input: JSON.stringify({ text, cwd: tmpdir(), images: [], options: opts }) });
async function fixture(extra = {}, withBreaker = false, env: Record<string, string> = {}) {
  const data = mkdtempSync(join(tmpdir(), "ownward-codex-provider-")); roots.push(data);
  const p = new CodexRunnerProvider(cmd, { ...process.env, NODE_ENV: "test", OWNWARD_CODEX_FAKE: "1", FAKE_CODEX_THREAD_ID: NATIVE, ...env }, { dataRoot: data, ...extra }); providers.push(p);
  const breaker = createBreaker(join(data, "heartbeat"));
  const server = new RunnerServer(data, (id) => { if (id !== "codex") throw new Error("unregistered"); return p; }, withBreaker ? { breaker } : {});
  server.start();
  return { data, p, server, client: new RunnerClient(data), breaker };
}
/** 等到某条 command 出现指定事件。别用固定 sleep：机器忙时假 codex 还没吐第一行，interrupt 先到 → interrupted 落在 started 之前被 journal 拒，Runner 只能收成 unknown-outcome */
async function untilEvent(c: RunnerClient, id: string, type: string, timeout = 15_000) { const end = Date.now() + timeout; while (Date.now() < end) { const e = (await c.queryCommand(id)).body.events as any[]; if (e.some((x) => x.type === type)) return; await Bun.sleep(5); } throw new Error(`timeout ${id} ${type}`); }
async function terminal(c: RunnerClient, id: string, timeout = 15_000) { const end = Date.now() + timeout; while (Date.now() < end) { const e = (await c.queryCommand(id)).body.events as any[]; if (e.some((x) => ["completed", "failed", "interrupted", "unknown-outcome"].includes(x.type))) return e; await Bun.sleep(10); } throw new Error(`timeout ${id}`); }
const payloads = (data: string, events: any[]) => { const j = new RunnerEventJournal(data); return events.filter((e) => e.payloadRef).map((e) => JSON.parse(j.readPayload(e)!)); };

describe("Codex session fork", () => {
  const line = (v: unknown) => JSON.stringify(v);
  const rollout = (ref: string) => [
    line({ type: "session_meta", payload: { id: ref, session_id: ref, cwd: "/repo" } }),
    line({ type: "event_msg", payload: { type: "task_started" } }), line({ type: "event_msg", payload: { type: "user_message", message: "first" } }),
    line({ type: "event_msg", payload: { type: "task_complete" } }),
    // 原会话正在跑的第二轮 + 正在追加的半行：分叉件里都不能有
    line({ type: "event_msg", payload: { type: "task_started" } }), line({ type: "event_msg", payload: { type: "user_message", message: "second" } }), '{"type":"event_msg","pay',
  ].join("\n");
  test("复制件截到最后一个完整轮次、丢半行，session_meta 换成新 id", () => {
    const out = forkRolloutText(rollout(NATIVE), NATIVE, OTHER_NATIVE), lines = out.trim().split("\n").map((l) => JSON.parse(l));
    expect(lines).toHaveLength(4); expect(lines[0].payload).toMatchObject({ id: OTHER_NATIVE, session_id: OTHER_NATIVE, cwd: "/repo" });
    expect(lines.at(-1).payload.type).toBe("task_complete"); expect(out).not.toContain("second"); expect(out).not.toContain(NATIVE);
    expect(() => forkRolloutText(line({ type: "session_meta", payload: { id: NATIVE } }) + "\n", NATIVE, OTHER_NATIVE)).toThrow("没有完整结束的一轮");
    expect(() => forkRolloutText(line({ type: "event_msg", payload: { type: "task_complete" } }) + "\n", NATIVE, OTHER_NATIVE)).toThrow("缺少 session_meta");
  });
  const forkBody = (id: string, text: string, home: string) => ({ commandId: id, kind: "start-run", runId: `run-${id}`, sessionId: `session-${id}`, providerId: "codex", input: JSON.stringify({ text, cwd: tmpdir(), images: [], options: { ...opts, home: { kind: "path", path: home } }, forkFrom: OLD_NATIVE }) });
  const seedHome = () => { const home = mkdtempSync(join(tmpdir(), "ownward-codex-fork-home-")); roots.push(home); const dir = join(home, "sessions/2026/10/01"); mkdirSync(dir, { recursive: true }); const file = join(dir, `rollout-2026-10-01T00-00-00-${OLD_NATIVE}.jsonl`); writeFileSync(file, rollout(OLD_NATIVE)); return { home, file, original: readFileSync(file, "utf8") }; };
  const rollouts = (home: string) => (readdirSync(join(home, "sessions"), { recursive: true }) as string[]).filter((f) => f.endsWith(".jsonl"));
  test("分叉首轮：复制 rollout 到新 thread id 再 resume，绑定新 ref，原文件一个字节不变", async () => {
    const { home, file, original } = seedHome(), { data, server, client } = await fixture(); try {
      await client.request("submit", forkBody("fork", "after fork", home)); const events = await terminal(client, "fork");
      expect(events.at(-1)?.type).toBe("completed");
      const ref = events.find((e) => e.type === "session-updated")?.nativeRef;
      expect(ref).toMatch(/^[0-9a-f-]{36}$/); expect(ref).not.toBe(OLD_NATIVE);
      expect(readFileSync(file, "utf8")).toBe(original);
      const copy = rollouts(home).find((f) => f.includes(ref)); expect(copy).toBeDefined();
      expect(JSON.parse(readFileSync(join(home, "sessions", copy!), "utf8").split("\n")[0]!).payload.id).toBe(ref);
      expect(JSON.stringify(payloads(data, events))).toContain("after fork");
    } finally { client.close(); server.stop(); }
  });
  test("档位覆盖只用于新线程或分叉首轮，跟随 CLI 和原线程恢复不下发。父档优先于全局", async () => {
    const { home } = seedHome();
    let tier = "auto";
    const { data, client, server } = await fixture({ serviceTier: () => tier });
    const run = async (request: ReturnType<typeof body>) => {
      await client.request("submit", request);
      const events = await terminal(client, request.commandId);
      expect(events.at(-1)?.type).toBe("completed");
      const rows = payloads(data, events);
      expect(JSON.stringify(rows)).not.toContain("service_tier is deprecated");
      return rows.map((row) => row.text || "").join("");
    };
    try {
      const auto = await run(body("auto", "auto"));
      expect(auto).not.toMatch(/service[_-]tier/);
      tier = "priority";
      expect(await run(body("fast", "fast"))).toContain("--service-tier|priority");
      tier = "default";
      const resume = { ...body("resume-tier", "hi", "session-fast"), kind: "send-input", input: JSON.stringify({ text: "again", images: [] }) };
      expect(await run(resume)).not.toMatch(/service[_-]tier/);
      expect(await run(body("standard", "standard"))).toContain("--service-tier|default");
      const ordinary = await run(forkBody("normal-fork", "fork", home));
      expect(ordinary).toContain('service_tier="default"');
      expect(ordinary).not.toContain("--service-tier");
      const request = forkBody("inherited-fork", "fork", home);
      const input = { ...JSON.parse(request.input), forkServiceTier: "priority" };
      expect(await run({ ...request, input: JSON.stringify(input) })).toContain('service_tier="priority"');
      expect(() => parseCodexStartInput(JSON.stringify({ ...input, forkFrom: undefined }))).toThrow("forkServiceTier");
      expect(() => parseCodexStartInput(JSON.stringify({ ...input, forkServiceTier: "other" }))).toThrow("forkServiceTier");
    } finally { client.close(); server.stop(); }
  });
  test("分叉件没被 codex 认领（首轮没起来）就删掉，不留孤儿 rollout", async () => {
    const { home } = seedHome(), { server, client } = await fixture(); try {
      await client.request("submit", forkBody("fork-fail", "STDERR_ONLY", home)); expect((await terminal(client, "fork-fail")).at(-1)?.type).toBe("failed");
      await Bun.sleep(50); expect(rollouts(home)).toHaveLength(1);
    } finally { client.close(); server.stop(); }
  });
  test("原会话 rollout 找不到：明确失败并说清原因", async () => {
    const home = mkdtempSync(join(tmpdir(), "ownward-codex-fork-empty-")); roots.push(home); const { data, server, client } = await fixture(); try {
      await client.request("submit", forkBody("fork-missing", "x", home)); const events = await terminal(client, "fork-missing");
      expect(events.at(-1)?.type).toBe("failed"); expect(JSON.stringify(payloads(data, events))).toContain("Codex 分叉失败"); expect(existsSync(join(home, "sessions"))).toBe(false);
    } finally { client.close(); server.stop(); }
  });
});

describe("Codex Runner Provider contract", () => {
  test("read-history 从真实 Codex rollout fixture 恢复", async () => { const home = mkdtempSync(join(tmpdir(), "ownward-codex-home-")); roots.push(home); const dir = join(home, ".codex/sessions/2026/08/17"); mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, "rollout-fixture.jsonl"), [JSON.stringify({ type: "session_meta", payload: { id: NATIVE } }), JSON.stringify({ timestamp: "2026-08-01T00:00:00Z", type: "event_msg", payload: { type: "user_message", message: "question" } }), JSON.stringify({ timestamp: "2026-08-01T00:00:01Z", type: "event_msg", payload: { type: "agent_message", message: "answer" } }), ""].join("\n")); const provider = new CodexRunnerProvider(cmd, { ...process.env, HOME: home }); providers.push(provider); expect(await provider.readHistory({ nativeRef: NATIVE })).toEqual([{ role: "user", text: "question", ts: "2026-08-01T00:00:00Z" }, { role: "assistant", text: "answer", ts: "2026-08-01T00:00:01Z" }]); });
  test("capability 对齐真实 CLI，不伪造 approval；resume 的 ref/正文都在 option terminator 后", () => { expect([...CODEX_PROVIDER_CAPABILITIES]).toEqual(["stream", "resume", "interrupt", "images", "tools", "add-dir", "set-access", "set-options", "new-session", "model", "effort", "fork"]); const args = buildCodexArgs(["codex"], { ...opts, effort: "high", extraDirs: ["/tmp"] }, "hi", [], NATIVE), resume = args.indexOf("resume"); for (const flag of ["--model", "--effort", "--sandbox", "--add-dir", "--json", "--color", "--skip-git-repo-check"]) expect(args.slice(0, resume)).toContain(flag); expect(args.slice(resume)).toEqual(["resume", "--", NATIVE, "hi"]); expect(args.slice(0, resume)).toEqual(expect.arrayContaining(["--effort", "high"])); });
  test("指令预算取实际会话 home：新建和续聊补 128 KiB，尊重用户已有的更大值", async () => {
    const userHome = mkdtempSync(join(tmpdir(), "ownward-budget-"));
    roots.push(userHome);
    const defaultHome = join(userHome, ".codex");
    const alternate = join(userHome, "alternate");
    mkdirSync(defaultHome);
    mkdirSync(alternate);
    writeFileSync(join(alternate, "config.toml"), "project_doc_max_bytes = 262_144 # custom\n");
    const { data, client, server } = await fixture({}, false, { HOME: userHome, CODEX_HOME: alternate });
    const budgetFlag = "--config|project_doc_max_bytes=131072";
    async function run(input: ReturnType<typeof body>) {
      await client.request("submit", input);
      const events = await terminal(client, input.commandId);
      expect(events.at(-1)?.type).toBe("completed");
      return JSON.stringify(payloads(data, events));
    }
    try {
      // default 会话清掉继承的 CODEX_HOME，真正读的是 HOME/.codex。
      expect(await run(body("budget-default", "one", "budget"))).toContain(budgetFlag);
      writeFileSync(join(defaultHome, "config.toml"), "project_doc_max_bytes = 32768\n[other]\nproject_doc_max_bytes = 262144\n");
      const send = { ...body("budget-resume", "two", "budget"), kind: "send-input", input: JSON.stringify({ text: "two", images: [] }) };
      const reply = await run(send);
      expect(reply.indexOf(budgetFlag)).toBeGreaterThan(-1);
      expect(reply.indexOf(budgetFlag)).toBeLessThan(reply.indexOf("resume|--"));
      const start = body("budget-higher", "three");
      const input = JSON.parse(start.input);
      input.options.home = { kind: "path", path: alternate };
      expect(await run({ ...start, input: JSON.stringify(input) })).not.toContain("project_doc_max_bytes=");
    } finally { client.close(); server.stop(); }
  });
  test("按 Ownward 压缩策略透传原生 model_auto_compact_token_limit：支持双上限、config.toml 窗口/profile、主会话 100k 与热更新，且不放宽用户更严配置", async () => {
    const userHome = mkdtempSync(join(tmpdir(), "ownward-codex-compact-"));
    roots.push(userHome);
    const defaultHome = join(userHome, ".codex");
    const customHome = join(userHome, "custom-home");
    mkdirSync(defaultHome);
    mkdirSync(customHome);
    let currentConf: CompactConf = compactConfig({
      autoCompact: true,
      compactAtTokens: 180_000,
      compactWindowPercent: 70,
      compactByProvider: { codex: 220_000 },
    });
    const { data, client, server } = await fixture({ compactConfig: () => currentConf }, false, { HOME: userHome });
    async function run(input: ReturnType<typeof body>) {
      await client.request("submit", input);
      const events = await terminal(client, input.commandId);
      expect(events.at(-1)?.type).toBe("completed");
      return JSON.stringify(payloads(data, events));
    }
    try {
      // 1) 内置目录 272k 模型（opts.model = gpt-5.5）：min(272k * 70%, 220k) = 190400
      const r1 = await run(body("cmp-default", "one", "cmp-sess"));
      expect(r1).toContain("--config|model_auto_compact_token_limit=190400");

      // 2) config.toml 放宽到 872k 扩展窗口：min(872k * 70%, 220k) = 220000，且续聊落在 resume 前
      writeFileSync(join(defaultHome, "config.toml"), "model_context_window = 872000\n");
      const send = { ...body("cmp-resume", "two", "cmp-sess"), kind: "send-input", input: JSON.stringify({ text: "two", images: [] }) };
      const r2 = await run(send);
      expect(r2).toContain("--config|model_auto_compact_token_limit=220000");
      expect(r2.indexOf("model_auto_compact_token_limit=220000")).toBeLessThan(r2.indexOf("resume|--"));

      // 3) 128k 小模型（gpt-5.3-codex-spark）：min(128k * 70%, 220k) = 89600
      const sparkStart = body("cmp-spark", "spark", "cmp-spark-sess");
      const sparkIn = JSON.parse(sparkStart.input);
      sparkIn.options.model = "gpt-5.3-codex-spark";
      sparkIn.options.home = { kind: "path", path: customHome };
      expect(await run({ ...sparkStart, input: JSON.stringify(sparkIn) })).toContain("--config|model_auto_compact_token_limit=89600");

      // 4) 用户 config.toml 显式配了更严上限（150000 <= 220000）：尊重用户配置，不覆盖
      writeFileSync(join(defaultHome, "config.toml"), "model_context_window = 872000\nmodel_auto_compact_token_limit = 150000\n");
      expect(await run(body("cmp-respect-stricter", "three", "cmp-strict"))).not.toContain("model_auto_compact_token_limit=");

      // 5) profile 叠层：用户配了更宽松上限（500000 > 220000），按 Ownward 220000 收紧
      writeFileSync(join(defaultHome, "config.toml"), 'profile = "wide"\n[profiles.wide]\nmodel_context_window = 872000\nmodel_auto_compact_token_limit = 500000\n');
      expect(await run(body("cmp-tighten-profile", "four", "cmp-prof"))).toContain("--config|model_auto_compact_token_limit=220000");

      // 6) org-main 主会话（agent-tools.kind = "org-main"）：封顶 100000
      mkdirSync(join(data, "agent-tools"), { recursive: true });
      writeFileSync(join(data, "agent-tools", "cmp-org.json"), JSON.stringify({ kind: "org-main", noShell: true, url: "http://127.0.0.1:4517/mcp/agent", token: "test" }));
      expect(await run(body("cmp-org-main", "five", "cmp-org"))).toContain("--config|model_auto_compact_token_limit=100000");

      // 7) 热更新关闭 autoCompact：下一轮立刻停止注入
      currentConf = compactConfig({ autoCompact: false, compactByProvider: { codex: 220_000 } });
      expect(await run(body("cmp-disabled", "six", "cmp-off"))).not.toContain("model_auto_compact_token_limit=");
    } finally { client.close(); server.stop(); }
  });
  test("主助手 noShell 在 full-access 或带额外目录时仍只读，保留 Ownward MCP", async () => {
    const { data, server, client } = await fixture();
    try {
      mkdirSync(join(data, "agent-tools"), { recursive: true });
      writeFileSync(join(data, "agent-tools", "guarded.json"), JSON.stringify({ noShell: true, url: "http://127.0.0.1:4517/mcp/agent", token: "test" }));
      const start = body("guarded", "show args", "guarded");
      const input = JSON.parse(start.input);
      input.options.access = "full-access";
      input.options.extraDirs = [tmpdir()];
      await client.request("submit", { ...start, input: JSON.stringify(input) });
      const reply = JSON.stringify(payloads(data, await terminal(client, "guarded")));
      expect(reply).toContain("--sandbox|read-only");
      expect(reply).toContain("features.shell_tool=false");
      expect(reply).toContain('approval_policy=\\"never\\"');
      expect(reply).toContain("mcp_servers.ownward.url=");
      expect(reply).toContain('mcp_servers.ownward.default_tools_approval_mode=\\"approve\\"');
      expect(reply).not.toContain("--dangerously-bypass");
      expect(reply).not.toContain("--add-dir");
    } finally { client.close(); server.stop(); }
  });
  test("旧 CLI 覆盖缓存后，首轮、恢复续聊和就地换档按会话 Home 向 CLI 核实；不猜测未声明组合", async () => {
    const root = mkdtempSync(join(tmpdir(), "ownward-runner-catalog-")); roots.push(root);
    const defaultHome = join(root, ".codex"), account = join(root, "account"), probes = join(root, "probes");
    for (const dir of [defaultHome, account]) {
      mkdirSync(dir);
      writeFileSync(join(dir, "models_cache.json"), JSON.stringify({ models: [
        { slug: "old-model", visibility: "list", supported_reasoning_levels: [{ effort: "high" }] },
      ] }));
    }
    const live = { ...opts, model: "gpt-test-live", effort: "xhigh" };
    for (const kind of ["start-run", "resume-run", "send-input", "set-options"]) {
      // 两个账号交替首次探测，后续各自复用，不能借用另一个账号的目录。
      const home = kind === "start-run" || kind === "send-input" ? defaultHome : account;
      const options = { ...live, home: home === defaultHome ? opts.home : { kind: "path", path: home } };
      const { client, server, data } = await fixture({}, false, {
        HOME: root, CODEX_HOME: join(root, "inherited"), FAKE_CODEX_CATALOG: probes, FAKE_CODEX_CATALOG_HOME: home,
      });
      try {
        const submit = async (id: string, op: string, value: object) => {
          await client.request("submit", { ...body(id, "", "shared"), kind: op, input: JSON.stringify(value) });
          return terminal(client, id);
        };
        const start = { text: "one", cwd: tmpdir(), images: [], options };
        if (kind === "set-options") {
          const before = await submit("before", "start-run", { ...start, options: { ...opts, home: options.home } });
          expect(before.at(-1).type).toBe("completed");
          expect((await submit("switch", kind, { model: live.model, effort: live.effort })).at(-1).type).toBe("completed");
        }
        const events = kind === "set-options"
          ? await submit("after", "send-input", { text: "two", images: [] })
          : await submit("live", kind, kind === "start-run" ? start : { ...start, nativeRef: NATIVE });
        expect(events.at(-1).type).toBe("completed");
        const result = JSON.stringify(payloads(data, events));
        expect(result).toContain("--model|gpt-test-live");
        expect(result).toContain('--effort|xhigh');
        for (const invalid of [{ effort: "max" }, { model: "gpt-absent" }]) {
          const rejected = await submit("reject-" + (invalid.model ?? invalid.effort), "start-run", { ...start, options: { ...options, ...invalid } });
          expect(rejected.some(e => e.type === "started")).toBeFalse();
          expect(rejected.at(-1)).toMatchObject({ type: "failed", reason: "provider_input_invalid" });
        }
      } finally { client.close(); server.stop(); }
    }
    expect(readFileSync(probes, "utf8")).toBe("probe\n".repeat(2));
  });
  test("model/effort matrix 与合法值 contract", () => {
    expect(DEFAULT_CODEX_MODEL).toBe("gpt-5.6-sol");
    expect(CODEX_EFFORTS).toEqual(["low", "medium", "high", "xhigh", "max", "ultra"]);
    for (const [model, efforts] of Object.entries(CODEX_MODEL_EFFORTS)) {
      for (const effort of efforts) expect(parseCodexOptions({ ...opts, model, effort })).toMatchObject({ model, effort });
      for (const effort of CODEX_EFFORTS.filter((value) => !(efforts as readonly string[]).includes(value)))
        expect(() => parseCodexOptions({ ...opts, model, effort })).toThrow("model/effort 组合非法");
    }
    expect(parseCodexOptions({ ...opts, model: "gpt-explicit", effort: undefined })).toMatchObject({ model: "gpt-explicit" });
    expect(() => parseCodexOptions({ ...opts, model: "gpt-explicit", effort: "high" })).toThrow("model/effort 组合非法");
    expect(() => parseCodexOptions({ ...opts, model: undefined, effort: "high" })).toThrow("model/effort 组合非法");
    for (const bad of ["", "--model", "gpt 5", "gpt\0x"]) expect(() => parseCodexOptions({ ...opts, model: bad })).toThrow("model 非法");
    for (const bad of ["", "minimal", "HIGH", "high --sandbox danger-full-access"]) expect(() => parseCodexOptions({ ...opts, effort: bad })).toThrow("effort 非法");
    expect(() => parseCodexOptions({ ...opts, temperature: 1 })).toThrow("options 含未知字段");
  });
  test("initial 与 resume 都用父选项 --effort，未指定时沿用 CLI 默认，旧版只传配置", () => {
    for (const ref of [undefined, NATIVE]) {
      const options = { ...opts, model: DEFAULT_CODEX_MODEL, effort: "max" as const };
      const args = buildCodexArgs(["codex"], options, "prompt", [], ref);
      expect(args.slice(0, 6)).toEqual(["codex", "exec", "--model", DEFAULT_CODEX_MODEL, "--effort", "max"]);
      expect(args.join(" ")).not.toContain("model_reasoning_effort");
      expect(args.slice(args.indexOf(ref ? "resume" : "--"))).toEqual(ref ? ["resume", "--", ref, "prompt"] : ["--", "prompt"]);
      const legacy = buildCodexArgs(["codex"], options, "prompt", [], ref, [], false, "--config");
      expect(legacy.slice(4, 6)).toEqual(["--config", 'model_reasoning_effort="max"']);
      expect(legacy).not.toContain("--effort");
      const defaults = buildCodexArgs(["codex"], { ...opts, effort: undefined }, "prompt", [], ref);
      expect(defaults.join(" ")).not.toMatch(/--effort|model_reasoning_effort/);
    }
  });
  test("start stream/nativeRef/message/usage/terminal 全规范化且正文只进 blob", async () => { const { data, server, client } = await fixture(); try { await client.request("submit", body("start", "hello")); const e = await terminal(client, "start"); expect(e.map((x) => x.type)).toEqual(["dispatching", "started", "session-updated", "delta", "message-completed", "message-completed", "message-completed", "message-completed", "usage", "completed"]); expect(e.find((x) => x.type === "session-updated")?.nativeRef).toBe(NATIVE); expect(JSON.stringify(e)).not.toContain("reply:hello"); const values = payloads(data, e); expect(JSON.stringify(values)).toContain("reply:hello"); expect(JSON.stringify(values)).toContain('--effort|high'); expect(values.find((x) => x.inputTokens !== undefined)).toMatchObject({ inputTokens: 10, cachedInputTokens: 2, outputTokens: 3, reasoningOutputTokens: 1, contextTokens: 10 }); } finally { client.close(); server.stop(); } });
  // add-dir 断言必须取 tmpdir() 本身、且按 JSON 转义：p 是 JSON.stringify 的结果，
  // 硬写 /tmp 只在 tmpdir()=/tmp 的 Linux 上成立（macOS 是 /var/folders/…/T），
  // 而 Windows 路径的反斜杠在 JSON 里是 \\，直接内插同样对不上
  test("new-session：Runner 重启后没唤醒过的会话照样完成，并让 Kernel 清掉 nativeRef", async () => {
    const { server, client } = await fixture(); try {
      await client.request("submit", { commandId: "cold-new", kind: "new-session", runId: "run-cold-new", sessionId: "never-seen", providerId: "codex", input: "{}" });
      const events: any[] = await terminal(client, "cold-new");
      expect(events.map((e) => e.type)).toEqual(["dispatching", "started", "session-updated", "completed"]);
    } finally { client.close(); server.stop(); }
  });
  test("resume/send、显式 home、add-dir/set-access/new-session 映射下一轮", async () => { const { data, server, client } = await fixture(); try { await client.request("submit", body("base", "one", "shared")); await terminal(client, "base"); await client.request("submit", { commandId: "dir", kind: "add-dir", runId: "r-dir", sessionId: "shared", providerId: "codex", input: JSON.stringify({ dir: tmpdir() }) }); await terminal(client, "dir"); await client.request("submit", { commandId: "access", kind: "set-access", runId: "r-access", sessionId: "shared", providerId: "codex", input: JSON.stringify({ access: "full-access" }) }); await terminal(client, "access"); await client.request("submit", { commandId: "send", kind: "send-input", runId: "r-send", sessionId: "shared", providerId: "codex", input: JSON.stringify({ text: "two", images: [] }) }); let e = await terminal(client, "send"); let p = JSON.stringify(payloads(data, e)); expect(p).toContain(`resume|--|${NATIVE}|two`); expect(p).toContain(`--add-dir|${JSON.stringify(tmpdir()).slice(1, -1)}`); expect(p).toContain("--dangerously-bypass-approvals-and-sandbox"); await client.request("submit", { commandId: "new", kind: "new-session", runId: "r-new", sessionId: "shared", providerId: "codex", input: "{}" }); await terminal(client, "new"); await client.request("submit", { commandId: "fresh", kind: "send-input", runId: "r-fresh", sessionId: "shared", providerId: "codex", input: JSON.stringify({ text: "three", images: [] }) }); e = await terminal(client, "fresh"); expect(JSON.stringify(payloads(data, e))).not.toContain(`resume|--|${NATIVE}`); } finally { client.close(); server.stop(); } });
  test("set-options 就地换模型/思考深度：下一轮 resume 同一 thread 且带新参数；非法组合在 started 前拒绝；无内存态直接 completed", async () => { const { data, server, client } = await fixture(); try {
    await client.request("submit", body("base", "one", "shared")); await terminal(client, "base");
    await client.request("submit", { commandId: "opts", kind: "set-options", runId: "r-opts", sessionId: "shared", providerId: "codex", input: JSON.stringify({ model: "gpt-5.6-luna", effort: "max" }) }); expect((await terminal(client, "opts")).at(-1)).toMatchObject({ type: "completed" });
    await client.request("submit", { commandId: "after", kind: "send-input", runId: "r-after", sessionId: "shared", providerId: "codex", input: JSON.stringify({ text: "two", images: [] }) }); const p = JSON.stringify(payloads(data, await terminal(client, "after")));
    expect(p).toContain(`resume|--|${NATIVE}|two`); expect(p).toContain("--model|gpt-5.6-luna"); expect(p).toContain('--effort|max');
    // Kernel 带新 options 的恢复快照续聊，身份比对必须通过
    await client.request("submit", { commandId: "recover", kind: "send-input", runId: "r-recover", sessionId: "shared", providerId: "codex", input: JSON.stringify({ text: "three", images: [], cwd: tmpdir(), options: { ...opts, model: "gpt-5.6-luna", effort: "max" }, nativeRef: NATIVE }) }); expect((await terminal(client, "recover")).at(-1)).toMatchObject({ type: "completed" });
    await client.request("submit", { commandId: "bad", kind: "set-options", runId: "r-bad", sessionId: "shared", providerId: "codex", input: JSON.stringify({ effort: "ultra" }) }); const bad = await terminal(client, "bad"); expect(bad.at(-1)).toMatchObject({ type: "failed", reason: "provider_input_invalid" }); expect(bad.some((e) => e.type === "started")).toBe(false);
    await client.request("submit", { commandId: "ghost", kind: "set-options", runId: "r-ghost", sessionId: "never", providerId: "codex", input: JSON.stringify({ model: "gpt-5.5" }) }); expect((await terminal(client, "ghost")).at(-1)).toMatchObject({ type: "completed" });
    // Runner 重启后没有内存态：解除沙箱 / 加目录同样直接 completed（下一轮 resume 携带 Kernel 持久化的 options），非法输入仍拒绝
    await client.request("submit", { commandId: "ghost-access", kind: "set-access", runId: "r-ghost-access", sessionId: "never", providerId: "codex", input: JSON.stringify({ access: "full-access" }) }); expect((await terminal(client, "ghost-access")).at(-1)).toMatchObject({ type: "completed" });
    await client.request("submit", { commandId: "ghost-dir", kind: "add-dir", runId: "r-ghost-dir", sessionId: "never", providerId: "codex", input: JSON.stringify({ dir: tmpdir() }) }); expect((await terminal(client, "ghost-dir")).at(-1)).toMatchObject({ type: "completed" });
    await client.request("submit", { commandId: "ghost-bad", kind: "set-access", runId: "r-ghost-bad", sessionId: "never", providerId: "codex", input: JSON.stringify({ access: "root" }) }); const ghostBad = await terminal(client, "ghost-bad"); expect(ghostBad.at(-1)).toMatchObject({ type: "failed" }); expect(ghostBad.some((e) => e.type === "started")).toBe(false);
  } finally { client.close(); server.stop(); } });
  test("Runner 重建只凭显式 nativeRef/home 恢复，不从 mode 猜", async () => { const { data, p, server, client } = await fixture(); await client.request("submit", body("old", "one", "stable")); await terminal(client, "old"); client.close(); server.stop(); await p.close(); const second = new CodexRunnerProvider(cmd, { ...process.env, NODE_ENV: "test", OWNWARD_CODEX_FAKE: "1" }, { dataRoot: data }); providers.push(second); const srv = new RunnerServer(data, () => second); srv.start(); const c = new RunnerClient(data); try { const explicit = { ...opts, home: { kind: "path", path: "/tmp/codex-alt" } }; await c.request("submit", { commandId: "resume", kind: "resume-run", runId: "r-resume", sessionId: "stable", providerId: "codex", input: JSON.stringify({ text: "again", images: [], cwd: tmpdir(), options: explicit, nativeRef: OLD_NATIVE }) }); const e = await terminal(c, "resume"); const pld = JSON.stringify(payloads(data, e)); expect(pld).toContain(`resume|--|${OLD_NATIVE}|again`); expect(pld).toContain("home:/tmp/codex-alt"); } finally { c.close(); srv.stop(); } });
  test("图片 blob、长 command id 与显式 unsupported approval", async () => { const { data, server, client } = await fixture(); try { const image = stageRunnerAttachment(data, Buffer.alloc(1024 * 1024, 7).toString("base64")); const id = "c".repeat(128), b: any = body(id, "image"); b.runId = "r".repeat(128); b.sessionId = "s".repeat(128); b.input = JSON.stringify({ text: "image", cwd: tmpdir(), images: [{ mediaType: "image/png", blob: image }], options: opts }); await client.request("submit", b); expect((await terminal(client, id)).every((e) => e.eventId.length <= 128)).toBe(true); await client.request("approval-response", { commandId: "approval", runId: id, sessionId: b.sessionId, providerId: "codex", approvalRequestId: "req", input: "{}" }); expect((await terminal(client, "approval")).at(-1)?.reason).toBe("unsupported_command"); } finally { client.close(); server.stop(); } });
  test("终态之后、清理完成之前的窗口不再判忙：排队消息不会被吞", async () => {
    // 线上实撞（2026-08-31）：上一轮终态 11:20:10.317 落盘，队列 flush .441 就把排队那条发下来，
    // .464 被回 PROVIDER_SESSION_BUSY —— run 立刻 failed 且一个字没产出，而命令已经进 journal，
    // 消息照样上屏：用户看着自己发出去了，agent 从没收到。claude adapter 早有这道等待，codex 补齐。
    const { data, server, client } = await fixture(); try {
      await client.request("submit", body("linger", "LINGER_AFTER_DONE", "window-session"));
      expect((await terminal(client, "linger")).at(-1)).toMatchObject({ type: "completed" });
      // 终态刚落盘就发下一轮：fake CLI 还要再活 400ms，正好是 finally 收尾的那段窗口
      await client.request("submit", { ...body("after", "second", "window-session"), kind: "resume-run", input: JSON.stringify({ text: "second", cwd: tmpdir(), images: [], options: opts, nativeRef: NATIVE }) });
      const events = await terminal(client, "after", 6_000);
      expect(events.at(-1)).toMatchObject({ type: "completed" });
      expect(events.some((event: any) => event.type === "failed")).toBeFalse();
      expect(JSON.stringify(payloads(data, events))).toContain("reply:second");
    } finally { client.close(); server.stop(); }
  });

  test("MCP ImageContent 落 agent-images，durable payload 不含 base64 且保持图文顺序", async () => {
    const { data, server, client } = await fixture();
    try {
      await client.request("submit", body("mcp-images", "MCP_IMAGES", "mcp-session"));
      const events = await terminal(client, "mcp-images"), event = events.find((e) => e.type === "message-completed" && e.payloadRef);
      const raw = new RunnerEventJournal(data).readPayload(event)!;
      expect(event.payloadBytes).toBeLessThan(RUNNER_MAX_FRAME_BYTES);
      expect(raw).not.toContain('"data"');
      const content = JSON.parse(raw).item.result.content;
      expect(content.map((part: any) => part.type)).toEqual(["text", "image", "text"]);
      expect(content.map((part: any) => part.text ?? part.url)).toEqual(["before", expect.stringMatching(/^\/api\/agent-image\/mcp-session\/[a-f0-9]{16}\.png$/), "after"]);
      const [, , , key, file] = content[1].url.split("/");
      const image = readAgentImage(data, key, file);
      expect(image?.mime).toBe("image/png");
      expect(image!.bin.length).toBeGreaterThan(2 * 1024 * 1024);
    } finally { client.close(); server.stop(); }
  });
  test("单行 8 张合计 8MiB MCP 图片完整解析归一化，不把 base64 写入 payload", async () => {
    const { data, server, client } = await fixture();
    try {
      await client.request("submit", body("mcp-multi-images", "MCP_MULTI_IMAGES", "mcp-multi-session"));
      const events = await terminal(client, "mcp-multi-images", 5_000);
      expect(events.at(-1)?.type).toBe("completed");
      const event = events.find((item) => item.type === "message-completed" && item.payloadRef);
      const raw = new RunnerEventJournal(data).readPayload(event)!;
      expect(raw).not.toContain('"data"');
      const content = JSON.parse(raw).item.result.content, images = content.filter((part: any) => part.type === "image");
      expect(content.map((part: any) => part.type)).toEqual(["text", ...Array(8).fill("image"), "text"]);
      expect(images).toHaveLength(8);
      for (const part of images) {
        const [, , , key, file] = part.url.split("/");
        expect(readAgentImage(data, key, file)!.bin.length).toBe(1024 * 1024);
      }
    } finally { client.close(); server.stop(); }
  });
  test("MCP 图片总量超预算仍完成整轮，只保存预算内图片并脱掉全部 base64", async () => {
    const { data, server, client } = await fixture(); try {
      await client.request("submit", body("mcp-overflow", "MCP_IMAGE_OVERFLOW", "mcp-overflow-session"));
      const events = await terminal(client, "mcp-overflow", 5_000);
      expect(events.at(-1)?.type).toBe("completed");
      const event = events.find((item) => item.type === "message-completed" && item.payloadRef), raw = new RunnerEventJournal(data).readPayload(event)!;
      expect(raw).not.toContain('"data"');
      const images = JSON.parse(raw).item.result.content;
      expect(images.filter((part: any) => typeof part.url === "string")).toHaveLength(7);
      expect(images.filter((part: any) => part.unavailable === true)).toHaveLength(1);
    } finally { client.close(); server.stop(); }
  });
  test("interrupt、EOF/坏 JSON/巨型半行及断线重连", async () => { const { data, server, client } = await fixture({ maxStdoutBufferBytes: 1024 }); try { await client.request("submit", body("long", "LONG", "long-session")); await untilEvent(client, "long", "started"); await client.request("interrupt", { commandId: "stop", runId: "run-long", sessionId: "long-session", providerId: "codex" }); expect((await terminal(client, "stop")).at(-1)?.type).toBe("completed"); expect((await terminal(client, "long")).at(-1)?.type).toBe("interrupted"); for (const [id, text, reason] of [["eof", "EOF", "provider_exit"], ["bad", "BAD_LINES", "provider_protocol_error"], ["giant", "GIANT_HALF", "provider_protocol_error"]]) { await client.request("submit", body(id, text)); client.close(); const again = new RunnerClient(data); expect((await terminal(again, id)).at(-1)?.reason).toBe(reason); } } finally { client.close(); server.stop(); } });
  (process.platform === "win32" ? test.skip : test)("帮助脚本退出后子进程仍持有管道，超时回退且下次重新探测", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ownward-codex-wrapper-")); roots.push(cwd);
    const wrapper = ["sh", "-c", 'if [ ! -e retry ]; then touch retry; sleep 4 & fi; echo "  --effort <LEVEL>"'];
    const first = codexEffortFlag(wrapper, process.env, cwd);
    expect(codexEffortFlag(wrapper, process.env, cwd)).toBe(first);
    expect(await first).toBe("--config");
    expect(await codexEffortFlag(wrapper, process.env, cwd)).toBe("--effort");
  });
  test("等待首次 exec --help 时中断，不再发送正文或启动实际回合", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ownward-codex-help-")); roots.push(cwd);
    const gate = join(cwd, "help");
    const { client, server } = await fixture({}, false, { FAKE_CODEX_HELP_GATE: gate });
    try {
      const request = body("probe", "must not run");
      request.input = JSON.stringify({ ...JSON.parse(request.input), cwd });
      await client.request("submit", request);
      for (const end = Date.now() + 5000; Date.now() < end && !existsSync(gate);) await Bun.sleep(5);
      expect(existsSync(gate)).toBeTrue();
      await client.request("interrupt", { commandId: "stop-probe", runId: request.runId, sessionId: request.sessionId, providerId: "codex" });
      expect((await terminal(client, "stop-probe")).at(-1).type).toBe("completed");
      writeFileSync(gate + ".release", "");
      expect((await terminal(client, "probe")).map(e => e.type)).toEqual(["dispatching", "started", "interrupted"]);
    } finally { client.close(); server.stop(); }
  });
  test("codex 还没吐第一行就被打断：收成 interrupted（先补 started），不是 unknown-outcome", async () => { const { p, server, client } = await fixture(); try { await client.request("submit", body("silent", "SILENT_LONG", "silent-session")); for (const end = Date.now() + 6_000; Date.now() < end && !(p as any).sessions.get("silent-session")?.turn?.proc;) await Bun.sleep(5); expect((p as any).sessions.get("silent-session")?.turn?.proc).toBeTruthy(); await client.request("interrupt", { commandId: "silent-stop", runId: "run-silent", sessionId: "silent-session", providerId: "codex" }); expect((await terminal(client, "silent-stop")).at(-1)?.type).toBe("completed"); const e = await terminal(client, "silent"); expect(e.at(-1)).toMatchObject({ type: "interrupted", reason: "user_interrupt" }); expect(e.filter((x) => x.type === "started")).toHaveLength(1); } finally { client.close(); server.stop(); } });
  test("shutdown child 由 Runner 留唯一 unknown outcome", async () => { const { data, server, client } = await fixture(); await client.request("submit", body("shutdown", "LONG", "shutdown-session")); await Bun.sleep(30); await server.shutdown(20); const e = new RunnerEventJournal(data).readStrict().filter((x) => x.commandId === "shutdown"); expect(e.filter((x) => ["completed", "failed", "interrupted", "unknown-outcome"].includes(x.type))).toHaveLength(1); expect(e.at(-1)?.type).toBe("unknown-outcome"); client.close(); });
  test("fake CLI 非 test 双门拒绝", async () => { const p = Bun.spawn(cmd, { env: { ...process.env, NODE_ENV: "production" }, stderr: "pipe", stdout: "ignore" }); expect(await p.exited).not.toBe(0); expect(await new Response(p.stderr).text()).toContain("test 双门"); });
  test("单坏行可跳过且跨 chunk 半行可恢复", async () => { const { server, client } = await fixture(); try { for (const [id, value] of [["one-bad", "ONE_BAD"], ["chunked", "CHUNKED"]]) { await client.request("submit", body(id, value)); expect((await terminal(client, id)).at(-1)?.type).toBe("completed"); } } finally { client.close(); server.stop(); } });
  test("Provider import boundary 不允许反向依赖 Kernel/产品域", async () => { const glob = new Bun.Glob("**/*.ts"), forbidden = /(actions|notify|dispatch|repo-panel|flight-record|lark|workbench|sessions\/repository|runs\/repository)\.ts/; for await (const file of glob.scan({ cwd: import.meta.dir })) { const source = await Bun.file(join(import.meta.dir, file)).text(); expect(source.match(/from\s+["']([^"']+)["']/g)?.some((line) => forbidden.test(line))).not.toBe(true); } });
  test("正文 option 注入被 -- 隔离，空正文拒绝", async () => { const { data, server, client } = await fixture(); try { const dangerous = "--dangerously-bypass-approvals-and-sandbox", b = body("literal", dangerous); await client.request("submit", b); const values = JSON.stringify(payloads(data, await terminal(client, "literal"))); expect(values).toContain(`reply:${dangerous}`); expect(values).toContain("access:workspace"); const empty = body("empty", ""); await client.request("submit", empty); expect((await terminal(client, "empty")).at(-1)?.reason).toBe("provider_input_invalid"); } finally { client.close(); server.stop(); } });
  // 移植自 oss-sync 6fd5596：没装 CLI 时明确标成 skipped，仍保留桩 Provider 的契约覆盖。
  const realCodex = Bun.which("codex");
  (realCodex ? test : test.skip)("本机 Codex 真实 clap 离线解析 initial 与 resume 父 options", async () => {
    const home = mkdtempSync(join(tmpdir(), "ownward-codex-offline-")); roots.push(home);
    const env = { ...process.env, CODEX_HOME: home };
    const flag = await codexEffortFlag([realCodex!], env, home);
    for (const ref of [undefined, NATIVE]) {
      const generated = buildCodexArgs([realCodex!], { ...opts, model: undefined, extraDirs: ["/tmp"] }, "probe", [], ref, [], false, flag);
      const argv = [...generated.slice(0, generated.indexOf("--")), "--help"];
      const p = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe", env });
      const [help, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
      expect(code).toBe(0);
      expect(stderr).not.toContain("deprecated");
      if (!ref) expect(flag).toBe(help.includes("--effort <LEVEL>") ? "--effort" : "--config");
    }
  });
  (realCodex ? test : test.skip)("本机 Codex 严格校验 noShell + Ownward MCP 预批配置键", async () => {
    const codexHome = mkdtempSync(join(tmpdir(), "ownward-codex-strict-"));
    roots.push(codexHome);
    const mcpArgs = codexAgentToolArgs("http://127.0.0.1:4517/mcp/agent", { toolTimeoutMs: 120_000 });
    const generated = buildCodexArgs([realCodex!], { ...opts, access: "full-access", model: undefined, extraDirs: ["/tmp"] }, "probe", [], undefined, mcpArgs, true);
    const configFlags: string[] = [];
    for (let i = 0; i < generated.length - 1; i++) {
      if (generated[i] === "--config") configFlags.push("-c", generated[i + 1]!);
    }
    const p = Bun.spawn([realCodex!, "app-server", "--strict-config", "--print-startup-config", ...configFlags], {
      stdout: "pipe", stderr: "pipe", env: { ...process.env, CODEX_HOME: codexHome },
    });
    expect(await p.exited).toBe(0);
  });
  // 锁冲突 ≠ 会话找不到：前者要释放持有者，后者要新开会话。两者混淆会把用户引向完全错误的动作。
  test("thread 锁冲突落 lock_conflict，不再被裸 resume 正则误判成 resume_not_found", async () => {
    const { data, server, client } = await fixture();
    try {
      await client.request("submit", body("locked", "LOCK_CONFLICT"));
      const events = await terminal(client, "locked"), values = payloads(data, events);
      expect(values[0]).toMatchObject({ category: "lock_conflict" });
      expect(values[0].tail).toContain("already has an active writer");
      expect(events.at(-1)).toMatchObject({ type: "failed", reason: "provider_exit" });
    } finally { client.close(); server.stop(); }
  });
  test("Codex 的认证 stderr 保留为诊断，只有失败轮次才打开熔断", async () => {
    const { data, server, client, breaker } = await fixture({}, true);
    try {
      await client.request("submit", body("stderr-success", "AUTH_STDERR_COMPLETED"));
      const success = await terminal(client, "stderr-success");
      expect(success.at(-1)?.type).toBe("completed");
      expect(payloads(data, success)).toContainEqual(expect.objectContaining({ category: "auth_expired", source: "stderr" }));
      expect(breaker.incident("runner")).toBeNull();

      expect((await client.request("submit", body("stderr-failed", "STDERR_ONLY"))).kind).toBe("accepted");
      expect((await terminal(client, "stderr-failed")).at(-1)?.type).toBe("failed");
      expect(breaker.incident("runner")).toMatchObject({ status: "paused", reason: "登录认证失效", commandId: "stderr-failed" });
    } finally { client.close(); server.stop(); }
  });
  test("Codex JSON 错误只带 HTTP 429 消息也会进入退避，优先于 stderr 诊断", async () => {
    const { data, server, client, breaker } = await fixture({}, true);
    try {
      await client.request("submit", body("http-429", "RATE_LIMIT_ERROR"));
      const events = await terminal(client, "http-429"), values = payloads(data, events);
      expect(events.at(-1)?.type).toBe("failed");
      expect(values).toContainEqual({ category: "api_error", message: "unexpected status 429" });
      expect(values).toContainEqual(expect.objectContaining({ category: "auth_expired", source: "stderr" }));
      expect(breaker.globalPause()).toBeNull();
      expect(breaker.incident("runner")).toMatchObject({ status: "wait", reason: "请求频率受限", commandId: "http-429" });
      expect(breaker.state().runner.attempts).toBe(1);
    } finally { client.close(); server.stop(); }
  });
  test("stderr-only 在 terminal 前落 bounded 分类 notice，快照只发正前缀 suffix", async () => { const { data, server, client } = await fixture({ stderrRingBytes: 32 }); try { await client.request("submit", body("stderr-only", "STDERR_ONLY")); const events = await terminal(client, "stderr-only"), values = payloads(data, events); expect(events.map((e) => e.type)).toEqual(["dispatching", "provider-notice", "failed"]); expect(values[0]).toMatchObject({ category: "auth_expired" }); expect(values[0].tail.length).toBeLessThanOrEqual(32); await client.request("submit", body("snapshot", "hello")); const snapshot = await terminal(client, "snapshot"), deltas = payloads(data, snapshot.filter((e) => e.type === "delta")); expect(deltas).toEqual([{ role: "assistant", text: "tial" }]); } finally { client.close(); server.stop(); } });
  test("Codex 新版 stdin 提示不产生 notice，子进程读到 EOF 且 argv 正文完整", async () => {
    const { data, server, client } = await fixture({ idleTimeoutMs: 3000 });
    try {
      const prompt = "STDIN_HINT\n多行正文\n--末尾";
      await client.request("submit", body("stdin-hint", prompt));
      const events = await terminal(client, "stdin-hint");
      expect(events.at(-1)?.type).toBe("completed");
      expect(events.filter((e) => e.type === "provider-notice")).toHaveLength(0);
      expect(payloads(data, events).find((p) => p.role === "assistant" && p.text.startsWith("reply:"))?.text).toStartWith(`reply:${prompt}|args:`);
    } finally { client.close(); server.stop(); }
  });
  // 2026-10-17 实撞：stdin 提示被当成 stderr notice，本轮被外部 SIGTERM 时它成了唯一的「解释」，真正的退出码没人看见
  test("真 codex 的启动噪音：stdin 提示不成 notice，配置警告如实透出为 provider_warning，中途被杀报 provider_exit + 退出码", async () => {
    const { data, server, client } = await fixture(); try {
      await client.request("submit", body("warn-ok", "CONFIG_WARNING")); const ok = await terminal(client, "warn-ok"), okNotices = payloads(data, ok.filter((e) => e.type === "provider-notice"));
      expect(ok.at(-1)?.type).toBe("completed");
      expect(okNotices.map((v) => v.category)).toEqual(["provider_warning", "provider_warning"]);   // adapter 照实上报，同条去重是投影层的事
      expect(JSON.stringify(okNotices)).not.toContain("Reading additional input");
      await client.request("submit", body("warn-die", "CONFIG_WARNING_DIE")); const died = await terminal(client, "warn-die");
      expect(died.at(-1)).toMatchObject({ type: "failed", reason: "provider_exit", exitCode: 143 });
      expect(payloads(data, died.filter((e) => e.type === "provider-notice")).map((v) => v.category)).toEqual(["provider_warning", "provider_warning"]);
    } finally { client.close(); server.stop(); }
  });
  test("idle watchdog 回收独立进程组 descendants，原 turn 显式 provider_no_progress", async () => { const { data, server, client } = await fixture({ idleTimeoutMs: 300, interruptGraceMs: 20 }); try { await client.request("submit", body("child-hang", "CHILD_HANG")); let child = 0; for (const end = Date.now() + 6_000; Date.now() < end && !child;) { const e = (await client.queryCommand("child-hang")).body.events as any[]; const raw = JSON.stringify(payloads(data, e)); child = Number(/child:(\d+)/.exec(raw)?.[1] || 0); await Bun.sleep(5); } expect(child).toBeGreaterThan(0); expect((await terminal(client, "child-hang")).at(-1)).toMatchObject({ type: "failed", reason: "provider_no_progress" }); for (const end = Date.now() + 6_000; Date.now() < end;) { try { process.kill(child, 0); } catch { break; } await Bun.sleep(10); } expect(() => process.kill(child, 0)).toThrow(); } finally { client.close(); server.stop(); } });
  test("crash 遗留的图片物化副本进入 runner audit temporary", () => { const data = mkdtempSync(join(tmpdir(), "ownward-codex-audit-")); roots.push(data); const dir = join(data, "runner", "tmp", "codex-crashed"); mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, "0.png"), "secret"); expect(auditRunnerBlobs(data).temporary).toEqual(expect.arrayContaining(["tmp/codex-crashed", "tmp/codex-crashed/0.png"])); });
  test("已有 Session 的 resume/recovery 三元组任一漂移都 fail closed", async () => { const { server, client } = await fixture(); try { await client.request("submit", body("identity", "one", "identity-session")); await terminal(client, "identity"); for (const [id, kind, input] of [["bad-ref", "resume-run", { text: "x", images: [], cwd: tmpdir(), options: opts, nativeRef: OTHER_NATIVE }], ["bad-options", "send-input", { text: "x", images: [], cwd: tmpdir(), options: { ...opts, access: "full-access" }, nativeRef: NATIVE }], ["flag-ref", "resume-run", { text: "x", images: [], cwd: tmpdir(), options: opts, nativeRef: "--last" }]] as const) { await client.request("submit", { commandId: id, kind, runId: `r-${id}`, sessionId: "identity-session", providerId: "codex", input: JSON.stringify(input) }); expect((await terminal(client, id)).at(-1)?.reason).toBe("provider_input_invalid"); } await client.request("submit", { commandId: "still-valid", kind: "send-input", runId: "r-still-valid", sessionId: "identity-session", providerId: "codex", input: JSON.stringify({ text: "still here", images: [] }) }); expect((await terminal(client, "still-valid")).at(-1)?.type).toBe("completed"); } finally { client.close(); server.stop(); } });
  test("Runner ping 暴露结构化 Provider metrics", async () => { const { server, client } = await fixture(); try { await client.request("submit", body("metrics", "one")); await terminal(client, "metrics"); const pong = await client.request("ping", {}); expect((pong.body.providerMetrics as any).codex).toMatchObject({ invalidLines: 0, activeSessions: 0 }); } finally { client.close(); server.stop(); } });
  test("Codex tools::router 拒单时间戳 .429671Z 不触发限流，独立限流和真正失败照实回报", async () => {
    const { data, server, client } = await fixture();
    try {
      await client.request("submit", body("tool-rej-ok", "TOOL_REJECTED_STDERR_COMPLETED"));
      const ok = await terminal(client, "tool-rej-ok");
      expect(ok.slice(-3).map(e => e.type)).toEqual(["message-completed", "usage", "completed"]);
      expect(ok.filter((e) => e.type === "provider-notice")).toHaveLength(0);

      await client.request("submit", body("tool-rej-long", "TOOL_REJECTED_STDERR_LONG"));
      const long = await terminal(client, "tool-rej-long");
      expect(long.at(-1)?.type).toBe("completed");
      expect(payloads(data, long.filter(e => e.type === "provider-notice"))).toEqual([
        { category: "provider_warning", source: "stderr", message: "elapsed=429 ms" },
      ]);

      await client.request("submit", body("tool-rej-limit", "TOOL_REJECTED_STDERR_LIMIT"));
      const limit = await terminal(client, "tool-rej-limit");
      expect(limit.slice(-4).map(e => e.type)).toEqual(["message-completed", "usage", "provider-notice", "completed"]);
      expect(payloads(data, limit.filter(e => e.type === "provider-notice"))).toEqual([
        expect.objectContaining({ category: "rate_limited", message: "HTTP 429 Too Many Requests\n" }),
      ]);

      await client.request("submit", body("misc-stderr-ok", "MISC_STDERR_COMPLETED"));
      const misc = await terminal(client, "misc-stderr-ok");
      expect(misc.at(-1)?.type).toBe("completed");
      const miscNotices = payloads(data, misc.filter((e) => e.type === "provider-notice"));
      expect(miscNotices).toEqual([expect.objectContaining({ category: "provider_warning", source: "stderr", message: "custom diagnostic warning from codex" })]);

      await client.request("submit", body("tool-rej-fail", "TOOL_REJECTED_STDERR_FAILED"));
      const fail = await terminal(client, "tool-rej-fail");
      expect(fail.at(-1)?.type).toBe("failed");
      const failNotices = payloads(data, fail.filter((e) => e.type === "provider-notice"));
      expect(failNotices).toContainEqual(expect.objectContaining({ category: "stderr", source: "stderr" }));
      expect(JSON.stringify(failNotices)).toContain("codex_core::tools::router");
    } finally { client.close(); server.stop(); }
  });
  test("目录刷新超时原文留在 journal，时间戳 429 不触发限流，真实认证及失败照常报告", async () => {
    const { data, server, client } = await fixture();
    try {
      for (const kind of ["OK", "AUTH", "FAILED"]) {
        const id = "refresh-" + kind;
        await client.request("submit", body(id, "MODEL_REFRESH_" + kind));
        const events = await terminal(client, id);
        const notices = payloads(data, events.filter(e => e.type === "provider-notice"));
        expect(events.at(-1).type).toBe(kind === "FAILED" ? "failed" : "completed");
        expect(notices[0].category).toBe(kind === "OK" ? "provider_warning" : kind === "AUTH" ? "auth_expired" : "stderr");
        expect(notices[0].tail ?? notices[0].message).toContain("codex_models_manager::manager: failed to refresh available models: request timed out");
        if (kind === "AUTH") expect(notices[0].message.trim()).toBe("Credentials have expired");
        if (kind === "FAILED") expect(notices[1]).toMatchObject({ category: "api_error", error: { message: "real failure" } });
      }
    } finally { client.close(); server.stop(); }
  });
  test("turn.failed 与 stderr 零间隔并发到达时仍先排空 stderr 诊断再发 terminal", async () => {
    const { data, server, client } = await fixture();
    try {
      await client.request("submit", body("stderr-race", "STDERR_RACE_FAILED"));
      const events = await terminal(client, "stderr-race"), values = payloads(data, events);
      expect(events.at(-1)?.type).toBe("failed");
      expect(values).toContainEqual(expect.objectContaining({ category: "auth_expired", source: "stderr", tail: "Credentials have expired: race without sleep\n" }));
    } finally { client.close(); server.stop(); }
  });
});
