import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isolatedEnv, prepareRoot } from "../test/daemon-fixture.ts";
import {
  forkGuideHtml,
  forkGuideResponse,
  modelCapabilitiesHtml,
  modelCapabilitiesResponse,
  quotaGuideHtml,
  quotaGuideResponse,
} from "./shared-info-pages.ts";
import {
  SHARED_FIXTURE_AGY,
  SHARED_FIXTURE_CATALOG,
  SHARED_FIXTURE_NOW,
  SHARED_FIXTURE_USAGE,
  sharedInfoFixture,
} from "../scripts/shared-pages-fixture.ts";

test("三份只读 v1 契约样例均由生产渲染器生成，不含链接或脚本", async () => {
  const { server } = sharedInfoFixture(() => "0");
  try {
    const quotaRes = await fetch(new URL("/api/providers/quota-guide-page?v=1&lang=zh&provider=codex", server.url));
    expect(quotaRes.headers.get("cache-control")).toBe("no-store");
    expect(quotaRes.headers.get("x-content-type-options")).toBe("nosniff");
    const quotaJson = await quotaRes.json() as { version: number; html: string };
    const quotaSample = await Bun.file(join(import.meta.dir, "../test/contract/payloads/quota_guide_page.json")).json();
    expect(quotaJson).toEqual(quotaSample);
    expect(quotaJson.html).toContain("Codex 额度说明");
    expect(quotaJson.html).toContain("5h 已用 35%");
    expect(quotaJson.html).not.toContain("<a ");
    expect(quotaJson.html).not.toContain("<script");

    const capRes = await fetch(new URL("/api/providers/model-capabilities-page?v=1&lang=zh&provider=codex", server.url));
    expect(capRes.headers.get("cache-control")).toBe("no-store");
    const capJson = await capRes.json() as { version: number; html: string };
    const capSample = await Bun.file(join(import.meta.dir, "../test/contract/payloads/model_capabilities_page.json")).json();
    expect(capJson).toEqual(capSample);
    expect(capJson.html).toContain("Codex 模型能力详情");
    expect(capJson.html).toContain("支持 Fast（Fast）");
    expect(capJson.html).toContain("上下文 1M");
    expect(capJson.html).not.toContain("<a ");
    expect(capJson.html).not.toContain("<script");

    const forkRes = await fetch(new URL("/api/providers/fork-guide-page?v=1&lang=zh&provider=codex&tier=priority", server.url));
    expect(forkRes.headers.get("cache-control")).toBe("no-store");
    expect(forkRes.headers.get("x-content-type-options")).toBe("nosniff");
    const forkJson = await forkRes.json() as { version: number; html: string };
    const forkSample = await Bun.file(join(import.meta.dir, "../test/contract/payloads/fork_guide_page.json")).json();
    expect(forkJson).toEqual(forkSample);
    expect(forkJson.html).toContain("Codex 会话分叉说明");
    expect(forkJson.html).toContain("上下文继承与独立执行");
    expect(forkJson.html).toContain("共用工作目录警示");
    expect(forkJson.html).toContain("inheritCodexServiceTier");
    expect(forkJson.html).toContain("SESSION_FORK_TIER_CHANGED");
    expect(forkJson.html).toContain("providers.codex.fork");
    expect(forkJson.html).not.toContain("<a ");
    expect(forkJson.html).not.toContain("<script");
  } finally {
    server.stop(true);
  }
});

