import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isolatedEnv, prepareRoot } from "../../test/daemon-fixture.ts";

// 两次启动实际 HTTP 服务，同一数据根。只读看板，不向引擎投递任务。
test("重启后更换实例标识，HTTP 与 SSE 首帧共享同一条版本序列", async () => {
  const root = mkdtempSync(join(tmpdir(), "ownward-work-wire-"));
  const env = isolatedEnv(prepareRoot(root), { OWNWARD_TEST: "1" });
  const script = `
    import { startServer } from "./src/server.ts";
    import assert from "node:assert/strict";
    const server = startServer({ port: 0 });
    const base = "http://127.0.0.1:" + server.port;
    try {
      const snapshot = async () => {
        const response = await fetch(base + "/api/work/items");
        assert.equal(response.status, 200);
        return response.json();
      };
      const before = await snapshot();
      const response = await fetch(base + "/api/events", { signal: AbortSignal.timeout(8000) });
      assert.equal(response.status, 200);
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = "", work;
      try {
        while (!work) {
          const chunk = await reader.read();
          assert.ok(!chunk.done);
          buffer += chunk.value;
          const frames = buffer.split("\\n\\n");
          buffer = frames.pop();
          const frame = frames.find(f => f.startsWith("event: work\\n"));
          if (frame) work = JSON.parse(frame.split("data: ")[1]);
        }
      } finally { await reader.cancel(); }
      const after = await snapshot();
      assert.ok(typeof before.instanceId === "string" && before.instanceId);
      assert.equal(work.instanceId, before.instanceId);
      assert.equal(after.instanceId, before.instanceId);
      assert.equal(work.since, null);
      assert.ok(before.revision > 0 && before.revision <= work.revision && work.revision <= after.revision);
      if (work.revision === before.revision) assert.deepEqual(work.items, before.items);
      console.log("INSTANCE " + before.instanceId);
    } finally { server.stop(true); }
    process.exit(0);
  `;
  const boot = async () => {
    const proc = Bun.spawn([process.execPath, "-e", script], {
      cwd: join(import.meta.dir, "../.."), env, stdout: "pipe", stderr: "pipe",
    });
    const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    expect(code, err + out).toBe(0);
    const id = /^INSTANCE (.+)$/m.exec(out)?.[1];
    expect(id).toBeTruthy();
    return id;
  };
  try {
    const a = await boot(), b = await boot();
    expect(b).not.toBe(a);
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 25_000);
