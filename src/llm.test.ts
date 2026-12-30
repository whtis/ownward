import { probeInstalledClis } from "./config/cli-probe.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { isFailoverEligible, llmJson, parseJson, providerError, queryProviderJson, repairJsonLossless, reportFailover, runWithFailover, safeProviderReason } from "./llm.ts";
import { cfg } from "./util.ts";

/** 生产原话（daemon.log，2026-10-20 起 38 次，旧正则一次没认出来、0 次切到 codex） */
const PROD_5H_LIMIT = "You've hit your 5-hour limit · resets 8:20am (America/Los_Angeles)";

describe("background LLM failover", () => {
  test("Claude quota exhaustion falls back to Codex and reports once", async () => {
    const calls: string[] = [], reports: string[] = [];
    const value = await runWithFailover("claude", "codex", async (engine) => {
      calls.push(engine);
      return engine === "claude" ? { value: null, error: "weekly usage limit reached" } : { value: { title: "ok" } };
    }, async (state) => { reports.push(state); });
    expect(value).toEqual({ title: "ok" });
    expect(calls).toEqual(["claude", "codex"]);
    expect(reports).toEqual(["fallback"]);
  });

  test("does not hide malformed output behind provider failover", async () => {
    const calls: string[] = [];
    expect(await runWithFailover("claude", "codex", async (engine) => {
      calls.push(engine); return { value: null, error: "response was not JSON" };
    }, async () => {})).toBeNull();
    expect(calls).toEqual(["claude"]);
  });

  test("recognizes provider availability failures", () => {
    for (const error of ["rate limit 429", "authentication expired", "service unavailable", "quota exceeded", "You've hit your limit · resets tomorrow", "You've hit your weekly limit · resets Aug 26 at 10pm (Asia/Shanghai)", "Please run /login",
      PROD_5H_LIMIT, "You've hit your daily limit", "You've reached your monthly limit · resets Dec 1", "You've hit your 12-hour limit", "Claude usage limit reached"]) expect(isFailoverEligible(error)).toBe(true);
    expect(isFailoverEligible("invalid JSON response")).toBe(false);
  });

  test("observer and state failures never discard a valid result", async () => {
    const primary = await runWithFailover("claude", "codex", async () => ({ value: { ok: "primary" } }), undefined, () => { throw new Error("disk full"); });
    const fallback = await runWithFailover("claude", "codex", async (engine) => engine === "claude"
      ? { value: null, error: "quota exceeded" } : { value: { ok: "fallback" } }, async () => { throw new Error("notify down"); });
    expect(primary).toEqual({ ok: "primary" });
    expect(fallback).toEqual({ ok: "fallback" });
  });

  test("real failover reporter tolerates storage and notification failures", async () => {
    const value = await runWithFailover("claude", "codex", async (engine) => engine === "claude"
      ? { value: null, error: "quota exceeded" } : { value: { ok: true } },
    (state, primary, fallback, error) => reportFailover(state, primary, fallback, error, {
      update: () => { throw new Error("state read-only"); },
      send: async () => { throw new Error("feed read-only"); },
    }));
    expect(value).toEqual({ ok: true });
  });

  test("alternating fallback and failed states share a cooldown", async () => {
    let stored: any = {}, sends = 0, now = Date.parse("2026-08-25T00:00:00Z");
    const update = (mutate: (s: any) => void) => { mutate(stored); };
    const send = async () => { sends++; return true; };
    await reportFailover("fallback", "claude", "codex", "quota exceeded SECRET", { update, send, now: () => now });
    now += 60_000;
    await reportFailover("failed", "claude", "codex", "quota exceeded DIFFERENT_SECRET", { update, send, now: () => now });
    now += 6 * 3600_000;
    await reportFailover("fallback", "claude", "codex", "quota exceeded", { update, send, now: () => now });
    expect(sends).toBe(2);
    expect(stored.llmFailoverNotice.state).toBe("fallback");
  });

  test("primary recovery clears active notice but preserves cooldown across flapping", async () => {
    let stored: any = {}, sends = 0, now = Date.parse("2026-08-25T00:00:00Z");
    const update = (mutate: (s: any) => void) => mutate(stored);
    const reporter = (state: "fallback" | "failed", primary: any, fallback: any, error: string) => reportFailover(state, primary, fallback, error, { update, send: async () => { sends++; return true; }, now: () => now });
    const failThenFallback = () => runWithFailover("claude", "codex", async (engine) => engine === "claude" ? { value: null, error: "quota exceeded" } : { value: { ok: true } }, reporter, () => { delete stored.llmFailoverNotice; });
    const success = () => runWithFailover("claude", "codex", async () => ({ value: { ok: true } }), reporter, () => { delete stored.llmFailoverNotice; });
    await failThenFallback(); await success(); now += 60_000; await failThenFallback(); await success();
    expect(sends).toBe(1);
    expect(stored.llmFailoverNotice).toBeUndefined();
    expect(stored.llmFailoverLastNotifiedAt).toBeTruthy();
  });

  test("user-visible state and notification contain only classified reasons", async () => {
    let stored: any, text = "";
    await reportFailover("fallback", "claude", "codex", "quota exceeded token=SUPER_SECRET path=/private/x", {
      update: (mutate) => { const state: any = {}; mutate(state); stored = state.llmFailoverNotice; },
      send: async (message) => { text = message; return true; },
      now: () => 1_800_000_000_000,
    });
    expect(safeProviderReason("quota exceeded token=secret")).toBe("额度已耗尽");
    expect(safeProviderReason("You've hit your weekly limit · resets Aug 26 at 10pm (Asia/Shanghai)")).toBe("额度已耗尽");
    expect(safeProviderReason(PROD_5H_LIMIT)).toBe("额度已耗尽");
    expect(safeProviderReason("You've reached your daily limit")).toBe("额度已耗尽");
    expect(safeProviderReason("hit the rate limit, retry later")).toBe("请求频率受限");
    expect(safeProviderReason("reached the requests-per-minute limit")).toBe("请求频率受限");
    expect(isFailoverEligible("reached the requests-per-minute limit")).toBe(true);
    expect(JSON.stringify(stored) + text).not.toContain("SUPER_SECRET");
    expect(text).toContain("额度已耗尽");
  });
});