test("协议、方法、provider 白名单与取数期间关闭均按严格状态码拒绝", async () => {
  let enabled = true;
  let usageCalls = 0;
  let agyCalls = 0;
  let catalogCalls = 0;

  const callQuota = (q: string, method = "GET") => quotaGuideResponse(
    new Request("https://host.invalid/api/providers/quota-guide-page" + q, { method }),
    () => enabled,
    {
      readUsage: async () => { usageCalls++; enabled = false; return SHARED_FIXTURE_USAGE; },
      readAgy: async () => { agyCalls++; return SHARED_FIXTURE_AGY; },
      timezone: () => "Asia/Shanghai",
      now: () => SHARED_FIXTURE_NOW,
    },
  );

  expect((await callQuota("")).status).toBe(406);
  expect((await callQuota("?v=2")).status).toBe(406);
  expect((await callQuota("?v=1", "POST")).status).toBe(405);
  expect((await callQuota("?v=1&provider=evil")).status).toBe(400);
  expect(usageCalls).toBe(0);
  expect(agyCalls).toBe(0);
  // 查 codex 绝不阻塞式调用 agy，且取数期间关闭后立即返回 404
  expect((await callQuota("?v=1&provider=codex")).status).toBe(404);
  expect(usageCalls).toBe(1);
  expect(agyCalls).toBe(0);

  enabled = true;
  const agyRes = await callQuota("?v=1&provider=agy&lang=en");
  expect(agyRes.status).toBe(200);
  expect(agyCalls).toBe(1);
  expect(usageCalls).toBe(1);
  const agyBody = await agyRes.json() as { version: number; html: string };
  expect(agyBody.html).toContain("AGY Quota Guide");
  expect(agyBody.html).toContain("Gemini · 5h used 18%");

  const callCap = (q: string, method = "GET") => modelCapabilitiesResponse(
    new Request("https://host.invalid/api/providers/model-capabilities-page" + q, { method }),
    () => enabled,
    async () => { catalogCalls++; enabled = false; return SHARED_FIXTURE_CATALOG; },
  );
  expect((await callCap("?v=2")).status).toBe(406);
  expect((await callCap("?v=1", "POST")).status).toBe(405);
  expect((await callCap("?v=1&provider=unknown")).status).toBe(400);
  expect(catalogCalls).toBe(0);
  expect((await callCap("?v=1&provider=claude")).status).toBe(404);
  expect(catalogCalls).toBe(1);

  enabled = true;
  let forkResolveCalls = 0;
  const callFork = (q: string, method = "GET") => forkGuideResponse(
    new Request("https://host.invalid/api/providers/fork-guide-page" + q, { method }),
    () => enabled,
    async () => { forkResolveCalls++; return { codexForkEnabled: false }; },
  );
  expect((await callFork("")).status).toBe(400);
  expect((await callFork("?v=2")).status).toBe(400);
  expect((await callFork("?v=1", "POST")).status).toBe(405);
  expect((await callFork("?v=1&provider=agy")).status).toBe(400);
  expect((await callFork("?v=1&provider=evil")).status).toBe(400);
  expect((await callFork("?v=1&provider=codex&tier=fast")).status).toBe(400);
  expect(forkResolveCalls).toBe(0);

  const forkEn = await callFork("?v=1&lang=en&provider=codex&tier=default");
  expect(forkEn.status).toBe(200);
  const forkEnBody = await forkEn.json() as { version: number; html: string };
  expect(forkEnBody.html).toContain("Codex Session Fork Guide");
  expect(forkEnBody.html).toContain("Standard (default)");
  expect(forkEnBody.html).toContain("Disabled");

  enabled = true;
  const callForkToggleOff = (q: string) => forkGuideResponse(
    new Request("https://host.invalid/api/providers/fork-guide-page" + q),
    () => enabled,
    async () => { enabled = false; return { codexForkEnabled: true }; },
  );
  expect((await callForkToggleOff("?v=1&provider=claude")).status).toBe(404);
});

