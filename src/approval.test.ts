// 审批规则归纳的单测：codex review 查出 pattern 粒度太粗（force-push 归并进普通 push）
// 和高危正则有洞（rm -rf . / rm -rf -- / / git -C push 绕过），这里锁死修复后的行为。
import { describe, expect, test } from "bun:test";
import { APPROVAL_WINDOW_MS, mergeRule, normalizeRemember, patternFor, ruleAlive, type ApprovalRule } from "./approval.ts";

const p = (command: string) => patternFor("Bash", { command })!;
const key = (command: string) => patternFor("Bash", { command })?.pattern ?? null;

describe("patternFor bash 高危归纳", () => {
  test("force-push 单独成规则，不和普通 push 归并", () => {
    expect(p("git push origin feature").pattern).toBe("git push");
    expect(p("git push --force origin main").pattern).toBe("git push --force");
    expect(p("git push -f origin main").pattern).toBe("git push --force");
    expect(p("git push --force-with-lease").pattern).toBe("git push --force");
    // 关键：普通 push 与 force-push 归到不同 pattern（否则「总是批准 push」会顺带放行 force-push）
    expect(p("git push origin x").pattern).not.toBe(p("git push --force origin x").pattern);
  });

  test("git 中间夹 -C <dir> 的 push 也识别为高危", () => {
    expect(p("git -C ../repo push").pattern).toBe("git push");
    expect(p("git -C /tmp/x push --force").pattern).toBe("git push --force");
  });

  test("rm -rf 各种变体都归到 rm -rf", () => {
    for (const c of ["rm -rf /tmp/x", "rm -rf .", "rm -rf -- /", "rm -fr build", "rm -Rf dir"]) {
      expect(p(c)).toEqual({ kind: "bash", pattern: "rm -rf" });
    }
  });

  test("其它高危关键词归到自身", () => {
    expect(p("sudo systemctl restart x").pattern).toBe("sudo");
    expect(p("launchctl kickstart -k y").pattern).toBe("launchctl");
  });

  test("非高危 bash：子命令工具取二级词，普通命令取首词", () => {
    expect(p("npm install lodash")).toEqual({ kind: "bash", pattern: "npm install" });
    expect(p("git status")).toEqual({ kind: "bash", pattern: "git status" });
    expect(p("ls -la").pattern).toBe("ls");
  });

  test("非 Bash 工具：pattern 取工具名", () => {
    expect(patternFor("WebFetch", { url: "https://x" })).toEqual({ kind: "tool", pattern: "WebFetch" });
  });
});


// 2026-11：生产规则表里出现过 `B=https://…;`、`for`、`kw()` 这种把赋值 / 控制词 / 函数名当首词记下来的垃圾规则
describe("patternFor 取真正的命令首词", () => {
  test("跳过 VAR=value 赋值前缀；纯赋值不生成规则", () => {
    expect(key("B=https://raw.githubusercontent.com/x/y/master; curl -fsSL $B/a.sh -o a.sh")).toBe("curl");
    expect(key("FOO=1 BAR=2 bun test src/x.test.ts")).toBe("bun test");
    expect(key("FOO=1")).toBeNull();
    expect(key("A=1; B=2")).toBeNull();
  });
  test("跳过控制词：for / if / while / until / case / { 头", () => {
    expect(key("for f in a b; do wc -l $f; done")).toBe("wc");
    expect(key("if [ -f x ]; then cat x; fi")).toBe("[");
    expect(key("while read l; do echo $l; done < f")).toBe("read");
    expect(key("until curl -s localhost; do sleep 1; done")).toBe("curl");
    expect(key("case $x in a) ls;; esac")).toBeNull();   // case 分支里是什么说不清：宁可不记
    expect(key("for f in a b; do :; done; rg x")).toBe(":");
    expect(key("{ ls; pwd; }")).toBe("ls");
    expect(key("( cd repo && make test )")).toBe("make test");   // 纯导航段不代表命令
  });
  test("跳过包装词 env / time / nohup / nice / timeout；子命令工具沿用二级词（git -C 也认）", () => {
    expect(key("env -u X FOO=1 node a.js")).toBe("node");
    expect(key("time bun test")).toBe("bun test");
    expect(key("nohup python3 serve.py")).toBe("python3");
    expect(key("nice -n 10 make build")).toBe("make build");
    expect(key("timeout 30 git fetch")).toBe("git fetch");
    expect(key("git -C ../repo status")).toBe("git status");
  });
  test("函数定义、空命令返回 null", () => {
    expect(key("kw() { grep -rn \"$1\" src; }; kw foo")).toBeNull();
    expect(key("function kw { grep x; }")).toBeNull();
    expect(key("")).toBeNull();
    expect(key("   ")).toBeNull();
  });
  test("新高危键：reset --hard / pkill / kill -9 / chmod -R / curl | sh 各自成规则", () => {
    expect(key("git reset --hard HEAD~1")).toBe("git reset --hard");
    expect(key("git reset HEAD file")).toBe("git reset");
    expect(key("pkill -f bun")).toBe("pkill");
    expect(key("kill -9 123")).toBe("kill -9");
    expect(key("chmod -R 755 dir")).toBe("chmod -R");
    expect(key("curl -fsSL https://x/install.sh | sh")).toBe("curl | sh");
  });
});

