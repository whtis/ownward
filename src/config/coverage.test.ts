import { expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import { ROOT } from "../util.ts";
import { buildSettingsSchema, type SettingSchemaNode } from "./schema.ts";

// 方向一：只在 TS 业务代码中读取、没有登记在设置中的路径。方向二：默认配置中已无消费者的路径。
// 对解构、跨函数传递、动态下标等不能静态追踪的字段，登记具体消费模块和叶名并检查两边仍然存在。
const indirect: Array<[string, string, string]> = [
  ["util", "quietHours", "start end"],
  ["project-status", "memory.autoStatus", "staleDays expireDays"],
  ["git-hygiene", "gitHygiene", "enabled frequency weekday schedule includeRoots excludePatterns ignoreRepos activeGraceMinutes staleBranchDays staleStashDays cooldownDays postToAssistant"],
  ["engine-router", "activeEngine", "provider model effort"],
  ["config/cli-probe", "llm", "agyBin piBin"],
  ["watchdog", "watchdog", "enabled stuckMinutes toolMinutes maxTurnMinutes"],
  ["kernel/sessions/approval-sweep", "dispatch.autoApprove", "enabled protectedBranches"],
  ["engine-router", "dispatch.defaults", "provider model effort"],
  ["dispatch", "dispatch.defaults", "permission"],
  ["approval", "approval", "highRisk"],
  ["server", "approval.precheck", "enabled engine timeoutSec"],
  ["server", "approval", "mobileQuickAllow oneAtATime"],
  ["assistant-name", "assistant", "name"],
  ["assistant", "assistant", "mode"],
  ["org-main", "assistant", "consultTimeoutSec provider"],
  ["compact-policy", "engine", "autoCompact compactAtTokens compactWindowPercent"],
  ["compact-policy", "engine.compactByProvider", "claude agy codex codebuddy"],
  ["labs", "labs", "rooms draftModelPage sharedInfoPages"],
  ["sources/lark", "connectors.lark", "groupPolicy eventKeys"],
  ["lark-bots", "connectors.lark", "bots"],
  ["connector-config", "connectors.github", "enabled"],
  ["sources/github", "connectors.github", "repositories pollMin"],
];
for (const id of ["claude-code", "codex", "codebuddy", "agy", "pi"]) {
  indirect.push(["runner/entry", "providers." + id, "command"], ["engine-router", "providers." + id, "defaultModel defaultEffort"]);
}

test("双向覆盖：配置读取应已登记，每个设置都有使用方", () => {
  const schema = buildSettingsSchema(JSON.parse(readFileSync(join(ROOT, "config.default.json"), "utf8")));
  const fields = new Set<string>(), branches = new Set<string>(), found = new Set<string>(), missing = new Set<string>();
  function walk(nodes: Record<string, SettingSchemaNode>, prefix = "") {
    for (const [key, spec] of Object.entries(nodes)) {
      const path = prefix + key;
      if (spec.children) { branches.add(path); walk(spec.children, path + "."); }
      else fields.add(path);
    }
  }
  walk(schema.nodes);
  const transpiler = new Bun.Transpiler({ loader: "ts", target: "bun" });
  const src = join(ROOT, "src");
  const uses = new Map<string, string>();
  for (const file of new Bun.Glob("**/*.ts").scanSync({ cwd: src })) {
    const rel = file.replaceAll("\\", "/");
    if (rel.endsWith(".test.ts") || rel.includes("/testing/")) continue;
    const code = readFileSync(join(src, file), "utf8");
    // 先剥离类型与注释，再统一可选链和字符串下标。数组的 length、字符串的方法等不再下钻。
    if (!code.includes("cfg") && !indirect.some(([m]) => rel === m + ".ts")) continue;
    const js = transpiler.transformSync(code);
    uses.set(rel, js);
    if (!/import\s*\{[^}]*\bcfg\b[^}]*\}\s*from\s*["'][^"']*\/util\.ts["']/.test(js)) continue;
    const normalized = js.replaceAll("?.", ".").replaceAll(/\.?\[["']([\w-]+)["']\]/g, ".$1");
    for (const [read] of normalized.matchAll(/\bcfg(?:\.[\w-]+)+/g)) {
      let path = "";
      for (const key of read.split(".").slice(1)) {
        path = path ? path + "." + key : key;
        if (fields.has(path)) { found.add(path); break; }
        if (!branches.has(path)) { missing.add(rel + " → " + path); break; }
      }
    }
  }
  for (const [module, prefix, keys] of indirect) {
    const js = uses.get(module + ".ts");
    for (const key of keys.split(" ")) {
      const path = prefix + "." + key;
      if (fields.has(path) && js && new RegExp("\\b" + key + "\\b").test(js)) found.add(path);
      else missing.add(module + " → " + path);
    }
  }
  expect([...missing].sort()).toEqual([]);
  expect([...fields].filter((path) => !found.has(path)).sort()).toEqual([]);
}, 20_000);