test("动态文本全部转义，超限响应返回 422", async () => {
  const dirtyUsage = {
    claude: null,
    codex: {
      windows: [{ label: "5h", seconds: 18_000, percent: 12 }],
      plan: '<script>alert(1)</script><a href="https://evil.test">x</a>',
      fetchedAt: "2026-12-30T03:58:00Z",
      nonDefaultAccount: true as const,
    },
  };
  const qHtml = quotaGuideHtml({ provider: "codex", usage: dirtyUsage, timezone: "Asia/Shanghai", now: SHARED_FIXTURE_NOW }, false);
  expect(qHtml).toContain("&lt;script&gt;");
  expect(qHtml).toContain("非默认 CODEX_HOME");
  expect(qHtml).not.toContain("<script>");
  expect(qHtml).not.toContain("<a ");

  const dirtyCatalog = {
    ...SHARED_FIXTURE_CATALOG,
    codex: {
      ...SHARED_FIXTURE_CATALOG.codex,
      models: [{
        ...SHARED_FIXTURE_CATALOG.codex.models[0]!,
        displayName: "Bad <input onfocus=alert(1)>",
        description: "Desc <iframe>x</iframe>",
      }],
    },
  };
  const cHtml = modelCapabilitiesHtml(dirtyCatalog, { provider: "codex", en: true });
  expect(cHtml).toContain("Bad &lt;input onfocus=alert(1)&gt;");
  expect(cHtml).toContain("Desc &lt;iframe&gt;x&lt;/iframe&gt;");

  const fHtml = forkGuideHtml({
    provider: "codex",
    tier: "priority",
    codexForkEnabled: true,
    hostLabel: '<script>alert(1)</script><a href="https://evil.test">x</a>',
  }, false);
  expect(fHtml).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  expect(fHtml).not.toContain("<script>");
  expect(fHtml).not.toContain("<a ");
  const allowedTags = new Set(["main", "h1", "h2", "p", "strong", "span", "small", "section"]);
  for (const sample of [fHtml, forkGuideHtml({ provider: "pi" }, true)]) {
    const bodyPart = sample.replace(/^<style>[^<]*<\/style>/, "");
    for (const part of bodyPart.split("<").slice(1)) {
      const tag = part.slice(0, part.indexOf(">")).replace(/^\//, "");
      expect(allowedTags.has(tag)).toBe(true);
    }
  }

  const hugeCatalog = {
    ...SHARED_FIXTURE_CATALOG,
    codex: {
      ...SHARED_FIXTURE_CATALOG.codex,
      models: Array.from({ length: 400 }, (_, i) => ({
        ...SHARED_FIXTURE_CATALOG.codex.models[0]!,
        slug: `gpt-huge-${i}`,
        description: "x".repeat(200),
      })),
    },
  };
  const oversize = await modelCapabilitiesResponse(
    new Request("https://host.invalid/api/providers/model-capabilities-page?v=1&provider=codex"),
    () => true,
    async () => hugeCatalog,
  );
  expect(oversize.status).toBe(422);
});

test("真实 HTTP 入口需要远程鉴权，支持热启停且不破坏旧客户端目录与额度字段", async () => {
  const root = mkdtempSync(join(tmpdir(), "ownward-shared-info-http-"));
  try {
    const dirs = prepareRoot(root);
    const home = join(dirs.home, ".codex");
    mkdirSync(home);
    writeFileSync(join(home, "models_cache.json"), JSON.stringify({
      models: [{ slug: "gpt-test", display_name: "Test <b>Safe</b>", visibility: "list" }],
    }));
    const script = `
      import { DATA, cfg } from "./src/util.ts";
      import { startServer } from "./src/server.ts";
      import { SessionRepository } from "./src/sessions/repository.ts";
      const serve = Bun.serve;
      Bun.serve = opts => serve({ ...opts, hostname: "127.0.0.1" });
      cfg.dashboard = { ...cfg.dashboard, listen: "all" };
      cfg.labs = {};
      cfg.providers = { codex: { enabled: true, fork: true }, "claude-code": { enabled: false } };
      cfg.architecture = { ...cfg.architecture, allowedRoots: [DATA] };
      new SessionRepository(DATA).reserve({ taskId: "t-fork", providerId: "codex", cwd: DATA });
      const server = startServer({ port: 0 });
      const token = (await Bun.file(process.env.OWNWARD_DATA_ROOT + "/secrets/api-token.txt").text()).trim();
      const call = (p, auth = true) => fetch("http://127.0.0.1:" + server.port + p,
        { headers: { "x-forwarded-for": "192.0.2.2", ...(auth ? { Authorization: "Bearer " + token } : {}) } });
      const catOff = await (await call("/api/providers/catalog")).json();
      const usageOff = await (await call("/api/usage")).json();
      const devOff = await (await call("/api/dev/messages?id=t-fork")).json();
      const qOff = (await call("/api/providers/quota-guide-page?v=1&lang=zh&provider=codex")).status;
      const cOff = (await call("/api/providers/model-capabilities-page?v=1&lang=zh&provider=codex")).status;
      const fOff = (await call("/api/providers/fork-guide-page?v=1&lang=zh&provider=codex&tier=priority")).status;
      cfg.labs.sharedInfoPages = true;
      const qDenied = (await call("/api/providers/quota-guide-page?v=1&lang=zh&provider=codex", false)).status;
      const cDenied = (await call("/api/providers/model-capabilities-page?v=1&lang=zh&provider=codex", false)).status;
      const fDenied = (await call("/api/providers/fork-guide-page?v=1&lang=zh&provider=codex", false)).status;
      const fBadVer = (await call("/api/providers/fork-guide-page?v=2&lang=zh&provider=codex")).status;
      const catOn = await (await call("/api/providers/catalog")).json();
      const usageOn = await (await call("/api/usage")).json();
      const devOn = await (await call("/api/dev/messages?id=t-fork")).json();
      const qPage = await (await call("/api/providers/quota-guide-page?v=1&lang=zh&provider=codex")).json();
      const cPage = await (await call("/api/providers/model-capabilities-page?v=1&lang=zh&provider=codex")).json();
      const fPage = await (await call("/api/providers/fork-guide-page?v=1&lang=zh&provider=codex&tier=priority")).json();
      cfg.labs.sharedInfoPages = false;
      const qRollback = (await call("/api/providers/quota-guide-page?v=1&lang=zh&provider=codex")).status;
      const cRollback = (await call("/api/providers/model-capabilities-page?v=1&lang=zh&provider=codex")).status;
      const fRollback = (await call("/api/providers/fork-guide-page?v=1&lang=zh&provider=codex")).status;
      server.stop(true);
      console.log(JSON.stringify({
        qOff, cOff, fOff, qDenied, cDenied, fDenied, fBadVer, qRollback, cRollback, fRollback,
        catOffFlag: catOff.sharedInfoPages ?? null,
        usageOffFlag: usageOff.quotaGuidePage ?? null,
        devOffFlag: devOff.forkGuidePage ?? null,
        catOnFlag: catOn.sharedInfoPages ?? null,
        usageOnFlag: usageOn.quotaGuidePage ?? null,
        devOnFlag: devOn.forkGuidePage ?? null,
        sameModels: JSON.stringify(catOff.codex.models) === JSON.stringify(catOn.codex.models),
        qPage, cPage, fPage,
      }));
      process.exit(0);
    `;
    const proc = Bun.spawn([process.execPath, "-e", script], {
      cwd: join(import.meta.dir, ".."),
      env: isolatedEnv(dirs),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
    expect(code, err).toBe(0);
    const { qPage, cPage, fPage, ...res } = JSON.parse(out.trim().split("\n").at(-1)!);
    expect(res).toEqual({
      qOff: 404,
      cOff: 404,
      fOff: 404,
      qDenied: 401,
      cDenied: 401,
      fDenied: 401,
      fBadVer: 400,
      qRollback: 404,
      cRollback: 404,
      fRollback: 404,
      catOffFlag: null,
      usageOffFlag: null,
      devOffFlag: null,
      catOnFlag: { modelCapabilities: "v1", quotaGuide: "v1", forkGuide: "v1" },
      usageOnFlag: "v1",
      devOnFlag: "v1",
      sameModels: true,
    });
    expect(qPage.version).toBe(1);
    expect(qPage.html).toContain("Codex 额度说明");
    expect(cPage.version).toBe(1);
    expect(cPage.html).toContain("Test &lt;b&gt;Safe&lt;/b&gt;");
    expect(fPage.version).toBe(1);
    expect(fPage.html).toContain("Codex 会话分叉说明");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
