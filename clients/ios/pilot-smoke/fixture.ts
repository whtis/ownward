// TLS 仅供脚本创建的空白模拟器，客户端仍走正常配对和系统证书验证。
import { draftFixture } from "../../../scripts/draft-model-fixture.ts";
import { modelCapabilitiesResponse, quotaGuideResponse } from "../../../src/shared-info-pages.ts";
import { SHARED_FIXTURE_AGY, SHARED_FIXTURE_CATALOG, SHARED_FIXTURE_NOW, SHARED_FIXTURE_USAGE } from "../../../scripts/shared-pages-fixture.ts";

let rev = "0", pages = 0, infoPages = 0, redirects = 0;
let peerRequests = 0, wrongCredential = 0;
const attempted = new Set<string>();
const { server, writes } = draftFixture(() => rev);
const peer = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  tls: { cert: Bun.file("leaf.pem"), key: Bun.file("leaf.key") },
  fetch(req) {
    peerRequests++;
    if (req.headers.get("Authorization") !== "Bearer pilot-peer") {
      wrongCredential++;
      return new Response(null, { status: 401 });
    }
    const { pathname, search } = new URL(req.url);
    return fetch(server.url.origin + pathname + search, { method: req.method, redirect: "manual" });
  },
});
const proxy = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  tls: { cert: Bun.file("leaf.pem"), key: Bun.file("leaf.key") },
  async fetch(req) {
    const { pathname, search } = new URL(req.url);
    if (pathname.startsWith("/test/")) {
      rev = pathname.slice(6);
      return Response.json({ writes, pages, infoPages, redirects, attempted: [...attempted], peer: peer.url.origin,
        peerRequests, wrongCredential }, { headers: { "Cache-Control": "no-store" } });
    }
    if (pathname === "/redirect-target") redirects++;
    if (req.headers.get("Authorization") !== "Bearer pilot-test") return new Response(null, { status: 401 });
    if (pathname === "/api/state" && rev.startsWith("state-")) {
      attempted.add(rev);
      if (rev === "state-empty") return Response.json({});
      if (rev === "state-expired") return new Response(null, { status: 401 });
      if (rev === "state-redirect") return Response.redirect(proxy.url.href + "redirect-target", 302);
    }
    if (pathname === "/api/providers/catalog") {
      if (rev === "catalog-redirect") {
        attempted.add(rev);
        return Response.redirect(proxy.url.href + "redirect-target", 302);
      }
      const upstream = await fetch(server.url.origin + pathname + search, { method: req.method, redirect: "manual" });
      if (!upstream.ok) return upstream;
      const body = await upstream.json() as Record<string, unknown>;
      if (!["off", "old"].includes(rev)) {
        body.sharedInfoPages = {
          modelCapabilities: rev === "unsupported" ? "v2" : "v1",
          quotaGuide: rev === "unsupported" ? "v2" : "v1",
        };
      }
      return Response.json(body, { headers: { "Cache-Control": "no-store" } });
    }
    if (pathname === "/api/usage") {
      const flag = ["off", "old"].includes(rev) ? {} : { quotaGuidePage: rev === "unsupported" ? "v2" : "v1" };
      return Response.json({ ok: true, ...SHARED_FIXTURE_USAGE, ...flag }, { headers: { "Cache-Control": "no-store" } });
    }
    if (pathname === "/api/providers/quota-guide-page" || pathname === "/api/providers/model-capabilities-page") {
      infoPages++;
      if (rev === "redirect") return Response.redirect(proxy.url.href + "redirect-target", 302);
      if (rev === "unauthorized") return new Response(null, { status: 401 });
      if (rev === "bad") return Response.json({ version: 1, html: '<style>p{}</style><main><a href="https://evil.test">x</a></main>' });
      const enabled = () => !["old", "off"].includes(rev);
      const response = pathname === "/api/providers/quota-guide-page"
        ? await quotaGuideResponse(req, enabled, {
          readUsage: async () => SHARED_FIXTURE_USAGE,
          readAgy: async () => SHARED_FIXTURE_AGY,
          timezone: () => "Asia/Shanghai",
          now: () => SHARED_FIXTURE_NOW,
        })
        : await modelCapabilitiesResponse(req, enabled, async () => SHARED_FIXTURE_CATALOG);
      if (!response.ok || !["1", "2"].includes(rev)) return response;
      const page = await response.json() as { version: number; html: string };
      page.html = page.html.replace("</h1>", " · A</h1>");
      if (rev === "2") page.html = page.html.replace("<p>", "<p>Preview B</p><p>");
      return Response.json(page, { headers: { "Cache-Control": "no-store" } });
    }
    if (pathname === "/api/providers/draft-model-page") {
      pages++;
      if (rev === "redirect") return Response.redirect(proxy.url.href + "redirect-target", 302);
      if (rev === "unauthorized") return new Response(null, { status: 401 });
    }
    return fetch(server.url.origin + pathname + search, { method: req.method, redirect: "manual" });
  },
});
await Bun.write("origin", proxy.url.origin);
