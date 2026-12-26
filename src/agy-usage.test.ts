import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgyUsageReader, parseAgyUsage } from "./agy-usage.ts";

const now = Date.parse("2026-12-26T05:00:00Z");
const enabled = { enabled: true };
const output = (stdout: string, stderr = "", code = 0) => ({ stdout, stderr, code });
const ok = (groups: unknown[]) => output(JSON.stringify({
  status: "SUCCESS", response: "person@example.test", conversation_id: "private", usage: { total_tokens: 999 },
  command: { name: "usage", data: { groups } },
}));
const session = { id: "gemini-5h", window: "5h", remaining_fraction: .625, reset_time: "2026-12-26T13:02:00+08:00" };
const week = { id: "gemini-weekly", window: "weekly", remaining_fraction: 0 };
const gemini = (...buckets: unknown[]) => ({ name: "Gemini Models", description: "private", buckets });
const sample = ok([
  { name: "Claude and GPT models", buckets: [
    { id: "3p-weekly", window: "weekly", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
    { id: "3p-5h", window: "5h", remaining_fraction: .3 },
  ] },
  gemini(week, session),
]);

describe("agy usage --json", () => {
  test("四个窗口按组分开，剩余比例转为已用，不附带账号、描述、令牌或虚构的重置时间", () => {
    expect(parseAgyUsage(sample, now)).toEqual({ status: "ok", windows: [
      { group: "Gemini", seconds: 18000, label: "5h", percent: 37.5, resetsAt: "2026-12-26T05:02:00.000Z" },
      { group: "Gemini", seconds: 604800, label: "周", percent: 100 },
      { group: "Claude/GPT", seconds: 18000, label: "5h", percent: 70 },
      { group: "Claude/GPT", seconds: 604800, label: "周", percent: 0 },
    ] });
  });

  test("跳过禁用、重复、缺失、未知、过期及越界窗口，空组不当作已用零", () => {
    const bad = [null, { disabled: true, ...week }, { window: "weekly", remaining_count: 12 },
      ...[undefined, -1, 2, "0", null].map(remaining_fraction => ({ ...week, remaining_fraction })),
      { ...session, window: "other" }, { ...session, reset_time: "2026-12-25T00:00:00Z" }];
    expect(parseAgyUsage(ok([null, { name: "account@example.test", buckets: [week] }, gemini(...bad)]), now))
      .toEqual({ status: "unavailable", windows: [] });
    const result = parseAgyUsage(ok([gemini(...bad, { ...week, reset_time: "secret" }, week)]), now);
    expect(result.windows).toEqual([{ group: "Gemini", seconds: 604800, label: "周", percent: 100 }]);
    expect(parseAgyUsage(ok([]), now).status).toBe("unavailable");
    expect(parseAgyUsage(output(sample.stdout.replace('"usage","data"', '"models","data"')), now).windows).toEqual([]);
  });

  test("非零退出、登录失败、被限频、不可用与 JSON 错误只返回固定状态", () => {
    for (const [reply, status] of [
      [output(sample.stdout, "please sign in to view account usage me@example.test", 1), "sign_in"],
      [output('{"status":"ERROR","error":"RESOURCE_EXHAUSTED bearer private"}'), "rate_limited"],
      [output("", "429 too many requests", 1), "rate_limited"],
      [output("", "status 429"), "rate_limited"],
      [output('{"status":"ERROR"}', "not signed in"), "sign_in"],
      [output("", "not available with API key", 1), "unsupported"],
      [output("token invalid json"), "failed"], [output("", "private", 2), "failed"],
    ] as const) expect(parseAgyUsage(reply)).toEqual({ status, windows: [] });
  });

  test("禁用、非标准命令和旧版均不发额度请求", async () => {
    for (const version of ["1.5.21", "1.4.82", "unknown"]) {
      const calls: string[][] = [];
      const read = createAgyUsageReader(async args => { calls.push(args); return output(version); });
      expect((await read({})).status).toBe("disabled");
      for (const command of [[], ["agy", "-p"], ["other"]]) expect((await read({ enabled: true, command })).status).toBe("unsupported");
      expect((await read(enabled)).status).toBe("unsupported");
      expect(calls).toEqual([["agy", "--version"]]);
    }
  });

  test("在途合并，重置后旧窗口失效，限频退避 15 分钟，失败清空并能恢复", async () => {
    let time = now;
    const calls: string[][] = [];
    const replies = [sample, output("", "HTTP 429", 1), null, sample];
    const read = createAgyUsageReader(async args => {
      calls.push(args);
      if (args[1] === "--version") return output("1.5.22\n");
      const value = replies.shift();
      if (!value) throw new Error("private");
      return value;
    }, () => time);
    const [a, b] = await Promise.all([read(enabled), read(enabled)]);
    expect(a).toEqual(b);
    expect(a.windows).toHaveLength(4);
    time += 120_000;
    expect((await read(enabled)).windows).toHaveLength(3);
    expect(calls).toEqual([["agy", "--version"], ["agy", "usage", "--json"]]);
    time += 180_000;
    expect(await read(enabled)).toMatchObject({ status: "rate_limited", windows: [] });
    time += 899_999;
    expect((await read(enabled)).status).toBe("rate_limited");
    time += 1;
    expect(await read(enabled)).toMatchObject({ status: "failed", windows: [] });
    time += 60_000;
    expect((await read(enabled)).status).toBe("ok");
    expect(calls.length).toBe(8);
  });

  test("关闭 provider 会作废进行中的查询", async () => {
    const read = createAgyUsageReader(async args => args[1] === "--version" ? output("1.6.4") : sample, () => now);
    const pending = read(enabled);
    expect((await read({ enabled: false })).status).toBe("disabled");
    expect((await pending).windows).toEqual([]);
  });
});

test.skipIf(process.platform === "win32")("真实子进程仅传固定参数，丢弃原始输出和过大响应", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ownward-test-agy-"));
  try {
    const bin = join(dir, "agy");
    const install = (body: string) => writeFileSync(bin, [
      "#!/bin/sh",
      'if [ "$*" = "--version" ]; then echo 1.6.4; exit 0; fi',
      '[ "$*" = "usage --json" ] || exit 2',
      'echo "person@example.test" >&2',
      body,
    ].join("\n"), { mode: 0o700 });
    const config = { enabled: true, command: [bin] };
    install(`echo '${sample.stdout}'`);
    const result = await createAgyUsageReader(undefined, () => now)(config);
    expect(result.windows.length).toBe(4);
    expect(JSON.stringify(result)).not.toMatch(/person@|private|description|token/);
    install("head -c 270000 /dev/zero");
    expect((await createAgyUsageReader()(config)).status).toBe("failed");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
