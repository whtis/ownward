import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  buildShareHtmlCsp,
  deleteShare,
  listShares,
  pruneExpiredShares,
  publishShare,
  resolveShareRequest,
  SHARE_TOKEN_RE,
} from "./share.ts";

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
  test("publishes inline HTML fragment with wrapper, high-entropy token, and sandbox CSP without allow-same-origin", () => {
    const shareDir = freshDir("ownward-share-");
    const res = publishShare(
      { title: "Q4 竞品对比", html: "<h1>竞品对比</h1><p>核心结论</p>", slug: "Q4 Pricing Review" },
      { root: shareDir, baseUrl: "https://own.example.com" },
    );

    expect(SHARE_TOKEN_RE.test(res.entry.token)).toBe(true);
    expect(res.url).toBe(`https://own.example.com/share/${res.entry.token}`);
    expect(existsSync(res.localPath)).toBe(true);
    expect(readFileSync(res.localPath, "utf8")).toContain("<!doctype html>");
    expect(readFileSync(res.localPath, "utf8")).toContain("竞品对比");

    const resolved = resolveShareRequest(res.entry.token, undefined, {
      root: shareDir,
      authed: false,
      requestOrigin: "https://own.example.com",
    });
    expect(resolved.kind).toBe("file");
    if (resolved.kind === "file") {
      expect(resolved.isHtml).toBe(true);
      expect(resolved.mime).toBe("text/html; charset=utf-8");
      expect(resolved.csp).toContain("sandbox allow-scripts");
      expect(resolved.csp).not.toContain("allow-same-origin");
      expect(resolved.csp).toContain("frame-ancestors 'none'");
      expect(resolved.csp).toContain(`https://own.example.com/share/${res.entry.token}/`);
      const servedHtml = Buffer.from(resolved.bin).toString("utf8");
      expect(servedHtml).toContain('rel="icon" type="image/svg+xml"');
      expect(servedHtml).toContain("%23E58D37");
      expect(servedHtml).toContain('property="og:image" content="https://own.example.com/icon-512.png"');
      expect(servedHtml).toContain('rel="apple-touch-icon"');
    }
    expect(buildShareHtmlCsp()).not.toContain("allow-same-origin");
  });

  test("enforces auth visibility, expiration, deletion, and pruning", () => {
    const shareDir = freshDir("ownward-share-auth-");
    const now = Date.parse("2026-12-04T12:00:00Z");
    const pub = publishShare(
      { title: "内部数据复盘", html: "<!doctype html><html><body>secret</body></html>", visibility: "auth", expiresDays: 3 },
      { root: shareDir, now },
    );

    const unauthed = resolveShareRequest(pub.entry.token, undefined, { root: shareDir, authed: false, now });
    expect(unauthed.kind).toBe("auth-required");

    const authed = resolveShareRequest(pub.entry.token, undefined, { root: shareDir, authed: true, now });
    expect(authed.kind).toBe("file");

    const expired = resolveShareRequest(pub.entry.token, undefined, { root: shareDir, authed: true, now: now + 4 * 86_400_000 });
    expect(expired.kind).toBe("expired");
    expect(listShares({ root: shareDir, now: now + 4 * 86_400_000 })).toHaveLength(0);
    expect(listShares({ root: shareDir, includeExpired: true, now: now + 4 * 86_400_000 })).toHaveLength(1);

    // 过期超过宽限期后被自动回收
    const pruned = pruneExpiredShares({ root: shareDir, now: now + 11 * 86_400_000, graceDays: 7 });
    expect(pruned).toBe(1);
    expect(existsSync(pub.localPath)).toBe(false);
    expect(listShares({ root: shareDir, includeExpired: true, now: now + 11 * 86_400_000 })).toHaveLength(0);

    // 手动删除
    const pub2 = publishShare({ title: "待撤销", html: "<p>temp</p>" }, { root: shareDir, now });
    expect(deleteShare(pub2.entry.token, { root: shareDir })).toBe(true);
    expect(existsSync(pub2.localPath)).toBe(false);
    expect(resolveShareRequest(pub2.entry.token, undefined, { root: shareDir, authed: true, now }).kind).toBe("not-found");
  });

  test("blocks path traversal, hidden files, symlinks, and disallowed file extensions", () => {
    const shareDir = freshDir("ownward-share-sec-");
    const srcDir = freshDir("ownward-share-src-");
    const outsideFile = join(freshDir("ownward-share-out-"), "secret.txt");
    writeFileSync(outsideFile, "TOP_SECRET");

    writeFileSync(join(srcDir, "index.html"), "<!doctype html><html><img src='chart.svg'></html>");
    writeFileSync(join(srcDir, "chart.svg"), "<svg></svg>");
    const pub = publishShare({ title: "带图报告", sourcePath: srcDir }, { root: shareDir });

    expect(resolveShareRequest(pub.entry.token, "chart.svg", { root: shareDir }).kind).toBe("file");
    expect(resolveShareRequest(pub.entry.token, "../index.json", { root: shareDir }).kind).toBe("not-found");
    expect(resolveShareRequest(pub.entry.token, "..%2Findex.json", { root: shareDir }).kind).toBe("not-found");
    expect(resolveShareRequest(pub.entry.token, ".hidden", { root: shareDir }).kind).toBe("not-found");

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

  test("remote listen=all serves link shares without token, gates auth shares, and protects DELETE /api/shares", async () => {
    const dataRoot = freshDir("ownward-share-http-data-");
    const shareRoot = freshDir("ownward-share-http-root-");
    const script = `
      import { readFileSync } from "fs";
      import { join } from "path";
      import { cfg } from ${JSON.stringify(join(import.meta.dir, "util.ts"))};
      import { publishShare } from ${JSON.stringify(join(import.meta.dir, "share.ts"))};
      const reservation = Bun.serve({ port: 0, fetch: () => new Response() });
      const port = reservation.port;
      reservation.stop(true);
      cfg.dashboard = { ...(cfg.dashboard || {}), port, listen: "all" };
      cfg.share = { root: ${JSON.stringify(shareRoot)}, defaultVisibility: "link", defaultExpireDays: 30 };
      const pubLink = publishShare({ title: "公开对比", html: "<h1>Hello Share</h1>", visibility: "link" });
      const pubAuth = publishShare({ title: "私密报告", html: "<h1>Private Share</h1>", visibility: "auth" });
      const { startServer } = await import(${JSON.stringify(join(import.meta.dir, "server.ts"))});
      const server = startServer({ port }), base = "http://127.0.0.1:" + server.port;
      const apiToken = readFileSync(join(process.env.OWNWARD_DATA_ROOT, "secrets/api-token.txt"), "utf8").trim();
      const remoteHdr = { "x-forwarded-for": "203.0.113.42", "x-forwarded-proto": "https", host: "own.example.com" };

      const rLink = await fetch(base + "/share/" + pubLink.entry.token, { headers: remoteHdr });
      const rLinkBody = await rLink.text();
      const rOgIcon = await fetch(base + "/icon-512.png", { headers: remoteHdr });
      const rFavicon = await fetch(base + "/favicon.ico", { headers: remoteHdr });
      const rApiDeny = await fetch(base + "/api/state", { headers: remoteHdr });
      const rAuthDeny = await fetch(base + "/share/" + pubAuth.entry.token, { headers: remoteHdr });
      const rAuthOk = await fetch(base + "/share/" + pubAuth.entry.token, { headers: { ...remoteHdr, authorization: "Bearer " + apiToken } });
      const rMissing = await fetch(base + "/share/aaaaaaaaaaaaaaaaaaaaaaaa", { headers: remoteHdr });
      const rDelLocalNoOrigin = await fetch(base + "/api/shares/" + pubLink.entry.token, { method: "DELETE" });
      const rDelAuthed = await fetch(base + "/api/shares/" + pubLink.entry.token, { method: "DELETE", headers: { ...remoteHdr, authorization: "Bearer " + apiToken } });
      const rAfterDel = await fetch(base + "/share/" + pubLink.entry.token, { headers: remoteHdr });

      server.stop(true);
      console.log(JSON.stringify({
        linkStatus: rLink.status,
        linkHasBody: rLinkBody.includes("Hello Share"),
        linkHasBrandMeta: rLinkBody.includes("https://own.example.com/icon-512.png") && rLinkBody.includes("%23E58D37"),
        ogIconStatus: rOgIcon.status,
        ogIconMime: rOgIcon.headers.get("content-type") || "",
        faviconStatus: rFavicon.status,
        apiDenyStatus: rApiDeny.status,
        linkCsp: rLink.headers.get("content-security-policy") || "",
        linkRobots: rLink.headers.get("x-robots-tag") || "",
        authDenyStatus: rAuthDeny.status,
        authOkStatus: rAuthOk.status,
        missingStatus: rMissing.status,
        delLocalNoOrigin: rDelLocalNoOrigin.status,
        delAuthed: rDelAuthed.status,
        afterDel: rAfterDel.status,
      }));
      process.exit(0);
    `;
    const proc = Bun.spawn([process.execPath, "-e", script], {
      env: { ...process.env, OWNWARD_DATA_ROOT: dataRoot },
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
    expect(out.linkStatus).toBe(200);
    expect(out.linkHasBody).toBe(true);
    expect(out.linkHasBrandMeta).toBe(true);
    expect(out.ogIconStatus).toBe(200);
    expect(out.ogIconMime).toBe("image/png");
    expect(out.faviconStatus).toBe(200);
    expect(out.apiDenyStatus).toBe(401);
    expect(out.linkCsp).toContain("sandbox allow-scripts");
    expect(out.linkCsp).not.toContain("allow-same-origin");
    expect(out.linkRobots).toBe("noindex, nofollow");
    expect(out.authDenyStatus).toBe(401);
    expect(out.authOkStatus).toBe(200);
    expect(out.missingStatus).toBe(404);
    expect(out.delLocalNoOrigin).toBe(403);
    expect(out.delAuthed).toBe(200);
    expect(out.afterDel).toBe(404);
  });
});
