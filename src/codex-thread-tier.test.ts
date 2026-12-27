import { expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { readCodexThreadTier } from "./codex-thread-tier.ts";

test("只认本线程的 thread_settings_applied，忽略分叉带来的父线程设置、正文、坏行和写到一半的设置", async () => {
  const home = mkdtempSync(join(tmpdir(), "ownward-tier-"));
  const id = crypto.randomUUID(), dir = join(home, "sessions", "2026", "12", "27");
  const file = join(dir, `rollout-2026-12-27-${id}.jsonl`);
  const row = (tier: string, thread = id) => JSON.stringify({ type: "event_msg", payload: {
    type: "thread_settings_applied", thread_id: thread, thread_settings: { service_tier: tier },
  } }) + "\n";
  const read = () => readCodexThreadTier(home, id);
  try {
    mkdirSync(dir, { recursive: true });
    const initial = row("priority", crypto.randomUUID()) + JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: row("priority") } }) + "\n";
    writeFileSync(file, initial);
    expect(await read()).toBeUndefined();
    appendFileSync(file, row("priority").trim());
    expect(await read()).toBeUndefined();
    appendFileSync(file, "\n" + "x".repeat(400_000) + "\n" + '{"thread_settings_applied"\n');
    expect(await Promise.all([read(), read()])).toEqual(["priority", "priority"]);
    appendFileSync(file, row("default"));
    expect(await read()).toBe("default");
    appendFileSync(file, row("flex"));
    expect(await read()).toBeUndefined();
    writeFileSync(file, "x".repeat(256 * 1024 - 22) + "\n" + row("priority"));
    expect(await read()).toBe("priority");
    writeFileSync(file + ".new", row("default"));
    renameSync(file + ".new", file);
    expect(await read()).toBe("default");
    writeFileSync(file, row("priority") + "x".repeat(9 * 1024 * 1024) + "\n" + row("default"));
    expect(await read()).toBeUndefined();
    expect(await readCodexThreadTier(home, id, "peek")).toBeUndefined();
    expect(await read()).toBe("default");
    rmSync(file);
    expect(await read()).toBeUndefined();
    writeFileSync(file, row("priority"));
    expect(await read()).toBeUndefined();
    expect(await readCodexThreadTier(home, id, "verify")).toBe("priority");
    expect(await readCodexThreadTier(home, "../*")).toBeUndefined();
  } finally { rmSync(home, { recursive: true, force: true }); }
});
