// 复现 docs/architecture-review-2026-12-17.md 的决定回传基准。
// bun scripts/bench-turn-notices.ts，仅使用临时目录和合成的历史消费记录。
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { takeTurnNotices } from "../src/kernel/sessions/turn-notices.ts";

const now = Date.now(), at = new Date(now - 48 * 3600_000).toISOString();
const root = mkdtempSync(join(tmpdir(), "ownward-bench-notices-"));
try {
  for (const count of [100, 1000, 5000]) {
    const data = join(root, String(count)), file = join(data, "kernel", "notices.jsonl");
    mkdirSync(join(data, "kernel"), { recursive: true });
    const lines: string[] = [];
    for (let i = 0; i < count; i++) {
      const id = `n${i}`;
      const notice = { id, taskId: `t${i}`, sessionId: `s${i}`, kind: "note", text: "decided", source: "web", createdAt: at };
      lines.push(JSON.stringify({ op: "create", notice }), JSON.stringify({ op: "consume", id, at, by: { commandId: `c${i}` } }));
    }
    writeFileSync(file, lines.join("\n") + "\n");
    const target = { sessionId: "unrelated", taskIds: ["unrelated"] };
    const samples: number[] = [];
    for (let i = -5; i < 31; i++) {
      const by = { commandId: `new-${i}` };
      const start = performance.now();
      const result = takeTurnNotices(data, target, "继续", by, now);
      const ms = performance.now() - start;
      if (result) throw new Error("无关会话不应收到决定");
      if (i >= 0) samples.push(ms);
    }
    samples.sort((a, b) => a - b);
    console.log(JSON.stringify({ count, bytes: statSync(file).size, medianMs: +samples[15].toFixed(4), p95Ms: +samples[29].toFixed(4) }));
  }
} finally { rmSync(root, { recursive: true, force: true }); }
