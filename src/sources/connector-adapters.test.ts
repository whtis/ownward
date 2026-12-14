import { describe, expect, test } from "bun:test";
import type { ConnectorCheckpoint, ConnectorContext, ConnectorEvent } from "../kernel/connectors/contracts.ts";
import { collectGithub, runGithubPoll } from "./github.ts";
import { ConnectorRuntime } from "../kernel/connectors/runtime.ts";
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

function fixture(id: string, config: Record<string, unknown> = {}) {
  const published: Array<{ events: readonly ConnectorEvent[]; checkpoint?: ConnectorCheckpoint }> = [];
  let checkpoint: ConnectorCheckpoint | null = null;
  const ctx: ConnectorContext = {
    id,
    generation: "fixture-generation",
    config,
    signal: new AbortController().signal,
    checkpoint: async () => checkpoint,
    publish: async (events, next) => {
      published.push({ events, checkpoint: next });
      checkpoint = next ?? checkpoint;
      return { accepted: events.length, duplicates: 0 };
    },
    secret: async () => undefined,
    reportHealth: async () => {},
    log: () => {},
  };
  return { ctx, published };
}

describe("first-party ConnectorContext adapters", () => {
  test("GitHub emits only changed thread revisions and unread snapshots", async () => {
    const f = fixture("github");
    const threads = [{ id: "42", reason: "review_requested", updated_at: "2026-08-16T01:02:03Z", repository: { full_name: "o/r" }, subject: { title: "PR", type: "PullRequest", url: "https://api.github.com/repos/o/r/pulls/7" } }];
    await collectGithub(f.ctx, async () => ({ code: 0, stdout: JSON.stringify(threads), stderr: "" }));
    await collectGithub(f.ctx, async () => ({ code: 0, stdout: JSON.stringify(threads), stderr: "" }));
    expect(f.published[0]!.events[0]).toMatchObject({ id: "42:2026-08-16T01:02:03Z:1", namespace: "github.inbox", type: "review_requested", occurredAt: "2026-08-16T01:02:03Z" });
    expect(f.published[0]!.checkpoint?.cursor).toBe("2026-08-16T01:02:03Z");
    expect(f.published[0]!.events.at(-1)?.id).toMatch(/^snapshot:/);
    expect(f.published[1]!.events).toHaveLength(0);
  });

  test("GitHub fetch cap withholds partial snapshots and reports degraded health", async () => {
    const f = fixture("github");
    const rows = Array.from({ length: 1001 }, (_, i) => ({ id: String(i), reason: "subscribed", updated_at: "2026-08-16T01:00:00Z", repository: { full_name: "o/r" }, subject: { title: String(i), type: "Issue" } }));
    const health: any[] = [], logs: string[] = [];
    (f.ctx as any).reportHealth = async (v: any) => health.push(v);
    (f.ctx as any).log = (_op: string, msg: string) => logs.push(msg);
    let args: string[] = [];
    await collectGithub(f.ctx, async (a) => { args = a; return { code: 0, stdout: JSON.stringify([rows.slice(0, 600), rows.slice(600)]), stderr: "" }; });
    expect(args).toEqual(["gh", "api", "notifications", "--method", "GET", "--paginate", "--slurp", "-f", "per_page=100"]);
    expect(f.published[0]!.events.filter((e) => e.type !== "snapshot")).toHaveLength(1000);
    expect(f.published[0]!.events.some((e) => e.type === "snapshot")).toBeFalse();
    expect(health).toEqual([expect.objectContaining({ ok: false, code: "GITHUB_NOTIFICATIONS_TRUNCATED" })]);
  });

  test("GitHub real gh fixture observes a GET instead of -f's implicit POST", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ownward-gh-argv-")), capture = join(dir, "argv"), oldPath = process.env.PATH;
    try {
      const pathDelim = (require("path") as typeof import("path")).delimiter;
      if (process.platform === "win32") {
        writeFileSync(
          join(dir, "gh.js"),
          `const fs = require("fs"); const args = process.argv.slice(2); fs.writeFileSync(${JSON.stringify(capture)}, args.join("\\n") + "\\n"); const m = args.indexOf("--method"); if (m >= 0 && args[m + 1] === "GET") { process.stdout.write("[]"); } else { process.stderr.write("wrong method"); process.exit(64); }\n`,
        );
        writeFileSync(join(dir, "gh.cmd"), `@"%dp0%\\gh.js" %*\r\n`);
      } else {
        const gh = join(dir, "gh");
        writeFileSync(gh, `#!/bin/sh\nprintf '%s\\n' "$@" > '${capture}'\ncase " $* " in *" --method GET "*) printf '[]';; *) printf 'wrong method' >&2; exit 64;; esac\n`);
        chmodSync(gh, 0o755);
      }
      process.env.PATH = `${dir}${pathDelim}${oldPath || ""}`;
      const f = fixture("github");
      await collectGithub(f.ctx);
      expect(readFileSync(capture, "utf8").trim().split(/\r?\n/)).toEqual(["api", "notifications", "--method", "GET", "--paginate", "--slurp", "-f", "per_page=100"]);
      expect(f.published[0]!.events[0]?.type).toBe("snapshot");
    } finally {
      if (oldPath !== undefined) process.env.PATH = oldPath;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("GitHub poll guard skips overlapping intervals and releases after failure", async () => {
    const state = { running: false };
    let release!: () => void, runs = 0;
    const first = runGithubPoll(state, () => new Promise<void>((resolve) => { runs++; release = resolve; }));
    while (!release) await Bun.sleep(1);
    expect(await runGithubPoll(state, async () => { runs++; })).toBe(false);
    release();
    expect(await first).toBe(true);
    await expect(runGithubPoll(state, async () => { runs++; throw new Error("failed"); })).rejects.toThrow("failed");
    expect(state.running).toBe(false);
    expect(runs).toBe(2);
  });

  test("GitHub deferred A-B-A keeps only the final snapshot while preserving review events", async () => {
    const data = mkdtempSync(join(tmpdir(), "ownward-github-singleton-"));
    const manifest: any = { id: "github", name: "GitHub", version: "1.0.0", kernelApiVersion: 1, entry: "builtin", capabilities: ["events", "checkpoint"], eventNamespaces: ["github.inbox"], singletonEventTypes: ["snapshot"] };
    const filler = JSON.stringify({ source: "other", ts: new Date().toISOString(), payload: {} }) + "\n";
    const b = [{ id: "B", reason: "review_requested", updated_at: "2026-08-16T01:00:00Z", repository: { full_name: "o/r" }, subject: { title: "B", type: "PullRequest" } }];
    writeFileSync(join(data, "queue.jsonl"), filler + filler);
    try {
      let ctx!: ConnectorContext;
      const projected: any[] = [];
      const runtime = new ConnectorRuntime({ dataRoot: data, maxPendingEvents: 2, drainBaseMs: 5, drainMaxMs: 20, onEvents: (events) => { projected.push(...events); }, config: { connectors: { github: { enabled: true } } }, builtins: [{ manifest, load: async () => ({ start(c: ConnectorContext) { ctx = c; } }) }] });
      await runtime.start();
      const poll = (rows: any[]) => collectGithub(ctx, async () => ({ code: 0, stdout: JSON.stringify(rows), stderr: "" }));
      await poll([]);
      await poll(b);
      await poll([]);
      const dir = join(data, "connectors", "github", "pending");
      const pending = readdirSync(dir).filter((name) => name.endsWith(".json")).flatMap((name) => JSON.parse(readFileSync(join(dir, name), "utf8")).events);
      expect(pending.filter((event: any) => event.type === "snapshot")).toHaveLength(1);
      expect(pending.some((event: any) => event.type === "review_requested")).toBeTrue();
      rmSync(join(data, "queue.jsonl"));
      const deadline = Date.now() + 1_000;
      while (Date.now() < deadline && readdirSync(dir).some((name) => name.endsWith(".json"))) await Bun.sleep(10);
      expect(projected.at(-1)?.key).toBe("github.inbox.snapshot");
      await runtime.stop();
    } finally {
      rmSync(data, { recursive: true, force: true });
    }
  });
});
