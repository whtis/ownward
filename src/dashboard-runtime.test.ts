import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { isolatedEnv, prepareRoot } from "../test/daemon-fixture.ts";

test("修改端口和知识库后，工具、链接与本地文件仍指向正在运行的服务", async () => {
  const root = mkdtempSync(join(tmpdir(), "ownward-dashboard-runtime-"));
  try {
    const dirs = prepareRoot(root);
    const activeVault = join(dirs.home, "active-vault"), nextVault = join(dirs.home, "next-vault");
    for (const path of [activeVault, nextVault]) mkdirSync(path);
    writeFileSync(join(dirs.config, "config.json"), JSON.stringify({ vault: { root: activeVault } }));
    const script = `
      import { readFileSync, realpathSync } from "fs";
      import { join } from "path";
      import { startServer } from "./server.ts";
      import { DATA, dashboardPort, workbenchUrl } from "./util.ts";
      import { agentToolsFile } from "./agent-tools.ts";
      import { grantAgentTools } from "./agent-mcp.ts";
      import { refreshGrantedToolAddress } from "./agent-tool-address.ts";
      import { patternFor } from "./approval.ts";
      import { policyConfig } from "./kernel/sessions/approval-sweep.ts";
      import { resolveAllowedLocalRoots } from "./local-files.ts";
      import { applyConfigPatches } from "./config/index.ts";
      import { loadAgentTools } from "./agent-tool-registry.ts";
      await loadAgentTools();
      const srv = startServer({ port: 0 });
      const live = srv.port, pending = live === 4722 ? 4723 : 4722;
      const nextVault = join(process.env.HOME, "next-vault");
      applyConfigPatches({
        merge: { dashboard: { port: pending }, vault: { root: nextVault } },
        confirmations: ["dashboard-origin-change", "high-risk-setting"]
      });
      const roots = resolveAllowedLocalRoots();
      const read = () => JSON.parse(readFileSync(agentToolsFile(DATA, "test"), "utf8"));
      grantAgentTools("test");
      const before = read();
      const active = dashboardPort() === live && before.url === "http://127.0.0.1:" + live + "/mcp/agent"
        && workbenchUrl() === "http://localhost:" + live + "/";
      const vault = roots.includes(realpathSync(join(process.env.HOME, "active-vault"))) && !roots.includes(realpathSync(nextVault));
      const ports = policyConfig({}, dashboardPort(), pending).selfPorts;
      const protectedPorts = [live, pending, 4517].every(port => ports.includes(port)
        && patternFor("Bash", { command: "curl http://127.0.0.1:" + port + "/api/state" })?.pattern === "ownward api");
      await srv.stop(true);
      // 队列自动续聊不一定重新签发授权，模拟这一条路径。
      refreshGrantedToolAddress(DATA, "test");
      const after = read();
      const rotated = grantAgentTools("test");
      const updated = !rotated && dashboardPort() === pending && after.url === "http://127.0.0.1:" + pending + "/mcp/agent"
        && after.token === before.token && !grantAgentTools("test");
      console.log(JSON.stringify({ active, vault, updated, protectedPorts }));
      process.exit(0);
    `;
    const proc = Bun.spawn([process.execPath, "-e", script], {
      cwd: import.meta.dir, env: isolatedEnv(dirs, { OWNWARD_TEST: "1" }), stdout: "pipe", stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect(code, err).toBe(0);
    expect(JSON.parse(out.trim().split("\n").at(-1)!)).toEqual({ active: true, vault: true, updated: true, protectedPorts: true });
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 15_000);