test("codebuddy 可以当备用引擎：失败判定与降级路由都认它", async () => {
  // codex 订阅没了之后 codebuddy 要能接班——这里钉的是「引擎名被路由认得」，
  // 不是 CLI 真跑得起来（那是 provider canary 的事）。
  const seen: string[] = [];
  const value = await runWithFailover("claude", "codebuddy", async (engine) => {
    seen.push(engine);
    return engine === "claude" ? { value: null, error: "usage limit reached" } : { value: { ok: engine } };
  }, async () => {});
  expect(seen).toEqual(["claude", "codebuddy"]);
  expect(value).toEqual({ ok: "codebuddy" });
});

test("codebuddy 作主引擎时同样能降级回 claude", async () => {
  const seen: string[] = [];
  const value = await runWithFailover("codebuddy", "claude", async (engine) => {
    seen.push(engine);
    return engine === "codebuddy" ? { value: null, error: "401 unauthorized" } : { value: { ok: engine } };
  }, async () => {});
  expect(seen).toEqual(["codebuddy", "claude"]);
  expect(value).toEqual({ ok: "claude" });
});

test("不是额度的 limit 不降级、也不报「额度已耗尽」", () => {
  for (const error of ["reached the maximum context limit", "hit the output token limit", "reached the max turns limit", "reached the file size limit", "hit the recursion limit"]) {
    expect(isFailoverEligible(error)).toBe(false);
    expect(safeProviderReason(error)).not.toBe("额度已耗尽");
  }
  expect(safeProviderReason("reached the requests-per-minute limit")).not.toBe("额度已耗尽");
  expect(safeProviderReason("You've hit your session limit")).toBe("额度已耗尽");
  expect(safeProviderReason("You've reached your 5-hour usage limit")).toBe("额度已耗尽");
});

