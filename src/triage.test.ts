import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

test("分流整批验完再执行：坏结果保留原队列，合法结果只执行一次，双空数组明确消费", async () => {
  const root = mkdtempSync(join(tmpdir(), "ownward-triage-"));
  try {
    writeFileSync(join(root, "config.json"), JSON.stringify({
      vault: { root: join(root, "vault") },
      notify: { macos: false, lark: false }, quietHours: { start: "", end: "" },
    }));
    // 在独立进程只替换推理，保留真实的 claim、回队、通知流、vault 日志和 checkpoint。
    const script = `
      import { mock } from "bun:test";
      import { existsSync, readFileSync, readdirSync } from "fs";
      import { join } from "path";
      import assert from "node:assert/strict";
      let result, prompt;
      mock.module("./llm.ts", () => ({ llmJson: async p => { prompt = p; return result; } }));
      const { runTriage } = await import("./triage.ts");
      const { appendEvents, queueSize } = await import("./spool.ts");
      const { readFeed } = await import("./feed.ts");
      const { OWNWARD_DIR } = await import("./paths.ts");
      const { DATA } = await import("./util.ts");
      const event = id => ({ id, ts: new Date().toISOString(), source: "github", payload: { threadId: id } });
      const checkpoint = join(DATA, "triage-checkpoint.json");
      const queue = join(DATA, "queue.jsonl");
      const notice = { source: "github", text: "等待 review" };
      appendEvents([event("a"), event("b")]);
      const original = readFileSync(queue, "utf8");
      for (result of [
        null, {}, { message: null }, { notifications: [] }, { notifications: "no", log: [] },
        { notifications: [null], log: [] }, { notifications: [{ source: "github", text: " " }], log: [] },
        { notifications: [{ source: "lark", text: "不在本批次" }], log: [] },
        { notifications: [notice, { ...notice, link: 1 }], log: [] },
        { notifications: [notice], log: [{ source: "github", summary: "x", detail: {} }] },
        { notifications: [notice], log: [{ source: "github", text: "字段写错" }] },
      ]) {
        await runTriage();
        assert.equal(queueSize(), 2, JSON.stringify(result));
        assert.equal(readFileSync(queue, "utf8"), original);
        assert.equal(existsSync(checkpoint), false);
        assert.deepEqual(readFeed(), []);
        assert.deepEqual(existsSync(OWNWARD_DIR) ? readdirSync(OWNWARD_DIR) : [], []);
      }
      assert.match(prompt, /"notifications"/);
      assert.match(prompt, /"log"/);
      result = { notifications: [notice], log: [{ source: "github", summary: "已合并", detail: "原文" }] };
      await runTriage();
      assert.equal(queueSize(), 0);
      assert.deepEqual(readFeed().map(x => x.text), ["等待 review", "已合并"]);
      appendEvents([event("c")]);
      result = { notifications: [], log: [] };
      await runTriage();
      assert.equal(queueSize(), 0);
      assert.equal(readFeed().length, 2);
      assert.deepEqual(JSON.parse(readFileSync(checkpoint, "utf8")).completed.map(x => x.key), ["id:a", "id:b", "id:c"]);
    `;
    const proc = Bun.spawn([process.execPath, "--eval", script], {
      cwd: import.meta.dir,
      env: { ...process.env, HOME: root, OWNWARD_SOURCE_ROOT: join(import.meta.dir, ".."),
        OWNWARD_CONFIG_ROOT: root, OWNWARD_DATA_ROOT: join(root, "data"), OWNWARD_CONFIG_OVERLAY: "", OWNWARD_V4_OVERLAY: "" },
      stdout: "pipe", stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect(code, out + err).toBe(0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
