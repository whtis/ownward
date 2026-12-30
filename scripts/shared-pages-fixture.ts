// 只读共享信息页测试站，始终绑定回环。复用产品页渲染函数，固定目录/额度与客户端构建，热换页面内容。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AgyUsage } from "../src/agy-usage.ts";
import type { ProviderCatalog } from "../src/provider-catalog.ts";
import type { ProvidersUsage } from "../src/provider-usage.ts";
import { forkGuideResponse, modelCapabilitiesResponse, quotaGuideResponse } from "../src/shared-info-pages.ts";

export const SHARED_FIXTURE_NOW = Date.parse("2026-12-30T04:00:00Z");

export const SHARED_FIXTURE_CATALOG: ProviderCatalog = {
  claude: {
    label: "Claude Code",
    source: "cli-help+account",
    models: ["sonnet", "opus"],
    efforts: ["low", "medium", "high"],
    defaultModel: "sonnet",
    defaultEffort: "high",
    handoffModel: "sonnet",
    handoffEffort: "high",
    cliDefault: { model: "sonnet", effort: "high" },
    modelInfo: {
      sonnet: { displayName: "Claude Sonnet", description: "Balanced coding model" },
      opus: { displayName: "Claude Opus", description: "Deep reasoning model" },
    },
  },
  codebuddy: {
    label: "CodeBuddy",
    source: "disabled",
    reason: "providers.codebuddy.enabled 未开启，未探测 CLI",
    models: [],
    efforts: ["low", "medium", "high"],
    defaultModel: "",
    defaultEffort: "",
    handoffModel: "",
    handoffEffort: "",
  },
  agy: {
    label: "Antigravity",
    source: "cli-models",
    models: ["gemini-neon"],
    efforts: ["low", "medium", "high", "xhigh"],
    defaultModel: "gemini-neon",
    defaultEffort: "high",
    handoffModel: "gemini-neon",
    handoffEffort: "high",
    cliDefault: { model: "gemini-neon", effort: "high" },
    modelEfforts: { "gemini-neon": ["low", "medium", "high", "xhigh"] },
    modelInfo: { "gemini-neon": { displayName: "Gemini Neon", defaultEffort: "high" } },
  },
  pi: {
    label: "pi",
    source: "disabled",
    reason: "providers.pi.enabled 未开启，未探测 CLI",
    models: [],
    efforts: ["off", "low", "medium", "high"],
    defaultModel: "",
    defaultEffort: "",
    handoffModel: "",
    handoffEffort: "",
  },
  enabled: { claude: true, codex: true, agy: true, codebuddy: false, pi: false },
  codex: {
    label: "Codex",
    source: "cli-models",
    fetchedAt: "2026-12-30T03:55:00Z",
    defaultModel: "gpt-test",
    defaultEffort: "high",
    handoffModel: "gpt-test",
    handoffEffort: "high",
    cliDefault: { model: "gpt-test", effort: "high" },
    serviceTier: { preference: "default", effective: "default", cli: null, source: "ownward" },
    models: [
      {
        slug: "gpt-test",
        displayName: "GPT Test",
        description: "Primary flagship model",
        efforts: ["low", "high"],
        defaultEffort: "high",
        fast: { name: "Fast", description: "Priority tier" },
        contextWindow: 1_000_000,
      },
      {
        slug: "gpt-mini",
        displayName: "GPT Mini",
        description: "Compact helper model",
        efforts: ["low"],
        defaultEffort: "low",
        fast: null,
        contextWindow: 200_000,
      },
    ],
  },
};

export const SHARED_FIXTURE_USAGE: ProvidersUsage = {
  claude: {
    windows: [
      { label: "5h", seconds: 18_000, percent: 24, resetsAt: "2026-12-30T08:00:00Z" },
      { label: "周", seconds: 604_800, percent: 62, resetsAt: "2027-01-05T00:00:00Z" },
    ],
    fetchedAt: "2026-12-30T03:58:00Z",
  },
  codex: {
    windows: [
      { label: "5h", seconds: 18_000, percent: 35, resetsAt: "2026-12-30T07:30:00Z" },
      { label: "周", seconds: 604_800, percent: 71, resetsAt: "2027-01-04T00:00:00Z" },
    ],
    plan: "plus",
    fetchedAt: "2026-12-30T03:58:00Z",
  },
};

