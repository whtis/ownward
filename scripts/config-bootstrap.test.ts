import { describe, expect, test } from "bun:test";
import { homedir, tmpdir } from "os";
import { join } from "path";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs";
import { ensureInstallDefaults, migrateLegacySources } from "./config-bootstrap.ts";
import { DEV_DOMAIN_ROUTES } from "../src/dev-routes.ts";

describe("install config bootstrap", () => {
  test("legacy sources migrate once while canonical connectors always win", () => {
    const config: any = { sources: { lark: { enabled: true, pollMin: 9 }, github: { enabled: true } }, connectors: { lark: { enabled: false, pollMin: 2 } },llm:{claudeBin:"/opt/claude",codexBin:"codex-old"},providers:{codex:{command:["codex-new"]}} };
    expect(migrateLegacySources(config)).toBeTrue();
    expect(config.connectors).toEqual({ lark: { enabled: false, pollMin: 2 }, github: { enabled: true } });expect(config.providers).toEqual({codex:{command:["codex-new"]},"claude-code":{command:["/opt/claude"]}});
    expect(migrateLegacySources(config)).toBeFalse();
    expect(config.sources.lark.enabled).toBeTrue();
  });

  test("safe-parent install also merges every existing task root and preserves explicit empty roots", () => {
    const root = mkdtempSync(join(tmpdir(), "ownward-install-")), workspace = join(root, "workspace"), repo = join(workspace, "ownward"), project = join(root, "project"), cwd = join(root, "cwd"), file = join(root, "config.json");
    try {
      mkdirSync(join(repo, "data"), { recursive: true }); mkdirSync(project); mkdirSync(cwd);
      writeFileSync(join(repo, "data/tasks.json"), JSON.stringify([{ projectDir: project, cwd }, { projectDir: project, cwd: join(root, "missing") }, { cwd: homedir() }, { cwd: "/" }]));
      writeFileSync(file, JSON.stringify({ vault: { root: "~/vault" } }));
      const expectedTz = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
      const installed = ensureInstallDefaults(file, repo);
      expect(installed).toMatchObject({ changed: true, allowedRoots: [realpathSync(workspace), realpathSync(project), realpathSync(cwd)], timezone: expectedTz });
      expect(DEV_DOMAIN_ROUTES).toContain("/api/work");
      const saved = JSON.parse(readFileSync(file, "utf8"));
      expect(saved.vault.root).toBe("~/vault");
      expect(saved.timezone).toBe(expectedTz);
      writeFileSync(file, JSON.stringify({ timezone: "UTC", architecture: { allowedRoots: [] } }));
      expect(ensureInstallDefaults(file, repo)).toMatchObject({ changed: false, allowedRoots: [], timezone: "UTC" });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("home-level install grants repo, existing standard workspace dirs, and task roots without raw home", () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "ownward-bootstrap-home-"));
    const repo = join(fakeHome, "ownward");
    const workspace = join(fakeHome, "workspace");
    const project = join(fakeHome, "custom", "project");
    const file = join(fakeHome, "config.json");
    try {
      mkdirSync(join(repo, "data"), { recursive: true });
      mkdirSync(workspace, { recursive: true });
      mkdirSync(project, { recursive: true });
      writeFileSync(join(repo, "data/tasks.json"), JSON.stringify([{ projectDir: project, cwd: join(fakeHome, "missing") }, { cwd: fakeHome }]));
      writeFileSync(file, "{}");
      const roots = ensureInstallDefaults(file, repo, fakeHome).allowedRoots;
      expect(roots).toEqual([realpathSync(repo), realpathSync(workspace), realpathSync(project)]);
      expect(roots).not.toContain(realpathSync(fakeHome));
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });
});
