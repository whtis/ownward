import { test, expect } from "bun:test";
import { trackStartupSettings } from "./loaded-settings.ts";

test("服务各自报告待重载路径，撤销后清零，分叉与加速不触发重载", () => {
  const cfg = { providers: { codex: { fork: false, serviceTier: "auto", command: ["codex"] } }, vault: { root: "old" } };
  const runner = trackStartupSettings(cfg, "runner"), daemon = trackStartupSettings(cfg, "daemon");
  Object.assign(cfg.providers.codex, { fork: true, serviceTier: "priority" });
  expect(runner()).toEqual([]);
  cfg.providers.codex.command.push("sensitive");
  cfg.vault.root = "new";
  expect(runner()).toEqual(["/providers/codex/command"]);
  expect(daemon()).toEqual(["/vault/root"]);
  cfg.providers.codex.command.pop();
  expect(runner()).toEqual([]);
});