export const SHARED_FIXTURE_AGY: AgyUsage = {
  status: "ok",
  windows: [
    { group: "Gemini", label: "5h", seconds: 18_000, percent: 18, resetsAt: "2026-12-30T08:30:00Z" },
    { group: "Claude/GPT", label: "周", seconds: 604_800, percent: 45, resetsAt: "2027-01-03T00:00:00Z" },
  ],
  fetchedAt: "2026-12-30T03:58:00Z",
};

const engine = { provider: "codex", model: "gpt-test", effort: "high" };
const pilotCard = {
  id: "pilot-task",
  kind: "task",
  title: "验收分叉说明共享页",
  headline: "验收分叉说明共享页",
  who: { roleName: "研发", project: "ownward" },
  column: "done",
  reason: "",
  pending: 0,
  nodes: [],
  conclusion: "已准备就绪",
  lastAt: SHARED_FIXTURE_NOW - 60_000,
  startedAt: "2026-12-30T03:50:00Z",
  links: { sessionId: "pilot-task" },
  seen: true,
  fresh: false,
  acts: [],
};

export function sharedInfoFixture(revision: () => string, port = 0, requireBearer = false) {
  const writes: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    async fetch(req) {
      const url = new URL(req.url);
      const p = url.pathname;
      if (req.method === "POST" && (p === "/api/ui/lang" || p === "/api/presence")) return Response.json({ ok: true });
      if (req.method !== "GET") {
        writes.push(p);
        return new Response(null, { status: 405 });
      }
      const rev = revision();
      const json = (v: unknown) => Response.json(v, { headers: { "Cache-Control": "no-store" } });
      if (p === "/test/status") return json({ writes });
      if (p === "/api/state") {
        return json({
          now: new Date(SHARED_FIXTURE_NOW).toISOString(),
          pid: 1,
          queue: 0,
          assistantName: "Ownward",
          hostName: "Pilot",
          timezone: "Asia/Shanghai",
          assistantEngine: engine,
          activeEngine: engine,
          dispatchDefaults: engine,
          labs: { rooms: false, draftModelPage: false, sharedInfoPages: !["off", "old"].includes(rev) },
        });
      }
      if (p === "/api/usage") {
        const flag = ["off", "old"].includes(rev) ? {} : { quotaGuidePage: rev === "unsupported" ? "v2" : "v1" };
        if (url.searchParams.get("provider") === "agy") return json({ ok: true, agy: SHARED_FIXTURE_AGY, ...flag });
        return json({ ok: true, ...SHARED_FIXTURE_USAGE, ...flag });
      }
      if (p === "/api/providers/catalog") {
        const flag = ["off", "old"].includes(rev)
          ? {}
          : {
            sharedInfoPages: {
              modelCapabilities: rev === "unsupported" ? "v2" : "v1",
              quotaGuide: rev === "unsupported" ? "v2" : "v1",
              forkGuide: rev === "unsupported" ? "v2" : "v1",
            },
          };
        return json({ ...SHARED_FIXTURE_CATALOG, ...flag });
      }
      if (p === "/api/providers/quota-guide-page" || p === "/api/providers/model-capabilities-page" || p === "/api/providers/fork-guide-page") {
        if (requireBearer && req.headers.get("Authorization") !== "Bearer pilot-test") {
          return new Response(null, { status: 401 });
        }
        if (rev === "bad") return json({ version: 1, html: '<style></style><main><a href="https://evil.test">bad</a></main>' });
        const enabled = () => !["old", "off"].includes(rev);
        const response = p === "/api/providers/quota-guide-page"
          ? await quotaGuideResponse(req, enabled, {
            readUsage: async () => SHARED_FIXTURE_USAGE,
            readAgy: async () => SHARED_FIXTURE_AGY,
            timezone: () => "Asia/Shanghai",
            now: () => SHARED_FIXTURE_NOW,
          })
          : p === "/api/providers/model-capabilities-page"
            ? await modelCapabilitiesResponse(req, enabled, async () => SHARED_FIXTURE_CATALOG)
            : await forkGuideResponse(req, enabled, () => ({ codexForkEnabled: true }));
        if (!response.ok || !["1", "2"].includes(rev)) return response;
        const page = await response.json() as { version: number; html: string };
        page.html = page.html.replace("</h1>", " · A</h1>");
        if (rev === "2") page.html = page.html.replace("<p>", "<p>Preview B</p><p>");
        return json(page);
      }
      if (p === "/api/work/items") {
        return json({
          ok: true,
          items: [pilotCard],
          columns: { "needs-you": 0, running: 0, done: 1 },
          generatedAt: new Date(SHARED_FIXTURE_NOW).toISOString(),
        });
      }
      if (p === "/api/work/items/pilot-task") {
        return json({
          ok: true,
          card: pilotCard,
          item: {
            id: "pilot-task",
            title: "验收分叉说明共享页",
            task: "验收分叉说明共享页",
            roleName: "研发",
            roleId: "dev",
            project: "ownward",
            projectDir: "/repo",
            branch: "ownward/pilot-task",
            kind: "task",
            status: "exited",
            exitCode: 0,
            startedAt: "2026-12-30T03:50:00Z",
            endedAt: "2026-12-30T03:51:00Z",
            pending: 0,
            turn: "idle",
            final: "已准备就绪",
          },
        });
      }
      if (p === "/api/dev/messages") {
        const flag = ["off", "old"].includes(rev) ? {} : { forkGuidePage: rev === "unsupported" ? "v2" : "v1" };
        return json({
          messages: [
            { role: "user", text: "你好", ts: "2026-12-30T03:50:00Z" },
            { role: "assistant", text: "已准备就绪", ts: "2026-12-30T03:51:00Z" },
          ],
          turn: "idle",
          alive: false,
          partial: "",
          pending: [],
          queued: [],
          backend: "codex",
          providerId: "codex",
          model: "gpt-test",
          effort: "high",
          codexServiceTier: "priority",
          control: "ownward",
          operability: "active",
          cwd: "/repo",
          ...flag,
        });
      }
      if (p === "/api/events") return new Response(": pilot\n\n", { headers: { "Content-Type": "text/event-stream" } });
      if (p === "/api/assistant") return json({ messages: [], busy: [], orphans: [], activity: [], replyEngine: engine, name: "Ownward", mode: "session" });
      if (p === "/api/engine/active") return json({ ok: true, activeEngine: engine });
      if (p === "/api/dev/recent") return json([]);
      if (p.startsWith("/api/")) return json({ ok: true, items: [], sessions: [], roles: [], decisions: [], providers: [] });
      if (p === "/" || /^\/[\w.-]+\.(js|css|png|ico|svg|webmanifest)$/.test(p)) {
        for (const dir of ["dist", "public"]) {
          const asset = Bun.file(join(import.meta.dir, "../web", dir, p === "/" ? "index.html" : p));
          if (await asset.exists()) return new Response(asset);
        }
      }
      return new Response(null, { status: 404 });
    },
  });
  return { server, writes };
}

if (import.meta.main) {
  const [, , port, file] = Bun.argv;
  if (!file || !/^\d+$/.test(port)) throw Error("usage: bun scripts/shared-pages-fixture.ts PORT REVISION_FILE [--android]");
  const { server } = sharedInfoFixture(() => {
    try { return readFileSync(file, "utf8").trim(); } catch { return "0"; }
  }, Number(port), Bun.argv.includes("--android"));
  console.log(server.url.href);
}
