import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { runnerClosureFiles } from "../src/runner/build-identity.ts";

const root = resolve(import.meta.dir, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const approval = "kernel/approval/service.ts";
const roles = "roles/routes.ts";
const review = "today/memory-review.ts";
const today = "today/routes.ts";
const session = "kernel/sessions/service.ts";

// 限定敏感操作的直接生产调用点。保留导出供隔离测试使用，业务代码不可任意新增写入口。
// 只扫描 TS 转译后的代码，注释和类型声明不构成运行时依赖。
const owners: Record<string, readonly string[]> = {
  RunnerSessionConsumer: ["kernel/sessions/runner-consumer.ts", session],
  TurnSubmission: ["kernel/sessions/turn-submission.ts", session],
  withLockedSession: ["sessions/repository.ts", "kernel/sessions/input-authority.ts"],
  takeTurnNotices: ["kernel/sessions/turn-notices.ts", "kernel/sessions/turn-submission.ts"],
  submitTurn: [session, "kernel/sessions/turn-submission.ts", "kernel/sessions/queue-recovery.ts"],
  clearRules: ["approval.ts", "cli.ts"],
  respondApproval: [approval, session],
  rememberRule: ["approval.ts"],
  rememberRules: ["approval.ts", approval],
  revokeRule: ["approval.ts", "approvals/routes.ts"],
  revokeRules: ["approval.ts", "approvals/routes.ts"],
  decisionStore: ["kernel/approval/store.ts", approval, "session-receipts.ts"],
  DecisionStore: ["kernel/approval/store.ts"],
  approveReportDraftWrite: ["report-drafts.ts"],
  saveReportDraft: ["report-drafts.ts"],
  skipReportDraft: ["report-drafts.ts"],
  saveVaultNote: ["vault-notes.ts", "vault/routes.ts"],
  promoteRoleCandidate: ["roles.ts", roles, review],
  dismissRoleCandidate: ["roles.ts", roles, review],
  promoteProjectCandidate: ["project-memory.ts", roles, review],
  dismissProjectCandidate: ["project-memory.ts", roles, review],
  acceptProjectCandidates: ["project-memory.ts", roles, review],
  dismissProjectCandidates: ["project-memory.ts", roles],
  // 今日审核复用角色操作。统一审核写入只允许在人机路由内发起，不能被定时任务或 MCP 调用。
  applyMemoryReview: [review, today],
  undoMemoryTriageEntry: ["memory-triage.ts", today, "cli.ts"],
  triagePendingCandidates: ["memory-triage.ts", today, "cli.ts"],
  confirmGoals: ["memory.ts", today],
  routeToday: [today, "workbench.ts"],
  undoAutoDecision: ["project-memory.ts", roles],
  appendProjectDecision: ["project-memory.ts", "memory.ts"],
  setProjectStatusPaused: ["project-status.ts", roles],
  refreshProjectStatus: ["project-status.ts", roles, "memory.ts", "harvest.ts"],
  routeReportDrafts: ["report-drafts.ts", "server.ts"],
  routeApprovals: ["approvals/routes.ts", "workbench.ts"],
  routeRoles: [roles, "workbench.ts"],
  routeVault: ["vault/routes.ts", "workbench.ts"],
  handleWorkbench: ["workbench.ts", "server.ts"],
};

const symbols = new RegExp("\\b(" + Object.keys(owners).join("|") + ")\\b", "g");
const transpiler = new Bun.Transpiler({ loader: "ts" });
function violations(file: string, source: string): string[] {
  const js = transpiler.transformSync(source);
  const errors = new Set<string>();
  for (const [symbol] of js.matchAll(symbols)) {
    if (!owners[symbol].includes(file)) errors.add(file + " → " + symbol);
  }
  if (/\.\s*decide\s*\(/.test(js) && !["approvals/routes.ts", "lark-cards.ts"].includes(file)) errors.add(file + " → decide");
  if (/\.\s*approval\s*\(/.test(js) && file !== session && !file.startsWith("providers/")) errors.add(file + " → approval");
  if (/\.\s*setMode\s*\(/.test(js) && file !== "approvals/routes.ts") errors.add(file + " → setMode");
  if (/\.\s*setAccess\s*\(/.test(js) && ![approval, "gateway/routes.ts"].includes(file) && !file.startsWith("providers/")) errors.add(file + " → setAccess");
  if (file === "kernel/sessions/session-history.ts" && /\.\s*submit\s*\(/.test(js)) errors.add(file + " → submit");
  const request = /\.request\(\s*["'](approval-response|submit)["']/.exec(js);
  if (request && file !== "kernel/sessions/runner-consumer.ts") errors.add(file + " → " + request[1]);
  return [...errors];
}

test("受控操作只有声明过的生产入口", () => {
  const errors: string[] = [];
  for (const path of new Bun.Glob("**/*.ts").scanSync({ cwd: join(root, "src") })) {
    const file = path.replaceAll("\\", "/");
    if (file.endsWith(".test.ts") || file.includes("/testing/")) continue;
    errors.push(...violations(file, read("src/" + file)));
  }
  expect(errors.sort()).toEqual([]);
});

test("检查能发现别名、动态导入与直接作答，忽略注释和纯类型引用", () => {
  const file = "shift/mcp-tools.ts";
  expect(violations(file, 'import { applyMemoryReview } from "./today/memory-review.ts"; applyMemoryReview(x);')).toEqual([file + " → applyMemoryReview"]);
  expect(violations(file, 'confirmGoals(input)')).toEqual([file + " → confirmGoals"]);
  expect(violations(file, 'import { promoteProjectCandidate as move } from "./project-memory.ts"; move();')).toEqual([file + " → promoteProjectCandidate"]);
  expect(violations(file, '(await import("./roles.ts"))["promoteRoleCandidate"](id)')).toEqual([file + " → promoteRoleCandidate"]);
  expect(violations("kernel/sessions/session-history.ts", 'runner.submit(task, session, kind, input)')).toEqual(["kernel/sessions/session-history.ts → submit"]);
  expect(violations(file, 'svc.respondApproval(id, request, answer)')).toEqual([file + " → respondApproval"]);
  expect(violations(file, 'client.request("approval-response", body)')).toEqual([file + " → approval-response"]);
  expect(violations(file, 'import type { DecisionStore } from "./store.ts"; // saveVaultNote')).toEqual([]);
});

test("Runner 实际依赖闭包不包含审批策略、受控写入或工作台入口", async () => {
  const files = await runnerClosureFiles(root);
  expect(files).toContain("src/runner/entry.ts");
  const forbidden = new Set(Object.values(owners).flat().map(file => "src/" + file));
  expect(files.filter(file => forbidden.has(file) || /^src\/(?:kernel\/sessions|sessions|vault|roles|approvals)\//.test(file))).toEqual([]);
});

test("架构索引中的本地模块和回归测试路径都存在", () => {
  const doc = read("ARCHITECTURE.md");
  const links = [...doc.matchAll(/\]\(([^)#]+)(?:#[^)]*)?\)/g)].map(m => m[1]).filter(p => !p.includes("://"));
  for (const path of ["src/server.ts", "src/kernel/approval/service.ts", "src/shift/service.ts", "scripts/architecture.test.ts"]) {
    expect(links).toContain(path);
  }
  expect(links.filter(p => !existsSync(join(root, p)))).toEqual([]);
});