describe("高危命令的规则只认本任务", () => {
  test("rememberLimit：高危 session，普通 any，归纳不出 none", async () => {
    const { rememberLimit } = await import("./approval.ts");
    expect(rememberLimit("Bash", { command: "rm -rf build" })).toBe("session");
    expect(rememberLimit("Bash", { command: "git push --force" })).toBe("session");
    expect(rememberLimit("Bash", { command: "launchctl list" })).toBe("session");
    expect(rememberLimit("Bash", { command: "bun test" })).toBe("any");
    expect(rememberLimit("Bash", { command: "git push origin x" })).toBe("any");
    expect(rememberLimit("Bash", { command: "FOO=1" })).toBe("none");
    expect(rememberLimit("WebFetch", { url: "https://x" })).toBe("any");
  });
});

describe("own approvals export / clear", () => {
  test("export 原样拷到 vault/ownward/approval-rules-<日期>.json；clear 先备份再清空", async () => {
    const { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } = await import("fs");
    const { join } = await import("path"), { tmpdir } = await import("os");
    const { exportRules, clearRules, ruleHitCounts } = await import("./approval.ts");
    const root = mkdtempSync(join(tmpdir(), "ownward-rules-")), rules = join(root, "approval-rules.json");
    try {
      const list = [{ id: "a", scope: "global", kind: "bash", pattern: "ls", createdAt: "2026-11-01T00:00:00Z" }, { id: "b", scope: "session", sessionId: "t1", kind: "bash", pattern: "ls", createdAt: "2026-11-01T00:00:00Z" }];
      writeFileSync(rules, JSON.stringify(list));
      const out = exportRules(join(root, "vault", "ownward"), "2026-11-04", rules);
      expect(out).toBe(join(root, "vault", "ownward", "approval-rules-2026-11-04.json"));
      expect(readFileSync(out, "utf8")).toBe(JSON.stringify(list));
      const audit = join(root, "audit.jsonl");
      writeFileSync(audit, [{ by: "rule", kind: "bash", pattern: "ls", ruleScope: "global", taskId: "x" }, { by: "rule", kind: "bash", pattern: "ls", ruleScope: "session", taskId: "t1" }, { by: "rule", ruleId: "a", kind: "bash", pattern: "ls" }, { by: "policy", kind: "bash", pattern: "ls" }].map((e) => JSON.stringify(e)).join("\n"));
      expect(Object.fromEntries(ruleHitCounts(list as any, audit))).toEqual({ a: 2, b: 1 });
      const r = clearRules(rules, new Date("2026-11-04T01:02:03Z"));
      expect(r.cleared).toBe(2);
      expect(existsSync(r.backup!)).toBe(true);
      expect(JSON.parse(readFileSync(r.backup!, "utf8"))).toEqual(list);
      expect(JSON.parse(readFileSync(rules, "utf8"))).toEqual([]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

// 审批卡五档里的「2 小时内」：落盘是 scope=global + expiresAt。合并语义：永久的不降级、时间窗顺延、时间窗遇到「总是」升级
describe("记住规则：本任务 / 2 小时内 / 总是", () => {
  const T0 = Date.parse("2026-10-29T10:00:00Z");
  const args = (choice: any, pattern = "bun test", sessionId = "t1") => ({ choice, sessionId, kind: "bash" as const, pattern });

  test("「2 小时内」是全局规则，到点失效", () => {
    const { list, rule } = mergeRule([], args("window"), T0);
    expect(rule.scope).toBe("global");
    expect(rule.sessionId).toBeUndefined();
    expect(Date.parse(rule.expiresAt!)).toBe(T0 + APPROVAL_WINDOW_MS);
    expect(ruleAlive(rule, T0 + APPROVAL_WINDOW_MS - 1)).toBe(true);
    expect(ruleAlive(rule, T0 + APPROVAL_WINDOW_MS)).toBe(false);
    expect(list).toEqual([rule]);
  });

  test("永久规则不会被「2 小时内」降级", () => {
    const first = mergeRule([], args("global"), T0);
    const again = mergeRule(first.list, args("window"), T0 + 1000);
    expect(again.rule.id).toBe(first.rule.id);
    expect(again.rule.expiresAt).toBeUndefined();
    expect(again.changed).toBe(false);
  });

  test("时间窗再点一次顺延；再点「总是」升级成永久", () => {
    const a = mergeRule([], args("window"), T0);
    const b = mergeRule(a.list, args("window"), T0 + 3600_000);
    expect(b.rule.id).toBe(a.rule.id);
    expect(Date.parse(b.rule.expiresAt!)).toBe(T0 + 3600_000 + APPROVAL_WINDOW_MS);
    const c = mergeRule(b.list, args("global"), T0 + 7200_000);
    expect(c.rule.id).toBe(a.rule.id);
    expect(c.rule.expiresAt).toBeUndefined();
    expect(c.list.length).toBe(1);
  });

  test("本任务按任务区分；过期的规则在下一次合并时清掉", () => {
    const a = mergeRule([], args("session", "bun test", "t1"), T0);
    const b = mergeRule(a.list, args("session", "bun test", "t2"), T0);
    expect(b.list.map((r: ApprovalRule) => r.sessionId)).toEqual(["t1", "t2"]);
    const w = mergeRule(b.list, args("window", "make"), T0);
    const later = mergeRule(w.list, args("session", "ls", "t1"), T0 + APPROVAL_WINDOW_MS + 1);
    expect(later.list.some((r: ApprovalRule) => r.pattern === "make")).toBe(false);
    expect(later.list.length).toBe(3);
  });

  test("外部传来的 remember 只认三个值，其余一律只批本次", () => {
    expect(["session", "global", "window", "forever", "", null, undefined, 1].map(normalizeRemember)).toEqual(["session", "global", "window", null, null, null, null, null]);
  });
});

// 2026-11 评审第 1 条：策略缺省关着时规则是唯一的门，这些命令以前被归成普通键，一条「总是允许 rm / git push / ls」就放过去了
describe("评审第 1 条：高危命令绕过", () => {
  test("rm 按词判：任一参数含 r/R/f 或 --recursive / --force 都归 rm -rf", () => {
    for (const c of ["rm -v -rf x", "rm --recursive --force x", "rm --recursive x", "rm -i -R dir", "rm x -r", "bash -c 'rm -v -rf /tmp/x'"]) expect(key(c)).toBe("rm -rf");
    expect(key("rm a.txt")).toBe("rm");
  });
  test("force push：组合短选项 -uf / -fu、+refspec、--force-if-includes", () => {
    for (const c of ["git push -uf origin x", "git push -fu origin x", "git push origin +main", "git push origin '+main:main'", "git -C ../r push --force-if-includes origin x"]) expect(key(c)).toBe("git push --force");
    expect(key("git push -u origin feat")).toBe("git push");
  });
  test("kill 全部信号、dd of=/dev、git clean -f、find -delete、chown -R 进高危集合", async () => {
    const { rememberLimit } = await import("./approval.ts");
    const cases: [string, string][] = [["kill -TERM 1234", "kill"], ["kill 1234", "kill"], ["kill -KILL 1", "kill -9"], ["kill -9 1", "kill -9"],
      ["dd if=x.img of=/dev/disk2 bs=1m", "dd of=/dev"], ["git clean -fdx", "git clean -f"], ["git clean --force", "git clean -f"],
      ["find . -name '*.o' -delete", "find -delete"], ["chown -R me dir", "chown -R"], ["chmod --recursive 755 d", "chmod -R"], ["git reset --hard", "git reset --hard"]];
    for (const [c, k] of cases) { expect(key(c)).toBe(k); expect(rememberLimit("Bash", { command: c })).toBe("session"); }
    expect(key("timeout --kill-after=5 30 bun test")).toBe("bun test");
    expect(key("git clean -n")).toBe("git clean");
    expect(key(`git commit -m "kill the flaky test"`)).toBe("git commit");
    expect(key("kill $(pgrep bun)")).toBe("kill");
  });
  test("复合命令：每一段都算规则键，代表键取最危险的那段", async () => {
    const { patternsFor, rememberLimit } = await import("./approval.ts");
    expect(patternsFor("Bash", { command: "ls && python3 -c 'print(1)'" })!.map((k) => k.pattern)).toEqual(["ls", "python3"]);
    expect(key("ls && rm -rf x")).toBe("rm -rf");
    expect(rememberLimit("Bash", { command: "ls && rm -rf x" })).toBe("session");
    expect(rememberLimit("Bash", { command: "ls; kw() { x; }" })).toBe("none");
    expect(patternsFor("Bash", { command: "cd /w && bun test" })!.map((k) => k.pattern)).toEqual(["bun test"]);
  });
  test("matchRule：全部段命中才放行；任一段没规则 / 算不出键都不放行；高危段的全局规则不算", async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import("fs");
    const { join } = await import("path"), { tmpdir } = await import("os");
    const { matchRule } = await import("./approval.ts");
    const root = mkdtempSync(join(tmpdir(), "ownward-match-")), file = join(root, "rules.json");
    const rule = (id: string, pattern: string, scope = "global", sessionId?: string) => ({ id, scope, kind: "bash", pattern, createdAt: "2026-11-01T00:00:00Z", ...(sessionId ? { sessionId } : {}) });
    try {
      writeFileSync(file, JSON.stringify([rule("a", "ls"), rule("b", "rm"), rule("c", "git push"), rule("d", "rm -rf"), rule("e", "kill")]));
      expect(matchRule("t1", "Bash", { command: "ls" }, file)?.id).toBe("a");
      expect(matchRule("t1", "Bash", { command: "ls && python3 -c 'import os'" }, file)).toBeNull();
      expect(matchRule("t1", "Bash", { command: "ls | xargs rm -rf" }, file)).toBeNull();
      expect(matchRule("t1", "Bash", { command: "rm -v -rf x" }, file)).toBeNull();
      expect(matchRule("t1", "Bash", { command: "rm --recursive --force x" }, file)).toBeNull();
      expect(matchRule("t1", "Bash", { command: "git push -uf origin x" }, file)).toBeNull();
      expect(matchRule("t1", "Bash", { command: "git push origin +main" }, file)).toBeNull();
      expect(matchRule("t1", "Bash", { command: "kill -TERM 1" }, file)).toBeNull();
      expect(matchRule("t1", "Bash", { command: "ls; f() { x; }" }, file)).toBeNull();
      writeFileSync(file, JSON.stringify([rule("a", "ls"), rule("p", "python3"), rule("k", "kill", "session", "t1")]));
      expect(matchRule("t1", "Bash", { command: "ls && python3 -c 'import os'" }, file)?.id).toBe("a");
      expect(matchRule("t1", "Bash", { command: "ls && kill 12" }, file)?.id).toBe("k");
      expect(matchRule("t2", "Bash", { command: "ls && kill 12" }, file)).toBeNull();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  test("rememberRules：复合命令每段各记一条，记完同一条命令能被规则放行", async () => {
    const { mkdtempSync, rmSync } = await import("fs");
    const { join } = await import("path"), { tmpdir } = await import("os");
    const { matchRule, rememberRules, patternsFor, patternFor } = await import("./approval.ts");
    const root = mkdtempSync(join(tmpdir(), "ownward-remember-")), file = join(root, "rules.json");
    try {
      const input = { command: "ls && python3 -c 'print(1)'" };
      const r = rememberRules("global", "t1", patternsFor("Bash", input)!, patternFor("Bash", input)!, file);
      expect(r.pattern).toBe("ls");
      expect(matchRule("t9", "Bash", input, file)).not.toBeNull();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

test("评审第 18 条：ruleHitCounts 按审计文件 size/mtime 缓存，文件不变不重读，追加了就重读", async () => {
  const { mkdtempSync, writeFileSync, appendFileSync, rmSync } = await import("fs");
  const { join } = await import("path"), { tmpdir } = await import("os");
  const A = await import("./approval.ts");
  const root = mkdtempSync(join(tmpdir(), "ownward-hits-")), audit = join(root, "audit.jsonl");
  try {
    const rules = [{ id: "a", scope: "global", kind: "bash", pattern: "ls", createdAt: "2026-11-01T00:00:00Z" }] as any;
    writeFileSync(audit, JSON.stringify({ by: "rule", ruleId: "a", kind: "bash", pattern: "ls" }) + "\n");
    const before = A.ruleAuditReads;
    expect(A.ruleHitCounts(rules, audit).get("a")).toBe(1);
    expect(A.ruleHitCounts(rules, audit).get("a")).toBe(1);
    expect(A.ruleAuditReads - before).toBe(1);
    appendFileSync(audit, JSON.stringify({ by: "rule", ruleId: "a", kind: "bash", pattern: "ls" }) + "\n");
    expect(A.ruleHitCounts(rules, audit).get("a")).toBe(2);
    expect(A.ruleAuditReads - before).toBe(2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

describe("W6：规则带来源 + 批量撤销", () => {
  const T0 = Date.parse("2026-11-04T09:00:00.000Z");
  const from = { taskId: "20261104-abcd", decisionId: "20261104-abcd:req-1" };
  test("mergeRule：新规则记下在哪件事里批的；旧规则（没来源）再被同样的记住命中就补上来源", () => {
    const a = mergeRule([], { choice: "global", kind: "bash", pattern: "bun test", from }, T0);
    expect(a.rule).toMatchObject({ scope: "global", pattern: "bun test", taskId: from.taskId, decisionId: from.decisionId });
    const legacy: ApprovalRule = { id: "old", scope: "global", kind: "bash", pattern: "git status", createdAt: new Date(T0).toISOString() };
    const b = mergeRule([legacy], { choice: "global", kind: "bash", pattern: "git status", from }, T0 + 1000);
    expect(b.changed).toBe(true);
    expect(b.rule).toMatchObject({ id: "old", taskId: from.taskId });
    // 没带来源的（旧入口 addRule）照旧不写
    expect(mergeRule([], { choice: "session", sessionId: "s", kind: "bash", pattern: "ls" }, T0).rule.taskId).toBeUndefined();
  });
  test("revokeRules：按 id 批量撤、先备份整张表、记一条 revoke 审计；不存在的 id 不算、一条没撤到不动文件", async () => {
    const { mkdtempSync, readFileSync, readdirSync, writeFileSync } = await import("fs");
    const { tmpdir } = await import("os");
    const { join } = await import("path");
    const { revokeRules } = await import("./approval.ts");
    const root = mkdtempSync(join(tmpdir(), "ownward-revoke-"));
    const file = join(root, "approval-rules.json");
    const mk = (id: string, pattern: string): ApprovalRule => ({ id, scope: "global", kind: "bash", pattern, createdAt: new Date(T0).toISOString() });
    writeFileSync(file, JSON.stringify([mk("a", "ls"), mk("b", "cat"), { ...mk("c", "bun test"), taskId: "t" }]));
    const r = revokeRules(["a", "c", "nope"], "web", file, new Date(T0));
    expect(r.revoked).toBe(2);
    expect(r.backup).toContain("approval-rules.backup-");
    expect(JSON.parse(readFileSync(file, "utf8")).map((x: ApprovalRule) => x.id)).toEqual(["b"]);
    expect(JSON.parse(readFileSync(r.backup!, "utf8")).length).toBe(3);
    const audit = readFileSync(join(root, "approval-audit.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(audit.length).toBe(1);
    expect(audit[0]).toMatchObject({ decision: "revoke", by: "user", via: "web", note: "rules-revoked:2" });
    expect(audit[0].detail).toContain("global:bash:ls");
    const before = readdirSync(root).length;
    expect(revokeRules(["zzz"], "web", file, new Date(T0 + 1000))).toEqual({ revoked: 0, backup: null });
    expect(readdirSync(root).length).toBe(before);
  });
});

describe("config.approval.highRisk：session（缺省）/ always-ask，没有更宽的档", () => {
  test("highRiskMode 只认 always-ask，其它一律 session（包括不认识的值、缺键）", async () => {
    const { highRiskMode } = await import("./approval.ts");
    expect(highRiskMode({})).toBe("session");
    expect(highRiskMode({ approval: {} })).toBe("session");
    expect(highRiskMode({ approval: { highRisk: "session" } })).toBe("session");
    expect(highRiskMode({ approval: { highRisk: "always-ask" } })).toBe("always-ask");
    expect(highRiskMode({ approval: { highRisk: "global" } })).toBe("session");
    expect(highRiskMode({ approval: { highRisk: "any" } })).toBe("session");
  });

  test("rememberLimit：always-ask 下高危 → none（连本任务也不能记），普通命令不受影响", async () => {
    const { rememberLimit } = await import("./approval.ts");
    expect(rememberLimit("Bash", { command: "rm -rf build" }, "always-ask")).toBe("none");
    expect(rememberLimit("Bash", { command: "ls && git push --force" }, "always-ask")).toBe("none");
    expect(rememberLimit("Bash", { command: "bun test" }, "always-ask")).toBe("any");
    expect(rememberLimit("WebFetch", { url: "https://x" }, "always-ask")).toBe("any");
    expect(rememberLimit("Bash", { command: "rm -rf build" }, "session")).toBe("session");
  });

  test("matchRule：always-ask 下高危段连本任务规则也不放行，普通规则照旧", async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import("fs");
    const { join } = await import("path"), { tmpdir } = await import("os");
    const { matchRule } = await import("./approval.ts");
    const root = mkdtempSync(join(tmpdir(), "ownward-hr-")), file = join(root, "rules.json");
    const rule = (id: string, pattern: string, scope = "global", sessionId?: string) => ({ id, scope, kind: "bash", pattern, createdAt: "2026-11-01T00:00:00Z", ...(sessionId ? { sessionId } : {}) });
    try {
      writeFileSync(file, JSON.stringify([rule("a", "ls"), rule("k", "kill", "session", "t1")]));
      expect(matchRule("t1", "Bash", { command: "ls && kill 12" }, file, "session")?.id).toBe("k");
      expect(matchRule("t1", "Bash", { command: "ls && kill 12" }, file, "always-ask")).toBeNull();
      expect(matchRule("t1", "Bash", { command: "kill 12" }, file, "always-ask")).toBeNull();
      expect(matchRule("t1", "Bash", { command: "ls" }, file, "always-ask")?.id).toBe("a");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("validateDecide：always-ask 下带 remember 的高危 allow 回 400（连 session 也不行），不带 remember 照常允许一次", async () => {
    const { cfg } = await import("./util.ts");
    const { validateDecide, withRememberLimit, DecisionError } = await import("./kernel/approval/decision.ts");
    const saved = cfg.approval;
    try {
      cfg.approval = { ...(saved || {}), highRisk: "always-ask" };
      const d = withRememberLimit({ id: "t:r", taskId: "t", sessionId: "t", requestId: "r", runId: "run", kind: "bash", subject: { toolName: "Bash", command: "rm -rf build", brief: "" }, policy: null, state: "pending", requestedAt: "2026-11-01T00:00:00Z" });
      expect(d.rememberLimit).toBe("none");
      for (const remember of ["session", "window", "global"]) {
        let err: any = null;
        try { validateDecide(d, { choice: "allow", remember }); } catch (e) { err = e; }
        expect(err).toBeInstanceOf(DecisionError);
        expect(err.code).toBe("DECISION_REMEMBER_TOO_BROAD");
        expect(err.status).toBe(400);
        expect(err.message).toContain("always-ask");
      }
      expect(validateDecide(d, { choice: "allow" })).toMatchObject({ response: { allow: true }, remember: null });
      expect(validateDecide(d, { choice: "deny" })).toMatchObject({ response: { allow: false } });
      // 普通命令不受影响
      expect(validateDecide({ ...d, subject: { toolName: "Bash", command: "bun test", brief: "" } }, { choice: "allow", remember: "global" })).toMatchObject({ remember: "global" });
      cfg.approval = { ...(saved || {}), highRisk: "session" };
      expect(validateDecide(d, { choice: "allow", remember: "session" })).toMatchObject({ remember: "session" });
    } finally { cfg.approval = saved; }
  });
});
