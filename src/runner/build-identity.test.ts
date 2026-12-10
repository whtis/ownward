import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, cpSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { daemonBuildIdentity, macosBuildIdentity, runnerBuildIdentity, runnerClosureFiles } from "./build-identity.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe("Runner / Daemon / macOS build identities", () => {
  test("runner closure stays tight and never pulls in daemon/assistant/web/delivery files", async () => {
    const repoRoot = join(import.meta.dir, "..", "..");
    const files = await runnerClosureFiles(repoRoot);
    expect(files).toContain("src/runner/entry.ts");
    expect(files).toContain("src/runner/server.ts");
    expect(files).toContain("src/providers/claude-code/adapter.ts");
    expect(files).toContain("src/providers/agy/adapter.ts");
    for (const daemonOnly of [
      "src/daemon.ts",
      "src/server.ts",
      "src/workbench.ts",
      "src/assistant.ts",
      "src/delivery-actions.ts",
      "src/work-items.ts",
      "src/shift/service.ts",
    ]) {
      expect(files).not.toContain(daemonOnly);
    }
  });

  test("Runner closure changes alter runner+daemon identities; daemon-only & web changes alter ONLY daemon identity", async () => {
    const root = mkdtempSync(join(tmpdir(), "ownward-runner-identity-"));
    roots.push(root);
    mkdirSync(join(root, "src"));
    mkdirSync(join(root, "web", "src"), { recursive: true });
    cpSync(join(import.meta.dir, ".."), join(root, "src"), { recursive: true });
    writeFileSync(join(root, "web", "index.html"), "<html></html>\n");
    writeFileSync(join(root, "web", "src", "app.tsx"), "export const App = () => null;\n");

    const runner0 = await runnerBuildIdentity(root);
    const daemon0 = await daemonBuildIdentity(root);
    expect(runner0).not.toBe(daemon0);

    // 改 daemon-only 源码（如 src/runs/repository.ts、src/assistant.ts）与前端 web/src：Runner 指纹不变，daemon 指纹变化
    appendFileSync(join(root, "src", "runs", "repository.ts"), "\n// daemon-only change\n");
    const runnerAfterDaemonSrc = await runnerBuildIdentity(root);
    const daemonAfterDaemonSrc = await daemonBuildIdentity(root);
    expect(runnerAfterDaemonSrc).toBe(runner0);
    expect(daemonAfterDaemonSrc).not.toBe(daemon0);

    appendFileSync(join(root, "web", "src", "app.tsx"), "\n// web-only change\n");
    const runnerAfterWeb = await runnerBuildIdentity(root);
    const daemonAfterWeb = await daemonBuildIdentity(root);
    expect(runnerAfterWeb).toBe(runner0);
    expect(daemonAfterWeb).not.toBe(daemonAfterDaemonSrc);

    // 改 Runner 闭包源码（adapter.ts）：Runner 与 daemon 指纹都变化
    appendFileSync(join(root, "src", "providers", "claude-code", "adapter.ts"), "\n// runner closure regression\n");
    const runnerAfterProvider = await runnerBuildIdentity(root);
    const daemonAfterProvider = await daemonBuildIdentity(root);
    expect(runnerAfterProvider).not.toBe(runner0);
    expect(daemonAfterProvider).not.toBe(daemonAfterWeb);

    // 改测试与 testing fixture：两者都不变
    appendFileSync(join(root, "src", "runner", "build-identity.test.ts"), "\n// test-only change\n");
    appendFileSync(join(root, "src", "providers", "claude-code", "testing", "fake-claude.ts"), "\n// fixture-only change\n");
    expect(await runnerBuildIdentity(root)).toBe(runnerAfterProvider);
    expect(await daemonBuildIdentity(root)).toBe(daemonAfterProvider);
  });

  test("canonical Provider config changes Runner identity while unrelated config does not", async () => {
    const root = mkdtempSync(join(tmpdir(), "ownward-runner-config-"));
    roots.push(root);
    mkdirSync(join(root, "src"));
    cpSync(join(import.meta.dir, ".."), join(root, "src"), { recursive: true });
    writeFileSync(join(root, "config.default.json"), JSON.stringify({ providers: { codex: { command: ["codex"] } }, dashboard: { port: 1 } }));
    const before = await runnerBuildIdentity(root);
    writeFileSync(join(root, "config.json"), JSON.stringify({ dashboard: { port: 2 } }));
    expect(await runnerBuildIdentity(root)).toBe(before);
    writeFileSync(join(root, "config.json"), JSON.stringify({ providers: { codex: { command: ["codex-next"] } } }));
    expect(await runnerBuildIdentity(root)).not.toBe(before);
  });

  test("macOS identity tracks clients/macos + version and ignores src/web changes", async () => {
    const root = mkdtempSync(join(tmpdir(), "ownward-macos-identity-"));
    roots.push(root);
    mkdirSync(join(root, "clients", "macos", "Pet"), { recursive: true });
    mkdirSync(join(root, "clients", "android", "app"), { recursive: true });
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "package.json"), JSON.stringify({ version: "4.8.0" }));
    writeFileSync(join(root, "clients", "android", "app", "build.gradle.kts"), "versionCode = 202612071\n");
    writeFileSync(join(root, "clients", "macos", "AppMain.swift"), "let x = 1\n");
    writeFileSync(join(root, "src", "daemon.ts"), "export const a = 1;\n");

    const id0 = await macosBuildIdentity(root);
    appendFileSync(join(root, "src", "daemon.ts"), "\n// unrelated\n");
    expect(await macosBuildIdentity(root)).toBe(id0);
    appendFileSync(join(root, "clients", "macos", "AppMain.swift"), "\nlet y = 2\n");
    const id1 = await macosBuildIdentity(root);
    expect(id1).not.toBe(id0);
    writeFileSync(join(root, "package.json"), JSON.stringify({ version: "4.8.1" }));
    expect(await macosBuildIdentity(root)).not.toBe(id1);
  });
});
