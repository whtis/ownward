// 只读测试站，始终绑定回环。复用产品页生成函数，固定目录和客户端文件，热换页面内容。
// bun run build:web && bun scripts/draft-model-fixture.ts 48781 /tmp/ow-model-rev
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { draftModelResponse, type DraftCatalog } from "../src/draft-model-page.ts";

const engine = { provider: "codex", model: "gpt-test", effort: "high" };
const catalog: DraftCatalog = {
  codex: {
    label: "Codex", source: "cli-models", fetchedAt: null, defaultModel: engine.model, defaultEffort: engine.effort,
    cliDefault: engine, handoffModel: engine.model, handoffEffort: engine.effort,
    serviceTier: { preference: "default", effective: "default", cli: null, source: "ownward" },
    models: ["gpt-test", "gpt-mini"].map((slug, i) => ({
      slug, displayName: i ? "GPT Mini" : "GPT Test", description: "", efforts: i ? ["low"] : ["low", "high"],
      defaultEffort: i ? "low" : "high", fast: i ? null : { name: "Fast", description: "" }, contextWindow: null,
    })),
  },
  enabled: { codex: true, claude: false, agy: false, codebuddy: false, pi: false },
};

export function draftFixture(revision: () => string, port = 0, requireBearer = false) {
  const writes: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port, async fetch(req) {
    const p = new URL(req.url).pathname;
    // 工作台启动后会主动上报语言和在线状态，测试站吞掉这两项，不落盘。
    if (req.method === "POST" && (p === "/api/ui/lang" || p === "/api/presence")) return Response.json({ ok: true });
    if (req.method !== "GET") {
      writes.push(p);
      return new Response(null, { status: 405 });
    }
    const rev = revision();
    const json = (v: unknown) => Response.json(v, { headers: { "Cache-Control": "no-store" } });
    if (p === "/test/status") return json({ writes });
    if (p === "/api/state") return json({ now: new Date().toISOString(), pid: 1, queue: 0, assistantName: "Ownward",
      hostName: "Pilot", timezone: "Asia/Shanghai", assistantEngine: engine, activeEngine: engine, dispatchDefaults: engine });
    if (p === "/api/providers/catalog") return json(["off", "old"].includes(rev) ? catalog :
      { ...catalog, draftModelPage: rev === "unsupported" ? "v2" : "v1" });
    if (p === "/api/providers/draft-model-page") {
      if (requireBearer && req.headers.get("Authorization") !== "Bearer pilot-test") {
        return new Response(null, { status: 401 });
      }
      if (rev === "bad") return json({ version: 1, html: "<style></style><input type=file>" });
      const response = await draftModelResponse(req, () => !["old", "off"].includes(rev), async () => catalog);
      if (!response.ok || !["1", "2"].includes(rev)) return response;
      const page = await response.json() as { version: number; html: string };
      // 第一次仅改标题，第二次保留标题并增加首行提示，目录与工作台均不变。
      page.html = page.html.replace("</h1>", " · A</h1>");
      if (rev === "2") page.html = page.html.replace("<p>", "<p>Preview B</p><p>");
      return json(page);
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
  } });
  return { server, writes };
}

if (import.meta.main) {
  const [, , port, file] = Bun.argv;
  if (!file || !/^\d+$/.test(port)) throw Error("usage: bun scripts/draft-model-fixture.ts PORT REVISION_FILE [--android]");
  const { server } = draftFixture(() => {
    try { return readFileSync(file, "utf8").trim(); } catch { return "0"; }
  }, Number(port), Bun.argv.includes("--android"));
  console.log(server.url.href);
}
