import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { findAgentTool } from "./agent-tool-registry.ts";
import {
  buildShareHtmlCsp,
  deleteShare,
  listShares,
  parseShareRoutePath,
  pruneExpiredShares,
  publishShare,
  registerShareTools,
  resolveShareRequest,
  SHARE_AUTH_REQUIRED_TEXT,
  SHARE_TOKEN_RE,
  sharePathFor,
  shareVisibilityLabel,
} from "./share.ts";
import { cfg } from "./util.ts";

const roots: string[] = [];
const freshDir = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  roots.push(d);
  return d;
};

afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe("share HTML hosting", () => {
  test("parses /share/link, /share/auth, and legacy /share routes unambiguously", () => {
    const tok = "AbCdEfGhIjKlMnOpQrStUv";
    expect(parseShareRoutePath(`/share/link/${tok}`)).toEqual({
      mode: "link",
      token: tok,
      subPath: undefined,
      hasTrailingSlash: false,
      basePath: `/share/link/${tok}`,
    });
    expect(parseShareRoutePath(`/share/link/${tok}/`)).toEqual({
      mode: "link",
      token: tok,
      subPath: "",
      hasTrailingSlash: true,
      basePath: `/share/link/${tok}`,
    });
    expect(parseShareRoutePath(`/share/link/${tok}/docs/`)).toEqual({
      mode: "link",
      token: tok,
      subPath: "docs/",
      hasTrailingSlash: true,
      basePath: `/share/link/${tok}`,
    });
    expect(parseShareRoutePath(`/share/auth/${tok}/assets/app.js`)).toEqual({
      mode: "auth",
      token: tok,
      subPath: "assets/app.js",
      hasTrailingSlash: false,
      basePath: `/share/auth/${tok}`,
    });
    expect(parseShareRoutePath(`/share/${tok}`)).toEqual({
      mode: "legacy",
      token: tok,
      subPath: undefined,
      hasTrailingSlash: false,
      basePath: `/share/${tok}`,
    });
    expect(parseShareRoutePath(`/share/${tok}/chart.svg`)).toEqual({
      mode: "legacy",
      token: tok,
      subPath: "chart.svg",
      hasTrailingSlash: false,
      basePath: `/share/${tok}`,
    });
    for (const bad of ["/share", "/share/", "/share/link", "/share/auth", "/share/link/", "/share/link/short", `/share/other/${tok}`]) {
      expect(parseShareRoutePath(bad)).toBeNull();
    }
    expect(sharePathFor("link", tok)).toBe(`/share/link/${tok}`);
    expect(sharePathFor("auth", tok)).toBe(`/share/auth/${tok}`);
    expect(shareVisibilityLabel("link")).toBe("免登");
    expect(shareVisibilityLabel("auth")).toBe("需令牌");
  });

  test("publishes inline HTML fragment with typed URLs, visibility labels, and sandbox CSP without allow-same-origin", () => {
    const shareDir = freshDir("ownward-share-");
    const res = publishShare(
      { title: "Q4 竞品对比", html: "<h1>竞品对比</h1><p>核心结论</p>", slug: "Q4 Pricing Review" },
      { root: shareDir, baseUrl: "https://own.example.com" },
    );

    expect(SHARE_TOKEN_RE.test(res.entry.token)).toBe(true);
    expect(res.url).toBe(`https://own.example.com/share/link/${res.entry.token}`);
    expect(res.visibilityLabel).toBe("免登");
    expect(existsSync(res.localPath)).toBe(true);
    expect(readFileSync(res.localPath, "utf8")).toContain("<!doctype html>");
    expect(readFileSync(res.localPath, "utf8")).toContain("竞品对比");

    // 新路由 /share/link/<token>
    const resolvedLink = resolveShareRequest(res.entry.token, undefined, {
      root: shareDir,
      authed: false,
      routeMode: "link",
      requestOrigin: "https://own.example.com",
    });
    expect(resolvedLink.kind).toBe("file");
    if (resolvedLink.kind === "file") {
      expect(resolvedLink.isHtml).toBe(true);
      expect(resolvedLink.mime).toBe("text/html; charset=utf-8");
      expect(resolvedLink.csp).toContain("sandbox allow-scripts");
      expect(resolvedLink.csp).not.toContain("allow-same-origin");
      expect(resolvedLink.csp).toContain("frame-ancestors 'none'");
      expect(resolvedLink.csp).toContain(`https://own.example.com/share/link/${res.entry.token}/`);
      const servedHtml = Buffer.from(resolvedLink.bin).toString("utf8");
      expect(servedHtml).toContain('rel="icon" type="image/svg+xml"');
      expect(servedHtml).toContain("%23E58D37");
      expect(servedHtml).toContain('property="og:image" content="https://own.example.com/icon-512.png"');
      expect(servedHtml).toContain('rel="apple-touch-icon"');
    }

    // 旧路由 /share/<token> 向下兼容且 CSP 前缀与旧路径匹配
    const resolvedLegacy = resolveShareRequest(res.entry.token, undefined, {
      root: shareDir,
      authed: false,
      routeMode: "legacy",
      requestOrigin: "https://own.example.com",
    });
    expect(resolvedLegacy.kind).toBe("file");
    if (resolvedLegacy.kind === "file") {
      expect(resolvedLegacy.csp).toContain(`https://own.example.com/share/${res.entry.token}/`);
      expect(resolvedLegacy.csp).not.toContain("allow-same-origin");
    }

    expect(buildShareHtmlCsp()).not.toContain("allow-same-origin");
  });

  test("enforces auth visibility, anti-bypass mismatch handling, fail-closed index, expiration, deletion, and pruning", () => {
    const shareDir = freshDir("ownward-share-auth-");
    const now = Date.parse("2026-12-04T12:00:00Z");
    const pub = publishShare(
      { title: "内部数据复盘", html: "<!doctype html><html><body>secret</body></html>", visibility: "auth", expiresDays: 3 },
      { root: shareDir, now, baseUrl: "https://own.example.com" },
    );
    expect(pub.url).toBe(`https://own.example.com/share/auth/${pub.entry.token}`);
    expect(pub.visibilityLabel).toBe("需令牌");

    // /share/auth/<token> 与旧 /share/<token> 未登录拦截
    expect(resolveShareRequest(pub.entry.token, undefined, { root: shareDir, routeMode: "auth", authed: false, now }).kind).toBe("auth-required");
    expect(resolveShareRequest(pub.entry.token, undefined, { root: shareDir, routeMode: "legacy", authed: false, now }).kind).toBe("auth-required");

    // 严守权限边界：auth 分享手工拼接 /share/link/<token> 未登录绝不能绕过，且给出规范跳转路径
    const bypassAttempt = resolveShareRequest(pub.entry.token, undefined, { root: shareDir, routeMode: "link", authed: false, now });
    expect(bypassAttempt.kind).toBe("auth-required");
    if (bypassAttempt.kind === "auth-required") {
      expect(bypassAttempt.canonicalPath).toBe(`/share/auth/${pub.entry.token}`);
    }

    // 即使已过期，未登录访问 auth 分享也不暴露过期状态
    expect(resolveShareRequest(pub.entry.token, undefined, { root: shareDir, routeMode: "link", authed: false, now: now + 4 * 86_400_000 }).kind).toBe("auth-required");

    // 已登录访问 /share/link/<auth-token> 时规范化重定向到 /share/auth/<token>
    const authedMismatch = resolveShareRequest(pub.entry.token, undefined, { root: shareDir, routeMode: "link", authed: true, now });
    expect(authedMismatch).toMatchObject({ kind: "redirect", location: `/share/auth/${pub.entry.token}`, reason: "visibility-mismatch" });

    // 已登录正常访问 /share/auth/<token>
    const authed = resolveShareRequest(pub.entry.token, undefined, {
      root: shareDir,
      routeMode: "auth",
      authed: true,
      now,
      requestOrigin: "https://own.example.com",
    });
    expect(authed.kind).toBe("file");
    if (authed.kind === "file") {
      expect(authed.csp).toContain(`https://own.example.com/share/auth/${pub.entry.token}/`);
      expect(authed.csp).not.toContain("allow-same-origin");
    }

    // link 分享误用 /share/auth/<token> 规范化重定向到 /share/link/<token>
    const pubLink = publishShare(
      { title: "公开简报", html: "<p>public</p>", visibility: "link" },
      { root: shareDir, now, baseUrl: "https://own.example.com" },
    );
    expect(resolveShareRequest(pubLink.entry.token, undefined, { root: shareDir, routeMode: "auth", authed: false, now })).toMatchObject({
      kind: "redirect",
      location: `/share/link/${pubLink.entry.token}`,
      reason: "visibility-mismatch",
    });

    // 未登录访问不存在的 /share/auth/<token> 返回 auth-required（不暴露 token 存在性）；已登录返回 not-found
    expect(resolveShareRequest("aaaaaaaaaaaaaaaaaaaaaaaa", undefined, { root: shareDir, routeMode: "auth", authed: false, now }).kind).toBe("auth-required");
    expect(resolveShareRequest("aaaaaaaaaaaaaaaaaaaaaaaa", undefined, { root: shareDir, routeMode: "auth", authed: true, now }).kind).toBe("not-found");

    // 过期、listShares 列表格式、回收与删除
    const expired = resolveShareRequest(pub.entry.token, undefined, { root: shareDir, routeMode: "auth", authed: true, now: now + 4 * 86_400_000 });
    expect(expired.kind).toBe("expired");
    const activeList = listShares({ root: shareDir, now: now + 4 * 86_400_000, baseUrl: "https://own.example.com" });
    expect(activeList.map((x) => x.token)).toEqual([pubLink.entry.token]);
    expect(activeList[0]).toMatchObject({ url: `https://own.example.com/share/link/${pubLink.entry.token}`, visibility: "link", visibilityLabel: "免登" });
    const allList = listShares({ root: shareDir, includeExpired: true, now: now + 4 * 86_400_000, baseUrl: "https://own.example.com" });
    expect(allList.find((x) => x.token === pub.entry.token)).toMatchObject({
      url: `https://own.example.com/share/auth/${pub.entry.token}`,
      visibility: "auth",
      visibilityLabel: "需令牌",
      expired: true,
    });

    // 损坏的 visibility 字段 fail-closed 按 auth 处理
    const indexPath = join(shareDir, "index.json");
    const rawIdx = JSON.parse(readFileSync(indexPath, "utf8"));
    rawIdx.items.find((x: any) => x.token === pubLink.entry.token).visibility = "corrupted";
    writeFileSync(indexPath, JSON.stringify(rawIdx));
    expect(resolveShareRequest(pubLink.entry.token, undefined, { root: shareDir, routeMode: "link", authed: false, now }).kind).toBe("auth-required");
    expect(listShares({ root: shareDir, now, baseUrl: "https://own.example.com" }).find((x) => x.token === pubLink.entry.token)).toMatchObject({
      visibility: "auth",
      visibilityLabel: "需令牌",
      url: `https://own.example.com/share/auth/${pubLink.entry.token}`,
    });

    // 过期超过宽限期后被自动回收
    const pruned = pruneExpiredShares({ root: shareDir, now: now + 11 * 86_400_000, graceDays: 7 });
    expect(pruned).toBe(1);
    expect(existsSync(pub.localPath)).toBe(false);

    // 手动删除
    const pub2 = publishShare({ title: "待撤销", html: "<p>temp</p>" }, { root: shareDir, now });
    expect(deleteShare(pub2.entry.token, { root: shareDir })).toBe(true);
    expect(existsSync(pub2.localPath)).toBe(false);
    expect(resolveShareRequest(pub2.entry.token, undefined, { root: shareDir, authed: true, now }).kind).toBe("not-found");
  });

  test("handles directory static sites: trailing-slash redirects, nested subdirs, nested entry, legacy index, and CSP", () => {
    const shareDir = freshDir("ownward-share-dir-");
    const srcDir = freshDir("ownward-share-dir-src-");
    mkdirSync(join(srcDir, "docs"), { recursive: true });
    mkdirSync(join(srcDir, "assets"), { recursive: true });
    writeFileSync(join(srcDir, "index.html"), "<!doctype html><html><head><link rel='stylesheet' href='assets/app.css'></head><body><img src='chart.svg'><a href='docs/'>Docs</a></body></html>");
    writeFileSync(join(srcDir, "chart.svg"), "<svg xmlns='http://www.w3.org/2000/svg'></svg>");
    writeFileSync(join(srcDir, "assets", "app.css"), "body{margin:0}");
    writeFileSync(join(srcDir, "docs", "index.html"), "<!doctype html><html><body>Nested Docs</body></html>");

    const pubLinkDir = publishShare({ title: "静态站点", sourcePath: srcDir, visibility: "link" }, { root: shareDir, baseUrl: "https://own.example.com" });
    expect(pubLinkDir.url).toBe(`https://own.example.com/share/link/${pubLinkDir.entry.token}`);
    expect(pubLinkDir.entry.isDir).toBe(true);

    // 无末尾斜杠自动重定向补 /，保证相对路径生效
    expect(resolveShareRequest(pubLinkDir.entry.token, undefined, { root: shareDir, routeMode: "link", hasTrailingSlash: false })).toMatchObject({
      kind: "redirect",
      location: `/share/link/${pubLinkDir.entry.token}/`,
      reason: "trailing-slash",
    });
    // 带末尾斜杠直接提供入口页，且 CSP 指向 /share/link/<token>/
    const dirIndex = resolveShareRequest(pubLinkDir.entry.token, "", {
      root: shareDir,
      routeMode: "link",
      hasTrailingSlash: true,
      requestOrigin: "https://own.example.com",
    });
    expect(dirIndex.kind).toBe("file");
    if (dirIndex.kind === "file") {
      expect(dirIndex.csp).toContain(`https://own.example.com/share/link/${pubLinkDir.entry.token}/`);
      expect(dirIndex.csp).not.toContain("allow-same-origin");
    }
    // 子资源与子目录 index.html
    const svg = resolveShareRequest(pubLinkDir.entry.token, "chart.svg", { root: shareDir, routeMode: "link" });
    expect(svg.kind).toBe("file");
    if (svg.kind === "file") {
      expect(svg.mime).toBe("image/svg+xml");
      expect(svg.csp).toContain("sandbox;");
      expect(svg.csp).not.toContain("allow-scripts");
      expect(svg.csp).not.toContain("allow-same-origin");
    }
    expect(resolveShareRequest(pubLinkDir.entry.token, "chart.svg/", { root: shareDir, routeMode: "link" }).kind).toBe("not-found");
    expect(resolveShareRequest(pubLinkDir.entry.token, "docs", { root: shareDir, routeMode: "link" })).toMatchObject({
      kind: "redirect",
      location: `/share/link/${pubLinkDir.entry.token}/docs/`,
      reason: "trailing-slash",
    });
    const docsPage = resolveShareRequest(pubLinkDir.entry.token, "docs/", {
      root: shareDir,
      routeMode: "link",
      requestOrigin: "https://own.example.com",
    });
    expect(docsPage.kind).toBe("file");
    if (docsPage.kind === "file") {
      expect(Buffer.from(docsPage.bin).toString("utf8")).toContain("Nested Docs");
      expect(docsPage.csp).toContain(`https://own.example.com/share/link/${pubLinkDir.entry.token}/`);
    }

    // 嵌套入口文件（entry: "docs/index.html"）重定向到具体入口路径
    const pubNestedEntry = publishShare({ title: "子目录入口", sourcePath: srcDir, entry: "docs/index.html", visibility: "link" }, { root: shareDir });
    expect(resolveShareRequest(pubNestedEntry.entry.token, undefined, { root: shareDir, routeMode: "link", hasTrailingSlash: false })).toMatchObject({
      kind: "redirect",
      location: `/share/link/${pubNestedEntry.entry.token}/docs/index.html`,
    });
    expect(resolveShareRequest(pubNestedEntry.entry.token, "docs/index.html", { root: shareDir, routeMode: "link" }).kind).toBe("file");

    // 兼容旧版 index.json（无 isDir 字段）的目录分享
    const indexPath = join(shareDir, "index.json");
    const rawIdx = JSON.parse(readFileSync(indexPath, "utf8"));
    delete rawIdx.items.find((x: any) => x.token === pubLinkDir.entry.token).isDir;
    writeFileSync(indexPath, JSON.stringify(rawIdx));
    expect(resolveShareRequest(pubLinkDir.entry.token, undefined, { root: shareDir, routeMode: "legacy", hasTrailingSlash: false })).toMatchObject({
      kind: "redirect",
      location: `/share/${pubLinkDir.entry.token}/`,
      reason: "trailing-slash",
    });

    // auth 目录分享：未登录不重定向直接拦住；已登录经 /share/link/ 一步跳转到 /share/auth/<token>/
    const pubAuthDir = publishShare({ title: "受限站点", sourcePath: srcDir, visibility: "auth" }, { root: shareDir });
    expect(resolveShareRequest(pubAuthDir.entry.token, undefined, { root: shareDir, routeMode: "auth", authed: false, hasTrailingSlash: false }).kind).toBe("auth-required");
    expect(resolveShareRequest(pubAuthDir.entry.token, undefined, { root: shareDir, routeMode: "link", authed: false, hasTrailingSlash: false }).kind).toBe("auth-required");
    expect(resolveShareRequest(pubAuthDir.entry.token, "assets/app.css", { root: shareDir, routeMode: "link", authed: false }).kind).toBe("auth-required");
    expect(resolveShareRequest(pubAuthDir.entry.token, undefined, { root: shareDir, routeMode: "link", authed: true, hasTrailingSlash: false })).toMatchObject({
      kind: "redirect",
      location: `/share/auth/${pubAuthDir.entry.token}/`,
      reason: "visibility-mismatch",
    });
    expect(resolveShareRequest(pubAuthDir.entry.token, undefined, { root: shareDir, routeMode: "auth", authed: true, hasTrailingSlash: false })).toMatchObject({
      kind: "redirect",
      location: `/share/auth/${pubAuthDir.entry.token}/`,
      reason: "trailing-slash",
    });
  });

  test("publish_share and list_shares MCP tools return typed URLs and explicit visibility metadata", async () => {
    const shareDir = freshDir("ownward-share-mcp-");
    const prevShare = cfg.share;
    const prevNotify = cfg.notify;
    cfg.share = { root: shareDir, defaultVisibility: "link", defaultExpireDays: 30 };
    cfg.notify = { ...(cfg.notify || {}), workbenchUrl: "https://own.example.com" };
    try {
      registerShareTools();
      const pubTool = findAgentTool("publish_share", "task");
      const listTool = findAgentTool("list_shares", "task");
      expect(pubTool).toBeDefined();
      expect(listTool).toBeDefined();
      expect(pubTool!.description).toContain("/share/link/<token>");
      expect(pubTool!.description).toContain("/share/auth/<token>");
      expect(listTool!.description).toContain("免登/需令牌");

      const fakeCaller = { mainTask: { id: "t-share", roleId: "owner-internal" }, sessionLive: true, kind: "task" as const } as any;
      const rLink = await pubTool!.handler(fakeCaller, { title: "公开调研", html: "<h1>Public</h1>", visibility: "link" }) as any;
      const rAuth = await pubTool!.handler(fakeCaller, { title: "内部复盘", html: "<h1>Internal</h1>", visibility: "auth" }) as any;

      expect(rLink).toMatchObject({
        ok: true,
        visibility: "link",
        visibility_label: "免登",
      });
      expect(rLink.url).toBe(`https://own.example.com/share/link/${rLink.token}`);
      expect(rLink.share_summary).toContain("[免登]");
      expect(rLink.share_summary).toContain(rLink.url);

      expect(rAuth).toMatchObject({
        ok: true,
        visibility: "auth",
        visibility_label: "需令牌",
      });
      expect(rAuth.url).toBe(`https://own.example.com/share/auth/${rAuth.token}`);
      expect(rAuth.access_hint).toContain("Ownward 令牌");
      expect(rAuth.share_summary).toContain("[需令牌]");
      expect(rAuth.share_summary).toContain(rAuth.url);

      const listed = await listTool!.handler(fakeCaller, { limit: 10 }) as any;
      expect(listed.ok).toBe(true);
      expect(listed.count).toBe(2);
      const byToken = new Map<string, any>(listed.shares.map((s: any) => [s.token, s]));
      expect(byToken.get(rLink.token)).toMatchObject({
        url: `https://own.example.com/share/link/${rLink.token}`,
        visibility: "link",
        visibility_label: "免登",
      });
      expect(byToken.get(rAuth.token)).toMatchObject({
        url: `https://own.example.com/share/auth/${rAuth.token}`,
        visibility: "auth",
        visibility_label: "需令牌",
      });
    } finally {
      cfg.share = prevShare;
      cfg.notify = prevNotify;
    }
  });

  test("blocks path traversal, hidden files, symlinks, and disallowed file extensions", () => {
    const shareDir = freshDir("ownward-share-sec-");
    const srcDir = freshDir("ownward-share-src-");
    const outsideFile = join(freshDir("ownward-share-out-"), "secret.txt");
    writeFileSync(outsideFile, "TOP_SECRET");

    writeFileSync(join(srcDir, "index.html"), "<!doctype html><html><img src='chart.svg'></html>");
    writeFileSync(join(srcDir, "chart.svg"), "<svg></svg>");
    const pub = publishShare({ title: "带图报告", sourcePath: srcDir }, { root: shareDir });

    expect(resolveShareRequest(pub.entry.token, "chart.svg", { root: shareDir, routeMode: "link" }).kind).toBe("file");
    expect(resolveShareRequest(pub.entry.token, "../index.json", { root: shareDir, routeMode: "link" }).kind).toBe("not-found");
    expect(resolveShareRequest(pub.entry.token, "..%2Findex.json", { root: shareDir, routeMode: "link" }).kind).toBe("not-found");
    expect(resolveShareRequest(pub.entry.token, "../index.json", { root: shareDir, routeMode: "auth" }).kind).toBe("not-found");
    expect(resolveShareRequest(pub.entry.token, ".hidden", { root: shareDir, routeMode: "link" }).kind).toBe("not-found");

    // 放入软链到 share 目录内，也必须被 realpath + isStrictlyWithin 拦截
    symlinkSync(outsideFile, join(shareDir, pub.entry.relDir, "leak.txt"));
    expect(resolveShareRequest(pub.entry.token, "leak.txt", { root: shareDir }).kind).toBe("not-found");

    // 源目录含符号链接或不允许的脚本扩展名必须拒绝发布
    const badSrc = freshDir("ownward-share-bad-");
    writeFileSync(join(badSrc, "index.html"), "<!doctype html><html></html>");
    writeFileSync(join(badSrc, "run.sh"), "#!/bin/sh\necho hi");
    expect(() => publishShare({ title: "非法文件", sourcePath: badSrc }, { root: shareDir })).toThrow(/不支持分享该文件类型/);

    const linkSrc = freshDir("ownward-share-link-");
    writeFileSync(join(linkSrc, "index.html"), "<!doctype html><html></html>");
    symlinkSync(outsideFile, join(linkSrc, "escape.txt"));
    expect(() => publishShare({ title: "含软链", sourcePath: linkSrc }, { root: shareDir })).toThrow(/符号链接/);
  });

  test("remote listen=all enforces /share/link & /share/auth boundaries, legacy compat, dir redirects, auth prompts, and API protection", async () => {
    const dataRoot = freshDir("ownward-share-http-data-");
    const shareRoot = freshDir("ownward-share-http-root-");
    const siteDir = freshDir("ownward-share-http-site-");
    mkdirSync(join(siteDir, "docs"), { recursive: true });
    writeFileSync(join(siteDir, "index.html"), "<!doctype html><html><body><h1>Dir Home</h1><img src='chart.svg'></body></html>");
    writeFileSync(join(siteDir, "chart.svg"), "<svg xmlns='http://www.w3.org/2000/svg'></svg>");
    writeFileSync(join(siteDir, "docs", "index.html"), "<!doctype html><html><body>Sub Docs</body></html>");

    const script = `
      import { readFileSync } from "fs";
      import { join } from "path";
      import { cfg } from ${JSON.stringify(join(import.meta.dir, "util.ts"))};
      import { publishShare } from ${JSON.stringify(join(import.meta.dir, "share.ts"))};
      const reservation = Bun.serve({ port: 0, fetch: () => new Response() });
      const port = reservation.port;
      reservation.stop(true);
      cfg.dashboard = { ...(cfg.dashboard || {}), port, listen: "all" };
      cfg.notify = { ...(cfg.notify || {}), workbenchUrl: "https://own.example.com" };
      cfg.share = { root: ${JSON.stringify(shareRoot)}, defaultVisibility: "link", defaultExpireDays: 30 };
      const pubLink = publishShare({ title: "公开对比", html: "<h1>Hello Share</h1>", visibility: "link" });
      const pubAuth = publishShare({ title: "绝密内部代号XYZ", html: "<h1>Private Share</h1>", visibility: "auth" });
      const pubLinkDir = publishShare({ title: "公开站点", sourcePath: ${JSON.stringify(siteDir)}, visibility: "link" });
      const pubAuthDir = publishShare({ title: "受限站点", sourcePath: ${JSON.stringify(siteDir)}, visibility: "auth" });
      const { startServer } = await import(${JSON.stringify(join(import.meta.dir, "server.ts"))});
      const server = startServer({ port }), base = "http://127.0.0.1:" + server.port;
      const apiToken = readFileSync(join(process.env.OWNWARD_DATA_ROOT, "secrets/api-token.txt"), "utf8").trim();
      const remoteHdr = { "x-forwarded-for": "203.0.113.42", "x-forwarded-proto": "https", host: "own.example.com" };
      const remoteHtmlHdr = { ...remoteHdr, accept: "text/html,application/xhtml+xml" };
      const remoteAuthHdr = { ...remoteHdr, authorization: "Bearer " + apiToken };

      // 1. 新路由 /share/link/<token> 与旧路由 /share/<token> 免登访问
      const rNewLink = await fetch(base + "/share/link/" + pubLink.entry.token, { headers: remoteHdr, redirect: "manual" });
      const rNewLinkBody = await rNewLink.text();
      const rLegacyLink = await fetch(base + "/share/" + pubLink.entry.token, { headers: remoteHdr, redirect: "manual" });
      const rLegacyLinkBody = await rLegacyLink.text();

      // 2. 受限分享：/share/auth/<token>、/share/link/<auth-token>（防绕过）、旧 /share/<auth-token> 未鉴权拦截
      const rAuthHtmlDeny = await fetch(base + "/share/auth/" + pubAuth.entry.token, { headers: remoteHtmlHdr, redirect: "manual" });
      const rAuthHtmlBody = await rAuthHtmlDeny.text();
      const rAuthTextDeny = await fetch(base + "/share/auth/" + pubAuth.entry.token, { headers: remoteHdr, redirect: "manual" });
      const rAuthTextBody = await rAuthTextDeny.text();
      const rBypassLinkDeny = await fetch(base + "/share/link/" + pubAuth.entry.token, { headers: remoteHtmlHdr, redirect: "manual" });
      const rBypassLinkBody = await rBypassLinkDeny.text();
      const rBypassSubDeny = await fetch(base + "/share/link/" + pubAuthDir.entry.token + "/chart.svg", { headers: remoteHdr, redirect: "manual" });
      const rLegacyAuthDeny = await fetch(base + "/share/" + pubAuth.entry.token, { headers: remoteHdr, redirect: "manual" });
      const rLegacyAuthBody = await rLegacyAuthDeny.text();
      const rBadTokenHtml = await fetch(base + "/share/auth/" + pubAuth.entry.token + "?token=wrongtok", { headers: remoteHtmlHdr, redirect: "manual" });
      const rBadTokenBody = await rBadTokenHtml.text();

      // 3. ?token= 登录引导：从误拼的 /share/link/<auth-token> 鉴权通过后自动跳到规范路径 /share/auth/<auth-token>
      const rLoginViaBypass = await fetch(base + "/share/link/" + pubAuth.entry.token + "?token=" + apiToken, { headers: remoteHtmlHdr, redirect: "manual" });
      const loginCookie = (rLoginViaBypass.headers.get("set-cookie") || "").split(";")[0];
      const rAuthByCookie = await fetch(base + (rLoginViaBypass.headers.get("location") || ""), { headers: { ...remoteHtmlHdr, cookie: loginCookie }, redirect: "manual" });
      const rAuthByCookieBody = await rAuthByCookie.text();

      // 4. 鉴权后及路径不匹配规范化跳转
      const rAuthedBypassRedirect = await fetch(base + "/share/link/" + pubAuth.entry.token, { headers: remoteAuthHdr, redirect: "manual" });
      const rLinkOnAuthPath = await fetch(base + "/share/auth/" + pubLink.entry.token, { headers: remoteHdr, redirect: "manual" });
      const rLegacyAuthOk = await fetch(base + "/share/" + pubAuth.entry.token, { headers: remoteAuthHdr, redirect: "manual" });

      // 5. 目录型静态站点：末尾斜杠重定向、子路径、子目录、CSP 隔离
      const rLinkDirNoSlash = await fetch(base + "/share/link/" + pubLinkDir.entry.token + "?q=1", { headers: remoteHdr, redirect: "manual" });
      const rLinkDirSlash = await fetch(base + "/share/link/" + pubLinkDir.entry.token + "/", { headers: remoteHdr, redirect: "manual" });
      const rLinkDirSvg = await fetch(base + "/share/link/" + pubLinkDir.entry.token + "/chart.svg", { headers: remoteHdr, redirect: "manual" });
      const rLinkDirSubNoSlash = await fetch(base + "/share/link/" + pubLinkDir.entry.token + "/docs", { headers: remoteHdr, redirect: "manual" });
      const rLinkDirSubSlash = await fetch(base + "/share/link/" + pubLinkDir.entry.token + "/docs/", { headers: remoteHdr, redirect: "manual" });
      const rLegacyDirNoSlash = await fetch(base + "/share/" + pubLinkDir.entry.token, { headers: remoteHdr, redirect: "manual" });
      const rLegacyDirSvg = await fetch(base + "/share/" + pubLinkDir.entry.token + "/chart.svg", { headers: remoteHdr, redirect: "manual" });
      const rAuthDirDeny = await fetch(base + "/share/auth/" + pubAuthDir.entry.token, { headers: remoteHdr, redirect: "manual" });
      const rAuthDirNoSlash = await fetch(base + "/share/auth/" + pubAuthDir.entry.token, { headers: remoteAuthHdr, redirect: "manual" });
      const rAuthDirSlash = await fetch(base + "/share/auth/" + pubAuthDir.entry.token + "/", { headers: remoteAuthHdr, redirect: "manual" });
      const rAuthDirSvg = await fetch(base + "/share/auth/" + pubAuthDir.entry.token + "/chart.svg", { headers: remoteAuthHdr, redirect: "manual" });

      // 6. 品牌图标、API 鉴权、不存在的 token、/api/shares 列表与删除保护
      const rOgIcon = await fetch(base + "/icon-512.png", { headers: remoteHdr });
      const rFavicon = await fetch(base + "/favicon.ico", { headers: remoteHdr });
      const rApiDeny = await fetch(base + "/api/state", { headers: remoteHdr });
      const rMissingLegacy = await fetch(base + "/share/aaaaaaaaaaaaaaaaaaaaaaaa", { headers: remoteHdr });
      const rMissingLink = await fetch(base + "/share/link/aaaaaaaaaaaaaaaaaaaaaaaa", { headers: remoteHdr });
      const rMissingAuthUnauthed = await fetch(base + "/share/auth/aaaaaaaaaaaaaaaaaaaaaaaa", { headers: remoteHdr });
      const rMissingAuthAuthed = await fetch(base + "/share/auth/aaaaaaaaaaaaaaaaaaaaaaaa", { headers: remoteAuthHdr });
      const rListShares = await fetch(base + "/api/shares", { headers: remoteAuthHdr });
      const listJson = await rListShares.json();
      const rDelLocalNoOrigin = await fetch(base + "/api/shares/" + pubLink.entry.token, { method: "DELETE" });
      const rDelAuthed = await fetch(base + "/api/shares/" + pubLink.entry.token, { method: "DELETE", headers: remoteAuthHdr });
      const rAfterDel = await fetch(base + "/share/link/" + pubLink.entry.token, { headers: remoteHdr });
      const rLocalAuthMismatch = await fetch(base + "/share/link/" + pubAuth.entry.token, { redirect: "manual" });
      const rLocalAuthOk = await fetch(base + "/share/auth/" + pubAuth.entry.token, { redirect: "manual" });

      server.stop(true);
      console.log(JSON.stringify({
        pubLinkUrl: pubLink.url,
        pubAuthUrl: pubAuth.url,
        newLinkStatus: rNewLink.status,
        newLinkHasBody: rNewLinkBody.includes("Hello Share"),
        newLinkHasBrandMeta: rNewLinkBody.includes("https://own.example.com/icon-512.png") && rNewLinkBody.includes("%23E58D37"),
        newLinkCsp: rNewLink.headers.get("content-security-policy") || "",
        newLinkRobots: rNewLink.headers.get("x-robots-tag") || "",
        legacyLinkStatus: rLegacyLink.status,
        legacyLinkHasBody: rLegacyLinkBody.includes("Hello Share"),
        legacyLinkCsp: rLegacyLink.headers.get("content-security-policy") || "",
        authHtmlStatus: rAuthHtmlDeny.status,
        authHtmlHasPrompt: rAuthHtmlBody.includes("这是一份受限分享，需要 Ownward 令牌/登录后访问"),
        authHtmlLeaksTitleOrBody: rAuthHtmlBody.includes("绝密内部代号XYZ") || rAuthHtmlBody.includes("Private Share"),
        authTextStatus: rAuthTextDeny.status,
        authTextBody: rAuthTextBody,
        bypassLinkStatus: rBypassLinkDeny.status,
        bypassLinkHasPrompt: rBypassLinkBody.includes("这是一份受限分享，需要 Ownward 令牌/登录后访问"),
        bypassLinkLeaksSecret: rBypassLinkBody.includes("Private Share") || rBypassLinkBody.includes("绝密内部代号XYZ"),
        bypassSubStatus: rBypassSubDeny.status,
        legacyAuthStatus: rLegacyAuthDeny.status,
        legacyAuthBody: rLegacyAuthBody,
        badTokenStatus: rBadTokenHtml.status,
        badTokenHasErr: rBadTokenBody.includes("访问令牌无效"),
        loginViaBypassStatus: rLoginViaBypass.status,
        loginViaBypassLocation: rLoginViaBypass.headers.get("location") || "",
        authByCookieStatus: rAuthByCookie.status,
        authByCookieHasBody: rAuthByCookieBody.includes("Private Share"),
        authByCookieCsp: rAuthByCookie.headers.get("content-security-policy") || "",
        authedBypassStatus: rAuthedBypassRedirect.status,
        authedBypassLocation: rAuthedBypassRedirect.headers.get("location") || "",
        linkOnAuthStatus: rLinkOnAuthPath.status,
        linkOnAuthLocation: rLinkOnAuthPath.headers.get("location") || "",
        legacyAuthOkStatus: rLegacyAuthOk.status,
        linkDirNoSlashStatus: rLinkDirNoSlash.status,
        linkDirNoSlashLocation: rLinkDirNoSlash.headers.get("location") || "",
        linkDirSlashStatus: rLinkDirSlash.status,
        linkDirSlashCsp: rLinkDirSlash.headers.get("content-security-policy") || "",
        linkDirSvgStatus: rLinkDirSvg.status,
        linkDirSubNoSlashStatus: rLinkDirSubNoSlash.status,
        linkDirSubNoSlashLocation: rLinkDirSubNoSlash.headers.get("location") || "",
        linkDirSubSlashStatus: rLinkDirSubSlash.status,
        legacyDirNoSlashStatus: rLegacyDirNoSlash.status,
        legacyDirNoSlashLocation: rLegacyDirNoSlash.headers.get("location") || "",
        legacyDirSvgStatus: rLegacyDirSvg.status,
        authDirDenyStatus: rAuthDirDeny.status,
        authDirNoSlashStatus: rAuthDirNoSlash.status,
        authDirNoSlashLocation: rAuthDirNoSlash.headers.get("location") || "",
        authDirSlashStatus: rAuthDirSlash.status,
        authDirSlashCsp: rAuthDirSlash.headers.get("content-security-policy") || "",
        authDirSvgStatus: rAuthDirSvg.status,
        ogIconStatus: rOgIcon.status,
        ogIconMime: rOgIcon.headers.get("content-type") || "",
        faviconStatus: rFavicon.status,
        apiDenyStatus: rApiDeny.status,
        missingLegacyStatus: rMissingLegacy.status,
        missingLinkStatus: rMissingLink.status,
        missingAuthUnauthedStatus: rMissingAuthUnauthed.status,
        missingAuthAuthedStatus: rMissingAuthAuthed.status,
        listShares: listJson.shares.map((s) => ({ token: s.token, url: s.url, visibility: s.visibility, visibilityLabel: s.visibilityLabel })),
        delLocalNoOrigin: rDelLocalNoOrigin.status,
        delAuthed: rDelAuthed.status,
        afterDel: rAfterDel.status,
        localAuthMismatchStatus: rLocalAuthMismatch.status,
        localAuthMismatchLocation: rLocalAuthMismatch.headers.get("location") || "",
        localAuthOkStatus: rLocalAuthOk.status,
        tokens: { link: pubLink.entry.token, auth: pubAuth.entry.token, linkDir: pubLinkDir.entry.token, authDir: pubAuthDir.entry.token },
      }));
      process.exit(0);
    `;
    const proc = Bun.spawn([process.execPath, "-e", script], {
      env: { ...process.env, OWNWARD_DATA_ROOT: dataRoot, OWNWARD_CONFIG_ROOT: dataRoot },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect(exitCode, stderr).toBe(0);
    const out = JSON.parse(stdout.trim().split("\n").at(-1)!);
    expect(out.pubLinkUrl).toBe(`https://own.example.com/share/link/${out.tokens.link}`);
    expect(out.pubAuthUrl).toBe(`https://own.example.com/share/auth/${out.tokens.auth}`);
    expect(out.newLinkStatus).toBe(200);
    expect(out.newLinkHasBody).toBe(true);
    expect(out.newLinkHasBrandMeta).toBe(true);
    expect(out.newLinkCsp).toContain("sandbox allow-scripts");
    expect(out.newLinkCsp).not.toContain("allow-same-origin");
    expect(out.newLinkCsp).toContain(`https://own.example.com/share/link/${out.tokens.link}/`);
    expect(out.newLinkRobots).toBe("noindex, nofollow");
    expect(out.legacyLinkStatus).toBe(200);
    expect(out.legacyLinkHasBody).toBe(true);
    expect(out.legacyLinkCsp).toContain(`https://own.example.com/share/${out.tokens.link}/`);
    expect(out.authHtmlStatus).toBe(401);
    expect(out.authHtmlHasPrompt).toBe(true);
    expect(out.authHtmlLeaksTitleOrBody).toBe(false);
    expect(out.authTextStatus).toBe(401);
    expect(out.authTextBody).toBe(SHARE_AUTH_REQUIRED_TEXT);
    expect(out.bypassLinkStatus).toBe(401);
    expect(out.bypassLinkHasPrompt).toBe(true);
    expect(out.bypassLinkLeaksSecret).toBe(false);
    expect(out.bypassSubStatus).toBe(401);
    expect(out.legacyAuthStatus).toBe(401);
    expect(out.legacyAuthBody).toBe(SHARE_AUTH_REQUIRED_TEXT);
    expect(out.badTokenStatus).toBe(401);
    expect(out.badTokenHasErr).toBe(true);
    expect(out.loginViaBypassStatus).toBe(302);
    expect(out.loginViaBypassLocation).toBe(`/share/auth/${out.tokens.auth}`);
    expect(out.authByCookieStatus).toBe(200);
    expect(out.authByCookieHasBody).toBe(true);
    expect(out.authByCookieCsp).toContain(`https://own.example.com/share/auth/${out.tokens.auth}/`);
    expect(out.authByCookieCsp).not.toContain("allow-same-origin");
    expect(out.authedBypassStatus).toBe(302);
    expect(out.authedBypassLocation).toBe(`/share/auth/${out.tokens.auth}`);
    expect(out.linkOnAuthStatus).toBe(302);
    expect(out.linkOnAuthLocation).toBe(`/share/link/${out.tokens.link}`);
    expect(out.legacyAuthOkStatus).toBe(200);
    expect(out.linkDirNoSlashStatus).toBe(302);
    expect(out.linkDirNoSlashLocation).toBe(`/share/link/${out.tokens.linkDir}/?q=1`);
    expect(out.linkDirSlashStatus).toBe(200);
    expect(out.linkDirSlashCsp).toContain(`https://own.example.com/share/link/${out.tokens.linkDir}/`);
    expect(out.linkDirSlashCsp).not.toContain("allow-same-origin");
    expect(out.linkDirSvgStatus).toBe(200);
    expect(out.linkDirSubNoSlashStatus).toBe(302);
    expect(out.linkDirSubNoSlashLocation).toBe(`/share/link/${out.tokens.linkDir}/docs/`);
    expect(out.linkDirSubSlashStatus).toBe(200);
    expect(out.legacyDirNoSlashStatus).toBe(302);
    expect(out.legacyDirNoSlashLocation).toBe(`/share/${out.tokens.linkDir}/`);
    expect(out.legacyDirSvgStatus).toBe(200);
    expect(out.authDirDenyStatus).toBe(401);
    expect(out.authDirNoSlashStatus).toBe(302);
    expect(out.authDirNoSlashLocation).toBe(`/share/auth/${out.tokens.authDir}/`);
    expect(out.authDirSlashStatus).toBe(200);
    expect(out.authDirSlashCsp).toContain(`https://own.example.com/share/auth/${out.tokens.authDir}/`);
    expect(out.authDirSlashCsp).not.toContain("allow-same-origin");
    expect(out.authDirSvgStatus).toBe(200);
    expect(out.ogIconStatus).toBe(200);
    expect(out.ogIconMime).toBe("image/png");
    expect(out.faviconStatus).toBe(200);
    expect(out.apiDenyStatus).toBe(401);
    expect(out.missingLegacyStatus).toBe(404);
    expect(out.missingLinkStatus).toBe(404);
    expect(out.missingAuthUnauthedStatus).toBe(401);
    expect(out.missingAuthAuthedStatus).toBe(404);
    const listedLink = out.listShares.find((s: any) => s.token === out.tokens.link);
    const listedAuth = out.listShares.find((s: any) => s.token === out.tokens.auth);
    expect(listedLink).toEqual({
      token: out.tokens.link,
      url: `https://own.example.com/share/link/${out.tokens.link}`,
      visibility: "link",
      visibilityLabel: "免登",
    });
    expect(listedAuth).toEqual({
      token: out.tokens.auth,
      url: `https://own.example.com/share/auth/${out.tokens.auth}`,
      visibility: "auth",
      visibilityLabel: "需令牌",
    });
    expect(out.delLocalNoOrigin).toBe(403);
    expect(out.delAuthed).toBe(200);
    expect(out.afterDel).toBe(404);
    expect(out.localAuthMismatchStatus).toBe(302);
    expect(out.localAuthMismatchLocation).toBe(`/share/auth/${out.tokens.auth}`);
    expect(out.localAuthOkStatus).toBe(200);
  });
});