test("providerError 同时带 stdout 与 stderr：stderr 有无关警告时限额原话不丢", () => {
  const error = providerError({ code: 1, stdout: PROD_5H_LIMIT + "\n", stderr: "Warning: something unrelated\n" });
  expect(error).toContain(PROD_5H_LIMIT);
  expect(isFailoverEligible(error)).toBe(true);
  expect(providerError({ code: 124, stdout: "", stderr: "" })).toBe("timed out");
});

describe("llmJson：claude -p 撞 5 小时限额 → 切 codex 并通知", () => {
  let restore = () => {};
  afterEach(() => { restore(); restore = () => {}; });

  async function runScenario(stream: { stdout?: string; stderr?: string }) {
    const dir = mkdtempSync(join(tmpdir(), "ownward-llm-failover-"));
    const fakeClaude = join(dir, "claude"), fakeCodex = join(dir, "codex"), codexCalls = join(dir, "codex-calls.jsonl"), claudeCalls = join(dir, "claude-calls.jsonl");
    // claude 用 fake-claude.ts 的 -p 失败模式；codex 写一个最小桩：把 JSON 写进 --output-last-message 指定的文件
    writeFileSync(fakeClaude, `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dir, "providers/claude-code/testing/fake-claude.ts")}" "$@"\n`); chmodSync(fakeClaude, 0o755);
    writeFileSync(fakeCodex, `#!${process.execPath}\nimport {appendFileSync,writeFileSync} from "fs";const a=process.argv.slice(2);if(a.join(" ")==="exec --help"){console.log("  -c, --config <key=value>");process.exit(0);}appendFileSync(${JSON.stringify(codexCalls)},JSON.stringify(a)+"\\n");writeFileSync(a[a.indexOf("--output-last-message")+1],JSON.stringify({title:"from-codex"}));\n`); chmodSync(fakeCodex, 0o755);
    const saved = { llm: structuredClone(cfg.llm), env: { ...process.env } };
    cfg.llm = { ...cfg.llm, engine: "claude", claudeBin: fakeClaude, codexBin: fakeCodex };
    cfg.llm.fallbackEngine = "codex"; delete cfg.llm.codexModel;
    Object.assign(process.env, { OWNWARD_CLAUDE_FAKE: "1", FAKE_CLAUDE_PRINT_EXIT: "1", FAKE_CLAUDE_PRINT_STDOUT: stream.stdout ?? "", FAKE_CLAUDE_PRINT_STDERR: stream.stderr ?? "", FAKE_CLAUDE_PRINT_RECORD: claudeCalls });
    const logs: string[] = [], origLog = console.log;
    console.log = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
    restore = () => {
      console.log = origLog; cfg.llm = saved.llm;
      for (const k of ["OWNWARD_CLAUDE_FAKE", "FAKE_CLAUDE_PRINT_EXIT", "FAKE_CLAUDE_PRINT_STDOUT", "FAKE_CLAUDE_PRINT_STDERR", "FAKE_CLAUDE_PRINT_RECORD"]) { if (saved.env[k] === undefined) delete process.env[k]; else process.env[k] = saved.env[k]; }
      rmSync(dir, { recursive: true, force: true });
    };
    const state: any = {}, sent: { text: string; opts: any }[] = [];
    const value = await llmJson("triage this", { timeoutMs: 20_000, failoverDeps: {
      update: (mutate) => mutate(state),
      send: async (text, opts) => { sent.push({ text, opts }); return true; },
      now: () => Date.parse("2026-11-04T15:00:00Z"),
    } });
    const read = (f: string) => { try { return readFileSync(f, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
    return { value, state, sent, logs, claude: read(claudeCalls), codex: read(codexCalls) };
  }

  test("限额原话在 stdout：codex 被调用、写 llmFailoverNotice、走 notify、日志一行 failover", async () => {
    const r = await runScenario({ stdout: PROD_5H_LIMIT + "\n" });
    expect(r.claude).toHaveLength(1);
    expect(r.codex).toHaveLength(1);
    expect(r.codex[0]).toContain('model_reasoning_effort="medium"');
    expect(r.codex[0]).not.toContain("--effort");
    expect(r.value).toEqual({ title: "from-codex" });
    expect(r.state.llmFailoverNotice).toMatchObject({ state: "fallback", primary: "claude", fallback: "codex", detail: "额度已耗尽" });
    expect(r.state.llmFailoverLastNotifiedAt).toBe("2026-11-04T15:00:00.000Z");
    expect(r.sent).toHaveLength(1);
    expect(r.sent[0].text).toContain("从 claude 切换到 codex");
    expect(r.sent[0].text).toContain("额度已耗尽");
    expect(r.logs.some((l) => l.includes(`claude -p failed (1): ${PROD_5H_LIMIT}`))).toBe(true);
    expect(r.logs.some((l) => l.includes("llm failover: claude → codex（额度已耗尽）"))).toBe(true);
  });

  test("stdout 是原话、stderr 有无关警告：同样切换", async () => {
    const r = await runScenario({ stdout: PROD_5H_LIMIT, stderr: "(node:1) Warning: unrelated deprecation\n" });
    expect(r.codex).toHaveLength(1);
    expect(r.value).toEqual({ title: "from-codex" });
  });

  test("冷却期内第二次切换：notice 更新但不重复推送", async () => {
    let stored: any = {}, sends = 0, now = Date.parse("2026-11-04T15:00:00Z");
    const deps = { update: (m: (s: any) => void) => m(stored), send: async () => { sends++; return true; }, now: () => now };
    await reportFailover("fallback", "claude", "codex", PROD_5H_LIMIT, deps);
    now += 3600_000;
    await reportFailover("fallback", "claude", "codex", PROD_5H_LIMIT, deps);
    expect(sends).toBe(1);
    expect(stored.llmFailoverNotice.at).toBe(new Date(now).toISOString());
  });
});

test("简化模式的单次模型和深度传到实际 CLI 参数", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ownward-turn-engine-"));
  const bin = join(dir, "model"), previousLlm = cfg.llm, previousAgy = cfg.providers.agy;
  writeFileSync(bin, `#!${process.execPath}
const args = process.argv.slice(2);
if (args.join(" ") === "exec --help") { console.log("      --effort <LEVEL>"); process.exit(0); }
const output = JSON.stringify({ args });
const i = args.indexOf("--output-last-message");
if (i >= 0) await Bun.write(args[i + 1], output);
else console.log(output);
`, { mode: 0o755 });
  try {
    cfg.llm = { ...previousLlm, claudeBin: bin, codexBin: bin, codebuddyBin: bin };
    cfg.providers.agy = { ...previousAgy, command: [bin] };
    for (const provider of ["claude", "codebuddy", "codex", "agy"] as const) {
      const result = await queryProviderJson(provider, "reply with JSON", { model: "selected-model", effort: "low" });
      const args: string[] = result.value.args;
      expect(args[args.indexOf(provider === "codex" ? "-m" : "--model") + 1]).toBe("selected-model");
      expect(args[args.indexOf("--effort") + 1]).toBe("low");
      expect(args.join(" ")).not.toContain("model_reasoning_effort");
    }
    const defaults = await queryProviderJson("codex", "reply with JSON", {});
    expect(defaults.value.args[defaults.value.args.indexOf("--effort") + 1]).toBe("medium");
  } finally { cfg.llm = previousLlm; cfg.providers.agy = previousAgy; rmSync(dir, { recursive: true, force: true }); }
});

test("Antigravity 后台调用与安装探测使用同一优先级，内置命令不覆盖后台路径", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ownward-agy-background-"));
  const bin = join(dir, "agy-local"), previousLlm = cfg.llm, previousAgy = cfg.providers.agy;
  writeFileSync(bin, `#!${process.execPath}
console.log(JSON.stringify({ mode: process.argv[2] }));
`, { mode: 0o755 });
  try {
    for (const [command, agyBin] of [["agy", bin], [bin, join(dir, "missing")]]) {
      cfg.llm = { ...previousLlm, agyBin };
      cfg.providers.agy = { ...previousAgy, command: [command] };
      expect(probeInstalledClis({ config: cfg }).agy.bin).toBe(bin);
      expect((await queryProviderJson("agy", "reply with JSON", {})).value).toEqual({ mode: "-p" });
    }
  } finally { cfg.llm = previousLlm; cfg.providers.agy = previousAgy; rmSync(dir, { recursive: true, force: true }); }
});

test("llmJson 对非 Claude 主引擎也透传 opts.model，但自动换 CLI 时绝不把旧引擎型号传给另一家", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ownward-llm-model-owner-"));
  const bin = join(dir, "echo-cli");
  const missingBin = join(dir, "missing-claude");
  const previousLlm = structuredClone(cfg.llm);
  const previousProviders = structuredClone(cfg.providers);
  const previousActive = structuredClone(cfg.activeEngine);
  const previousDispatch = structuredClone(cfg.dispatch);
  writeFileSync(bin, `#!${process.execPath}
const args = process.argv.slice(2);
if (args.join(" ") === "exec --help") { console.log("      --effort <LEVEL>"); process.exit(0); }
const output = JSON.stringify({ args });
const i = args.indexOf("--output-last-message");
if (i >= 0) await Bun.write(args[i + 1], output);
else console.log(output);
`, { mode: 0o755 });
  try {
    // 钉死全部 provider 命令与默认引擎，避免主/dev 检出的本机 config.json（如 claude-magpie）污染探针
    cfg.activeEngine = { provider: "", model: "", effort: "" };
    cfg.dispatch = { ...previousDispatch, defaults: { ...previousDispatch?.defaults, provider: "", model: "", effort: "" } };
    cfg.providers = {
      ...previousProviders,
      "claude-code": { ...previousProviders?.["claude-code"], command: [missingBin] },
      codex: { ...previousProviders?.codex, command: [bin] },
      agy: { ...previousProviders?.agy, command: [bin] },
      codebuddy: { ...previousProviders?.codebuddy, enabled: false, command: [missingBin] },
      pi: { ...previousProviders?.pi, enabled: false, command: [missingBin] },
    };

    // 1. llm.engine=codex 时，opts.model（如 roleMatchModel）应传给 codex -m
    cfg.llm = { ...previousLlm, engine: "codex", claudeBin: missingBin, codexBin: bin, codexModel: "gpt-5.6-sol" };
    const codexRes = await llmJson("match role", { quiet: true, timeoutMs: 10_000, model: "gpt-5.6-luna" });
    expect(codexRes?.args).toContain("-m");
    expect(codexRes?.args[codexRes.args.indexOf("-m") + 1]).toBe("gpt-5.6-luna");

    // 2. llm.engine=agy 时，opts.model 应传给 agy --model
    cfg.providers.codex = { ...cfg.providers.codex, command: [missingBin] };
    cfg.llm = { ...previousLlm, engine: "agy", claudeBin: missingBin, codexBin: missingBin, agyModel: "gemini-4-carbon" };
    const agyRes = await llmJson("match role", { quiet: true, timeoutMs: 10_000, model: "gemini-4-neon" });
    expect(agyRes?.args).toContain("--model");
    expect(agyRes?.args[agyRes.args.indexOf("--model") + 1]).toBe("gemini-4-neon");

    // 3. llm.engine=claude 但本机没装 claude 与 agy → 自动回退到 codex 时，不把给 claude 配的 haiku 传给 codex
    cfg.providers.agy = { ...cfg.providers.agy, command: [missingBin] };
    cfg.providers.codex = { ...cfg.providers.codex, command: [bin] };
    cfg.llm = { ...previousLlm, engine: "claude", claudeBin: missingBin, codexBin: bin, codexModel: "gpt-5.6-sol" };
    const fallbackRes = await llmJson("match role", { quiet: true, timeoutMs: 10_000, model: "haiku" });
    expect(fallbackRes?.args).not.toContain("haiku");
    expect(fallbackRes?.args[fallbackRes.args.indexOf("-m") + 1]).toBe("gpt-5.6-sol");
  } finally {
    cfg.llm = previousLlm;
    cfg.providers = previousProviders;
    cfg.activeEngine = previousActive;
    cfg.dispatch = previousDispatch;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("llmJson 解析：只做无损修复，截断输出一律 null", () => {
  const quiet = <T>(fn: () => T) => { const orig = console.log, lines: string[] = []; console.log = (...a: unknown[]) => { lines.push(a.map(String).join(" ")); }; try { return { value: fn(), lines }; } finally { console.log = orig; } };

  test("被截断的数组（生产 \"Expected ']'\" 的形状）：不补括号，返回 null 并记原文前 200 字", () => {
    const truncated = '{"summary":"两条提醒","items":[{"title":"PR 待 review","level":"act"},{"title":"日历冲突","level":"fyi"}';
    expect(() => JSON.parse(truncated.slice(0, truncated.lastIndexOf("}") + 1))).toThrow();
    const r = quiet(() => parseJson(truncated));
    expect(r.value).toBeNull();
    const line = r.lines.find((l) => l.includes("llm JSON parse error"))!;
    expect(line).toContain("原文前 200 字");
    expect(line).toContain('{\\"summary\\":');
  });

  test("丢了数据的输出不能被拼成完整结果（下游 triage 靠 null 重排队）", () => {
    for (const bad of [
      '{"summary":"long text tr',
      '{"notifications":[{"text":"x"},{"text":"y',
      '{"score": 8',
      '{"n":[1,2,3',
      '{"items":["a","b","半截的',
      '{"a":1,"b":',
      '{"a":1}\n{"log":[1]}',
      '[{"a":1},{"b":2}]',
      '{"a":[1,2}',
    ]) expect(quiet(() => parseJson(bad)).value).toBeNull();
  });

  test("无损修复：悬空逗号、闭合后的说明文字", () => {
    const r = quiet(() => parseJson('{"items":[1,2,],"ok":true,}'));
    expect(r.value).toEqual({ items: [1, 2], ok: true });
    expect(r.lines.some((l) => l.includes("llm JSON repaired"))).toBe(true);
    expect(quiet(() => parseJson('{"a":[1,],} 以上是结果')).value).toEqual({ a: [1] });
    expect(quiet(() => parseJson('{"t":"含 , ] 的字符串",}')).value).toEqual({ t: "含 , ] 的字符串" });
    expect(repairJsonLossless('{"a":1}')).toBe('{"a":1}');
    expect(repairJsonLossless('{"a":1')).toBeNull();
  });
});

describe("备用引擎缺省", () => {
  test("没配：默认不隐式跨引擎降级；off / false 关闭；显式配置照用", async () => {
    const { fallbackEngineOf } = await import("./llm.ts");
    expect(fallbackEngineOf("claude", undefined)).toBeNull();
    expect(fallbackEngineOf("codex", undefined)).toBeNull();
    expect(fallbackEngineOf("claude", "off")).toBeNull();
    expect(fallbackEngineOf("claude", false)).toBeNull();
    expect(fallbackEngineOf("claude", "codex")).toBe("codex");
  });
});
