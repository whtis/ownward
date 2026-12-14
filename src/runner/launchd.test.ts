import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "fs";
import { join } from "path";

describe("Runner launchd 生命周期隔离", () => {
  test("runner job 是独立 KeepAlive，顶层 installer 先升级 Runner 再重启 daemon", () => {
    const root = join(import.meta.dir, "..", "..");
    const template = readFileSync(join(root, "launchd", "ownward-runner.plist.template"), "utf8");
    expect(template).toContain("ai.ownward.v4.runner");
    expect(template).toContain("src/runner/entry.ts");
    expect(template).toContain("OWNWARD_DATA_ROOT");
    expect(template).toContain("OWNWARD_RUNNER_BUILD_IDENTITY");
    expect(template).toContain("runner-v4.log");
    expect(template).toMatch(/<key>KeepAlive<\/key><true\/>/);

    const daemonTemplate = readFileSync(join(root, "launchd", "ownward.plist.template"), "utf8");
    expect(daemonTemplate).toContain("daemon-v4.log");

    const runnerInstall = readFileSync(join(root, "launchd", "install-runner.sh"), "utf8");
    expect(runnerInstall).toContain("set -euo pipefail");
    expect(runnerInstall).toContain("ai.ownward.v4.runner");
    expect(runnerInstall).toContain("OWNWARD_V4_OVERLAY");
    expect(runnerInstall).toContain("activeRuns");
    expect(runnerInstall).toContain("--repair");
    expect(runnerInstall).toContain("--quiesce");
    expect(runnerInstall).toContain("--resume");
    expect(runnerInstall).toContain("BUILD_IDENTITY");
    expect(runnerInstall).toContain("launchctl enable");
    expect(runnerInstall).toContain("restoring previous launchd definition");
    expect(runnerInstall).not.toContain("launchctl print");

    const daemonInstall = readFileSync(join(root, "launchd", "install.sh"), "utf8")
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("#"))
      .join("\n");
    expect(daemonInstall).toContain("ai.ownward.v4.daemon");
    expect(daemonInstall).toContain("OWNWARD_V4_OVERLAY");
    expect(daemonInstall).toContain("src/runner/health.ts");
    expect(daemonInstall).not.toContain("parseSessionMigrationMode");
    expect(daemonInstall).not.toContain("validateSessionRunnerTaskIds");
    expect(daemonInstall).toContain("/api/state");
    expect(daemonInstall).not.toContain("/api/system/runtime-health");
    expect(daemonInstall).not.toContain("ai.ownward.runner");
    expect(daemonInstall).not.toContain("ai.ownward.v4.runner");
    expect(daemonInstall).not.toContain("install-runner");

    expect(existsSync(join(root, "launchd", "install-release.sh"))).toBe(false);
    expect(existsSync(join(root, "launchd", "lib-cold-start.sh"))).toBe(false);

    const topInstall = readFileSync(join(root, "install.sh"), "utf8");
    expect(topInstall).toContain("bun install");
    expect(topInstall).toContain("bun run build:web");
    expect(topInstall.indexOf("bash launchd/install-runner.sh")).toBeGreaterThan(0);
    expect(topInstall.indexOf("bash launchd/install-runner.sh")).toBeLessThan(topInstall.indexOf("bash launchd/install.sh"));

    // 锚定 /data/：只忽略仓库根的运行时数据目录——裸 data/ 会把 android 源码的 data 包一起吞
    expect(readFileSync(join(root, ".gitignore"), "utf8").split("\n")).toContain("/data/");
  });
});
