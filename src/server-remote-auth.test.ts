import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { isolatedEnv, prepareRoot } from "../test/daemon-fixture.ts";

describe("listen=all remote authentication", () => {
  test("browser session boundary rejects cross-origin CSRF before native user presence", async () => {
    const { browserControlSession, isBrowserApprovalRequest } = await import("./server.ts");
    const headers = { cookie: "ownward_ui_session=" + "a".repeat(64), origin: "http://127.0.0.1:4517", "sec-fetch-site": "same-origin" };
    const request = new Request("http://127.0.0.1:4517/api/skills/approvals", { method: "POST", headers });
    expect(browserControlSession(request)).toMatch(/^[a-f0-9]{64}$/);
    expect(isBrowserApprovalRequest(request)).toBe(true);
    expect(isBrowserApprovalRequest(new Request(request.url, { method: "POST", headers: { ...headers, origin: "https://attacker.example" } }))).toBe(false);
    expect(isBrowserApprovalRequest(new Request(request.url, { method: "POST", headers: { cookie: headers.cookie } }))).toBe(false);
  });

  test("config and skills writes are gated by humanWriteDenial", () => {
    const source = readFileSync(join(import.meta.dir, "server.ts"), "utf8");
    const block = source.slice(source.indexOf("const configResponse"), source.indexOf("if (skillsResponse)"));
    expect(block).toContain("routeConfig");
    expect(block).toContain("routeSkills");
    expect(block.match(/humanWriteDenial:\s*\(\)\s*=>\s*humanWriteDenial\(req,\s*\{\s*tokenAuthed\s*\}\)/g)?.length).toBe(2);
  });

  test("rate-limit keys trust XFF only from an exact loopback peer", async () => {
    const { remoteRateLimitKey } = await import("./server.ts");
    expect(remoteRateLimitKey("127.0.0.1", "198.51.100.1, 203.0.113.2")).toBe("203.0.113.2");
    expect(remoteRateLimitKey("127.0.0.1", "malformed, 198.51.100.1")).toBe("198.51.100.1");
    expect(remoteRateLimitKey("::ffff:127.0.0.1", "2001:db8::1")).toBe("2001:db8::1");
    expect(remoteRateLimitKey("127.0.0.1", "unknown")).toBe("127.0.0.1");
    expect(remoteRateLimitKey("127.0.0.1", "198.51.100.1, malformed")).toBe("127.0.0.1");
    expect(remoteRateLimitKey("198.51.100.8", "203.0.113.9")).toBe("198.51.100.8");
  });

  test("only a genuine local direct request bypasses token authentication", async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), "ownward-remote-auth-"));
    const script = `
      import { readFileSync } from "fs";
      import { join } from "path";
      import { cfg } from ${JSON.stringify(join(import.meta.dir, "util.ts"))};
      const reservation = Bun.serve({ port: 0, fetch: () => new Response() });
      const port = reservation.port;
      reservation.stop(true);
      cfg.dashboard = { ...(cfg.dashboard || {}), port, listen: "all" };
      cfg.verticals = { ...(cfg.verticals || {}), dev: { enabled: false }, strategy: { enabled: false }, externalPaths: [] };
      const { startServer } = await import(${JSON.stringify(join(import.meta.dir, "server.ts"))});
      const server = startServer(), base = "http://127.0.0.1:" + server.port;
      const token = readFileSync(join(process.env.OWNWARD_DATA_ROOT, "secrets/api-token.txt"), "utf8").trim();
      // 整套测试并行跑、机器很忙时，偶尔一次请求会被 ECONNRESET（传输层抖动，不是这里要验的状态码）：
      // 只对连接级错误重试，状态码一律原样返回，断言一个都不放松
      const call = async (headers = {}, path = "/api/state", method = "GET") => {
        for (let attempt = 1; ; attempt++) {
          try { return (await fetch(base + path, { headers, method })).status; }
          catch (error) { if (attempt >= 3 || !/ECONNRESET|ECONNREFUSED|socket/i.test(String(error?.code ?? error))) throw error; await Bun.sleep(50); }
        }
      };
      const proxyHeaders = [
        { forwarded: "for=203.0.113.9" },
        { "x-forwarded-for": "203.0.113.9" },
        { "x-forwarded-host": "remote.example" },
        { "x-forwarded-proto": "https" },
        { "x-real-ip": "203.0.113.9" },
      ];
      const forcedAuth = [];
      for (const headers of proxyHeaders) forcedAuth.push(await call(headers));
      for (let i = 0; i < 40; i++) await call({ "x-forwarded-for": "malformed, 198.51.100.1", authorization: "Bearer wrong" });
      const result = {
        local: await call(),
        localBadOrigin: await call({ origin: "https://attacker.example" }, "/api/config/validate", "POST"),
        localGoodOrigin: await call({ origin: "http://127.0.0.1:" + server.port }, "/api/config/validate", "POST"),
        localNoOrigin: await call({}, "/api/config/validate", "POST"),
        rebound: await call({ host: "attacker.example" }),
        reboundAuthed: await call({ host: "attacker.example", authorization: "Bearer " + token }),
        proxied: await call({ "x-forwarded-for": "203.0.113.9" }),
        proxiedAuthed: await call({ "x-forwarded-for": "203.0.113.9", authorization: "Bearer " + token }),
        blockedClient: await call({ "x-forwarded-for": "malformed, 198.51.100.1" }),
        otherClientBare: await call({ "x-forwarded-for": "198.51.100.2" }),
        otherClientAuthed: await call({ "x-forwarded-for": "198.51.100.2", authorization: "Bearer " + token }),
        forcedAuth,
      };
      server.stop(true);
      console.log(JSON.stringify(result));
      process.exit(0);
    `;
    const proc = Bun.spawn([process.execPath, "-e", script], {
      env: { ...process.env, OWNWARD_DATA_ROOT: dataRoot }, stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
    ]);
    try {
      expect(exitCode, stderr).toBe(0);
      expect(JSON.parse(stdout.trim().split("\n").at(-1)!)).toEqual({
        local: 200,
        localBadOrigin: 403,
        localGoodOrigin: 400,
        localNoOrigin: 400,
        rebound: 401,
        reboundAuthed: 200,
        proxied: 401,
        proxiedAuthed: 200,
        blockedClient: 429,
        otherClientBare: 401,
        otherClientAuthed: 200,
        forcedAuth: [401, 401, 401, 401, 401],
      });
      expect(readFileSync(join(dataRoot, "secrets/api-token.txt"), "utf8").trim()).not.toBe("");
    } finally {
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });

  // 评审第 2 条：本机无 Origin 的请求（curl / agent）不能作答审批、切全部放行、往任务里塞「用户的决定」
  test("人工写接口：路由表 + 页面会话 / token 才放行", async () => {
    const { isHumanOnlyRoute, humanWriteDenial } = await import("./server.ts");
    for (const p of ["/api/decisions/t1%3Ar1", "/api/dev/approval-mode", "/api/dev/set-access", "/api/work/items/t1%231/note", "/api/actions/choose", "/api/assistant/control", "/api/assistant/role-proposal"]) expect(isHumanOnlyRoute("POST", p)).toBe(true);
    expect(isHumanOnlyRoute("GET", "/api/decisions/t1%3Ar1")).toBe(false);
    expect(isHumanOnlyRoute("GET", "/api/decisions")).toBe(false);
    expect(isHumanOnlyRoute("POST", "/api/work/items/seen")).toBe(false);
    const url = "http://127.0.0.1:4517/api/decisions/x";
    expect(humanWriteDenial(new Request(url, { method: "POST" }), { tokenAuthed: false })).toContain("只接受人的操作");
    expect(humanWriteDenial(new Request(url, { method: "POST", headers: { origin: "http://127.0.0.1:4517" } }), { tokenAuthed: false })).not.toBeNull();
    expect(humanWriteDenial(new Request(url, { method: "POST", headers: { cookie: "ownward_ui_session=" + "a".repeat(64), origin: "http://127.0.0.1:4517", "sec-fetch-site": "same-origin" } }), { tokenAuthed: false })).toBeNull();
    expect(humanWriteDenial(new Request(url, { method: "POST" }), { tokenAuthed: true })).toBeNull();
  });

  test("role proposal route requires a signed page session in a normal dev fixture", async () => {
    const root = mkdtempSync(join(tmpdir(), "ownward-proposal-session-"));
    const dirs = prepareRoot(root);
    const script = `
      import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "fs";
      import { join } from "path";
      import { cfg, DATA } from ${JSON.stringify(join(import.meta.dir, "util.ts"))};
      import { registerRoleProposal, roleProposal } from ${JSON.stringify(join(import.meta.dir, "role-proposals.ts"))};
      cfg.dashboard = { ...cfg.dashboard, listen: "all" };
      cfg.verticals = { ...cfg.verticals, dev: { enabled: true }, strategy: { enabled: false }, externalPaths: [] };
      const user = { id: "session-proposal", role: "user", text: "建立设备支持角色", ts: new Date().toISOString() };
      mkdirSync(join(DATA, "assistant"), { recursive: true });
      appendFileSync(join(DATA, "assistant", "thread.jsonl"), JSON.stringify(user) + "\\n");
      registerRoleProposal(user, "org-main", { kind: "domain", name: "设备支持", description: "设备故障排查", dispatch: false });
      const { startServer } = await import(${JSON.stringify(join(import.meta.dir, "server.ts"))});
      const webDist = join(DATA, "web");
      mkdirSync(webDist);
      writeFileSync(join(webDist, "index.html"), "<!doctype html><html><p>dashboard fixture</p></html>");
      const server = startServer({ port: 0, webDist }), base = "http://127.0.0.1:" + server.port;
      try {
        const shell = await fetch(base + "/"); await shell.text();
        const cookie = (shell.headers.get("set-cookie") || "").split(";")[0];
        const token = readFileSync(join(DATA, "secrets", "api-token.txt"), "utf8").trim();
        const page = { cookie, origin: base, "sec-fetch-site": "same-origin" };
        const post = async (headers) => {
          const response = await fetch(base + "/api/assistant/role-proposal", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ id: user.id, action: "dismiss" }) });
          const text = await response.text();
          let body; try { body = JSON.parse(text); } catch { body = text; }
          return { status: response.status, body };
        };
        const forged = "ownward_ui_session=" + "f".repeat(64);
        const tampered = cookie.slice(0, -1) + (cookie.endsWith("0") ? "1" : "0");
        const denied = [];
        for (const headers of [{}, { ...page, cookie: forged }, { ...page, cookie: tampered }, { ...page, origin: "https://attacker.example" }, { cookie, origin: base }]) denied.push((await post(headers)).status);
        const pending = roleProposal(user.id).status;
        const accepted = await post(page);
        const bearer = await post({ authorization: "Bearer " + token });
        console.log(JSON.stringify({ shell: shell.status, signed: /^ownward_ui_session=[0-9a-f]{64}$/.test(cookie), assistant: (await fetch(base + "/api/assistant")).status, denied, pending, accepted, bearer: bearer.status, final: roleProposal(user.id).status }));
      } finally { server.stop(true); }
      process.exit(0);
    `;
    try {
      const proc = Bun.spawn([process.execPath, "-e", script], { cwd: join(import.meta.dir, ".."), env: isolatedEnv(dirs), stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      expect(code, stderr.slice(-1500)).toBe(0);
      expect(JSON.parse(stdout.trim().split("\n").at(-1)!)).toMatchObject({ shell: 200, signed: true, assistant: 200, denied: [403, 403, 403, 403, 403], pending: "pending", accepted: { status: 200, body: { ok: true, proposal: { status: "dismissed" } } }, bearer: 200, final: "dismissed" });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("人工写接口端到端：本机 curl 403 HUMAN_ONLY；带 Bearer / 页面会话 / 远程 token 不挡", async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), "ownward-human-only-"));
    const script = `
      import { mkdirSync, readFileSync, writeFileSync } from "fs";
      import { join } from "path";
      import { cfg } from ${JSON.stringify(join(import.meta.dir, "util.ts"))};
      const reservation = Bun.serve({ port: 0, fetch: () => new Response() });
      const port = reservation.port;
      reservation.stop(true);
      cfg.dashboard = { ...(cfg.dashboard || {}), port, listen: "all" };
      cfg.verticals = { ...(cfg.verticals || {}), dev: { enabled: false }, strategy: { enabled: false }, externalPaths: [] };
      const { startServer } = await import(${JSON.stringify(join(import.meta.dir, "server.ts"))});
      const webDist = join(process.env.OWNWARD_DATA_ROOT, "web");
      mkdirSync(webDist);
      writeFileSync(join(webDist, "index.html"), "<!doctype html><html><p>dashboard fixture</p></html>");
      const server = startServer({ webDist }), base = "http://127.0.0.1:" + server.port;
      const token = readFileSync(join(process.env.OWNWARD_DATA_ROOT, "secrets/api-token.txt"), "utf8").trim();
      const defaultBody = { choice: "allow", remember: "global", id: "t1", mode: "all-access", access: "full" };
      const call = async (path, headers = {}, body = defaultBody) => {
        for (let attempt = 1; ; attempt++) {
          try { const r = await fetch(base + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) }); const t = await r.text(); return r.status + (t.includes("HUMAN_ONLY") ? ":HUMAN_ONLY" : ""); }
          catch (error) { if (attempt >= 3 || !/ECONNRESET|ECONNREFUSED|socket/i.test(String(error?.code ?? error))) throw error; await Bun.sleep(50); }
        }
      };
      const fabricated = { cookie: "ownward_ui_session=" + "b".repeat(64), origin: base, "sec-fetch-site": "same-origin" };
      const shell = await fetch(base + "/", { headers: { cookie: fabricated.cookie } });
      if (!shell.ok) throw new Error("dashboard fixture unavailable");
      const cookie = shell.headers.get("set-cookie")?.split(";")[0];
      if (!cookie) throw new Error("dashboard did not replace old cookie");
      const browser = { ...fabricated, cookie };
      const resetBody = { action: "breaker-reset" };
      const result = {
        curlDecision: await call("/api/decisions/t1%3Ar1"),
        curlMode: await call("/api/dev/approval-mode"),
        curlAccess: await call("/api/dev/set-access"),
        curlNote: await call("/api/work/items/t1/note"),
        curlChoose: await call("/api/actions/choose"),
        curlOrigin: await call("/api/decisions/t1%3Ar1", { origin: base }),
        bearer: (await call("/api/decisions/t1%3Ar1", { authorization: "Bearer " + token })).includes("HUMAN_ONLY"),
        page: (await call("/api/decisions/t1%3Ar1", browser)).includes("HUMAN_ONLY"),
        remote: (await call("/api/decisions/t1%3Ar1", { "x-forwarded-for": "203.0.113.9", authorization: "Bearer " + token })).includes("HUMAN_ONLY"),
        // 恢复熔断也只许人点：agent 裸 curl 不能自己把闸打开
        curlBreakerReset: await call("/api/action", {}, resetBody),
        pageBreakerReset: (await call("/api/action", browser, resetBody)).includes("HUMAN_ONLY"),
      };
      const { breaker } = await import(${JSON.stringify(join(import.meta.dir, "heartbeat-breaker.ts"))});
      const first = breaker.noteFailure("runner", "401 unauthorized").incidentId;
      const contextual = (incidentId) => ({ action: "breaker-reset", incidentId });
      result.curlContext = await call("/api/action", {}, contextual(first));
      result.fabricatedContext = await call("/api/action", fabricated, contextual(first));
      result.fabricatedAssistantControl = await call("/api/assistant/control", fabricated);
      const tampered = { ...browser, cookie: cookie.slice(0, -1) + (cookie.endsWith("0") ? "1" : "0") };
      result.tamperedContext = await call("/api/action", tampered, contextual(first));
      result.badCrossOrigin = await call("/api/action", { ...browser, origin: "https://unrelated.invalid" }, contextual(first));
      result.invalid = await call("/api/action", browser, contextual(null));
      result.first = await call("/api/action", browser, contextual(first));
      result.duplicate = await call("/api/action", browser, contextual(first));
      const next = breaker.noteFailure("runner", "403 forbidden").incidentId;
      result.stale = await call("/api/action", browser, contextual(first));
      result.preserved = breaker.incident("runner").incidentId === next;
      result.bearerReset = await call("/api/action", { authorization: "Bearer " + token }, contextual(next));
      result.curlAssistantControl = await call("/api/assistant/control");
      server.stop(true);
      console.log(JSON.stringify(result));
      process.exit(0);
    `;
    const proc = Bun.spawn([process.execPath, "-e", script], { env: { ...process.env, OWNWARD_DATA_ROOT: dataRoot, OWNWARD_CONFIG_ROOT: dataRoot }, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    try {
      expect(exitCode, stderr).toBe(0);
      expect(JSON.parse(stdout.trim().split("\n").at(-1)!)).toEqual({
        curlDecision: "403:HUMAN_ONLY", curlMode: "403:HUMAN_ONLY", curlAccess: "403:HUMAN_ONLY", curlNote: "403:HUMAN_ONLY", curlChoose: "403:HUMAN_ONLY",
        curlOrigin: "403:HUMAN_ONLY", bearer: false, page: false, remote: false,
        curlBreakerReset: "403:HUMAN_ONLY", pageBreakerReset: false,
        curlContext: "403:HUMAN_ONLY", fabricatedContext: "403:HUMAN_ONLY", fabricatedAssistantControl: "403:HUMAN_ONLY",
        tamperedContext: "403:HUMAN_ONLY", badCrossOrigin: "403", invalid: "400", first: "200", duplicate: "409",
        stale: "409", preserved: true, bearerReset: "200", curlAssistantControl: "403:HUMAN_ONLY",
      });
    } finally { rmSync(dataRoot, { recursive: true, force: true }); }
  });
});
