import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { RECONCILE_BLOCKED_COOLDOWN_MS, reconcileLegacySessionsLogged, resetReconcileBlockedCooldown } from "./reconcile-log.ts";
import { sessionMigrationResolutionsFile } from "./repository.ts";

const roots: string[] = [];
const fresh = () => { const dir = mkdtempSync(join(tmpdir(), "ownward-reconcile-log-")); roots.push(dir); return dir; };
afterEach(() => {
  resetReconcileBlockedCooldown();
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

function seedConflict(root: string): void {
  mkdirSync(join(root, "kernel"), { recursive: true });
  mkdirSync(join(root, "tasks"), { recursive: true });
  writeFileSync(join(root, "tasks.json"), JSON.stringify([
    { id: "t1", mode: "claude-bg", cwd: "/tmp/p", startedAt: "2026-11-01T00:00:00.000Z" },
  ]));
  // 损坏的 legacy session 文件：触发 SessionMigrationBlockedError（invalidFiles=1）
  writeFileSync(join(root, "tasks", "t1.session.json"), "{broken json");
}

describe("reconcileLegacySessionsLogged 冲突冷却", () => {
  test("命中迁移冲突后在冷却期内跳过重复扫描；session-migration-resolutions.json 变化或冷却过期后立即重试", () => {
    const root = fresh();
    seedConflict(root);
    let clock = 1_000_000;
    const now = () => clock;

    // 首次触发冲突并进入冷却
    expect(reconcileLegacySessionsLogged(root, "[t1]", now)).toBeNull();
    // 冷却期内，即使此时把冲突移除（不改 resolutions），仍应直接跳过返回 null
    rmSync(join(root, "tasks", "t1.session.json"));
    clock += 10_000;
    expect(reconcileLegacySessionsLogged(root, "[t2]", now)).toBeNull();

    // 写入 session-migration-resolutions.json（模拟人工执行 own sessions-migrate）：立刻穿透冷却并成功收敛
    writeFileSync(sessionMigrationResolutionsFile(root), JSON.stringify({ schemaVersion: 1, resolutions: [] }));
    const recovered = reconcileLegacySessionsLogged(root, "[t3]", now);
    expect(recovered).not.toBeNull();

    // 再次制造冲突，验证冷却过期后自动重试
    seedConflict(root);
    expect(reconcileLegacySessionsLogged(root, "[t4]", now)).toBeNull();
    rmSync(join(root, "tasks", "t1.session.json"));
    clock += RECONCILE_BLOCKED_COOLDOWN_MS + 1;
    expect(reconcileLegacySessionsLogged(root, "[t5]", now)).not.toBeNull();
  });
});
