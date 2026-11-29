import { describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { scanSkills, syncSkill, unlinkSkill } from "./index.ts";
import { routeSkills } from "./routes.ts";

describe("V4 slim skills symlink sync", () => {
  test("扫描各引擎目录 → 纳管到 ~/.ownward/skills 并符号链接同步到其他引擎 → 解除链接不伤原始手写目录", async () => {
    const home = mkdtempSync(join(tmpdir(), "ownward-v4-skills-"));
    try {
      const claudeDemo = join(home, ".claude", "skills", "demo-skill");
      const manualCodex = join(home, ".codex", "skills", "demo-skill");
      mkdirSync(claudeDemo, { recursive: true });
      writeFileSync(join(claudeDemo, "SKILL.md"), "---\nname: demo-skill\ndescription: Demo skill for test\n---\n# Demo\n");
      // codex 下先放一个真实手写目录，验证默认 sync 绝不静默覆盖用户手写文件
      mkdirSync(manualCodex, { recursive: true });
      writeFileSync(join(manualCodex, "SKILL.md"), "---\nname: demo-skill\ndescription: Manual codex version\n---\n");

      const initial = scanSkills(home);
      expect(initial.skills.length).toBe(1);
      expect(initial.skills[0]).toMatchObject({ name: "demo-skill", managed: false, description: "Demo skill for test" });

      const synced = syncSkill({ name: "demo-skill", targets: ["claude", "codex", "agents"] }, home);
      expect(synced.managed).toBe(true);
      expect(existsSync(join(home, ".ownward", "skills", "demo-skill", "SKILL.md"))).toBe(true);
      expect(lstatSync(join(home, ".agents", "skills", "demo-skill")).isSymbolicLink()).toBe(true);
      // 非链接原目录未被强拆
      expect(lstatSync(manualCodex).isSymbolicLink()).toBe(false);

      // 显式 replaceExisting 时才替换成受管符号链接
      syncSkill({ name: "demo-skill", targets: ["claude", "codex", "agents"], replaceExisting: true }, home);
      expect(lstatSync(claudeDemo).isSymbolicLink()).toBe(true);
      expect(lstatSync(manualCodex).isSymbolicLink()).toBe(true);

      // HTTP route 冒烟
      const getRes = await routeSkills(new Request("http://localhost/api/skills"), new URL("http://localhost/api/skills"), { homeDir: home });
      expect(getRes?.status).toBe(200);
      const body = await getRes!.json() as any;
      expect(body.skills[0].syncedTo.sort()).toEqual(["agents", "claude", "codex"]);

      unlinkSkill({ name: "demo-skill", targets: ["agents"] }, home);
      expect(existsSync(join(home, ".agents", "skills", "demo-skill"))).toBe(false);
      expect(existsSync(join(home, ".ownward", "skills", "demo-skill", "SKILL.md"))).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
