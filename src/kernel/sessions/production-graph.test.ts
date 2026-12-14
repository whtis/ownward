import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "fs";
import { join } from "path";

const root = join(import.meta.dir, "../../..");
const source = (file: string) => readFileSync(join(root, file), "utf8");

describe("production Session call graph", () => {
  test("daemon and dispatch cannot execute legacy Agent sessions", () => {
    for (const file of ["src/daemon.ts", "src/dispatch.ts"]) {
      const text = source(file);
      expect(text).not.toContain('from "./agent-session.ts"');
      expect(text).not.toContain('import("./agent-session.ts")');
      expect(text).not.toContain('import("./codex-session.ts")');
    }
    expect(existsSync(join(root,"src/agent-session.ts"))).toBe(false);
    expect(source("src/daemon.ts")).not.toContain("reconcileEngine");
  });

  test("outer Agent entrypoints route through Kernel instead of legacy mutations", () => {
    const forbidden = ["adoptCodexSession", "adoptEngineSession", "decidePerm", "getAgentState", "sendToAgent"];
    for (const file of ["src/workbench.ts", "src/gateway/routes.ts", "src/work/routes.ts", "src/lark-cards.ts", "src/attention.ts", "src/flight-record.ts"]) {
      const text = source(file);
      for (const symbol of forbidden) expect(text).not.toContain(symbol);
    }
  });

  test("product entrypoints do not hard-code Runner mode", () => {
    for (const file of ["src/dispatch.ts", "src/attention.ts", "src/flight-record.ts", "src/lark-cards.ts", "src/workbench.ts", "src/gateway/routes.ts", "src/work/routes.ts"])
      expect(source(file)).not.toMatch(/new KernelSessionService\([^\n]*mode:\s*["']runner["']/);
  });
  test("startWork never writes its stale whole-task snapshot after Runner submit", () => { expect(source("src/dispatch.ts")).not.toContain("updateTask(id, t)"); });
  test("an unknown launch does not project acceptance without Runner proof", () => {
    const dispatch = source("src/dispatch.ts");
    expect(dispatch).toMatch(/if \(durable\) \{\s+const accepted = .*launchState: "accepted"/);
    expect(dispatch).toContain("updateTask(id, { ...identity, uncertain: true");
  });
  test("unknown outcome converges Task once but never enters harvest",()=>{const dispatch=source("src/dispatch.ts"),harvest=source("src/harvest.ts");expect(dispatch).toContain('runner?.status === "unknown_outcome"');expect(dispatch).toContain('run.status==="unknown_outcome")return{status:"exited"');expect(dispatch).toContain('runner-uncertain:${t.id}');expect(harvest).toMatch(/const candidates = loadTasks\(\)\.filter\(\(t\) => \{[\s\S]*?if \(t\.kind === "routine" \|\| t\.uncertain \|\| t\.mode === "terminal"\) return false;/);});
  test("new work ignores legacy canary and always enters Runner",()=>{expect(source("src/dispatch.ts")).toContain("createNewSessionService(roots)");});
  test("external session adoption enters Runner through the candidate route",()=>{
    const composition=source("src/dev-routes.ts"),workbench=source("src/workbench.ts")+"\n"+source("src/gateway/routes.ts");
    expect(composition).toContain("createNewSessionService([candidate.cwd, providerHomePath]).adopt");
    expect(composition).toContain("createNewSessionService([candidate.cwd]).adopt");
    expect(composition).toContain("devSessionCandidates.consume(body.adoptToken)");
    expect(workbench).not.toMatch(/createSessionService\([^\n]*\)\.adopt/);
  });
  test("workbench resolves every session route through the shared composition root",()=>{const workbench=source("src/workbench.ts"),gateway=source("src/gateway/routes.ts");expect(workbench).toContain('import { createSessionService } from "./session-service.ts"');expect(gateway).toContain('import { createSessionService } from "../session-service.ts"');for(const text of [workbench,gateway]){expect(text).not.toContain("function sessionMode(");expect(text).not.toContain("effectiveSessionMigrationMode");}});
  test("Runner tasks do not advertise an unwritten engine log and harvest reads Session state",()=>{expect(source("src/dispatch.ts")).not.toContain('t.logFile = join(logDir');const harvest=source("src/harvest.ts");expect(harvest).toContain('createSessionService(t.id');expect(harvest).not.toContain('if (!t.logFile || !existsSync(t.logFile)) continue');});
  test("batch 1 removed the legacy chain: no deleted-module imports in composition/kernel service",()=>{const daemon=source("src/daemon.ts"),composition=source("src/session-service.ts"),kernel=source("src/kernel/sessions/service.ts");expect(daemon).not.toContain("sweepLegacyApprovalsIfPresent");expect(composition).not.toContain("sweepLegacyApprovalsIfPresent");expect(composition).not.toContain('import("./agent-session.ts")');for(const gone of ["agent-backend.ts","agent-session.ts","codex-session.ts"])expect(kernel).not.toContain(gone);});
  test("interrupted Runner tasks use shell-compatible exit 130",()=>{expect(source("src/dispatch.ts")).toContain('run.status==="interrupted"?130');});
  test("opaque candidate adoption looks up reuse first, registers task before durable adopt, and compensates failure",()=>{const composition=source("src/dev-routes.ts"),start=composition.indexOf("export async function adoptSessionCandidate"),route=composition.slice(start,composition.indexOf("export async function routeDevDomain",start)),lookup=route.indexOf("adoptedSessionFor("),add=route.indexOf("await addTask(task)"),adopt=route.indexOf(".adopt(",add);expect(composition).toContain("adoptSessionCandidate(devSessionCandidates.consume(body.adoptToken), body.roleId)");expect(lookup).toBeGreaterThan(0);expect(add).toBeGreaterThan(lookup);expect(adopt).toBeGreaterThan(add);expect(route.indexOf("if (!reused) await removeTask(id)",adopt)).toBeGreaterThan(adopt);});

  test("fresh installs hard-cut to Runner without legacy mode/canary switches", () => {
    const config = JSON.parse(source("config.default.json"));
    expect(config.architecture.sessionRunnerMode).toBeUndefined();
    expect(config.architecture.sessionRunnerTaskIds).toBeUndefined();
    expect(source("src/dispatch.ts")).toContain("createNewSessionService(roots)");
    expect(source("src/daemon.ts")).not.toContain('sessionMode === "off"');
    expect(source("src/daemon.ts")).not.toContain("parseSessionMigrationMode");
  });
  test("daemon opens HTTP only after Connector recovery/start and scheduler registration",()=>{const daemon=source("src/daemon.ts"),connectors=daemon.lastIndexOf('await import("./connectors.ts")'),scheduler=daemon.indexOf("setInterval(() => runTriage()",connectors),server=daemon.lastIndexOf("startServer();");expect(connectors).toBeGreaterThan(0);expect(connectors).toBeLessThan(scheduler);expect(scheduler).toBeLessThan(server);});
  test("dispatch matches interrupted launch recovery against the attempt's command identity", () => {
    expect(source("src/dispatch.ts")).toContain("durableLaunchReceipt(DATA, id, error?.commandId)");
  });
});
