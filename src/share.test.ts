import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { findAgentTool } from "./agent-tool-registry.ts";
import { extractShareTokensFromText } from "./share-envelope.ts";
import {
  appendSharePasscodeHash,
  buildShareHtmlCsp,
  checkPasscodeRateLimit,
  decryptSharePasscode,
  deleteShare,
  deleteShares,
  encryptSharePasscode,
  formatShareDateInTz,
  generateSharePasscode,
  listAdminShares,
  listSharesForContext,
  MAX_SHARE_REVISIONS,
  normalizeShareVisibility,
  parseShareExpiresAt,
  parseShareRoutePath,
  organizeShares,
  publishShare,
  registerShareTools,
  resetPasscodeRateLimitsForTests,
  resolveShareRequest,
  rollbackShare,
  SHARE_PASSCODE_ALPHABET,
  SHARE_PASSCODE_COOKIE,
  SHARE_PASSCODE_REQUIRED_TEXT,
  SHARE_PRIVATE_DENIED_TEXT,
  shareDirectUrlFor,
  sharePathFor,
  shareVisibilityLabel,
  signPasscodeCookie,
  updateShare,
  validateSharePasscode,
  verifyPasscodeCookie,
  verifyShareUnlock,
} from "./share.ts";
import { cfg } from "./util.ts";

const roots: string[] = [];
const freshDir = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  roots.push(d);
  return d;
};

afterEach(() => {
  resetPasscodeRateLimitsForTests();
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe("share HTML hosting (3-tier auth, passcode isolation, admin API)", () => {
  test("parses /share/private, /share/code, /share/link, legacy /share/auth, /share, and ~a/~p asset grants", () => {
    const tok = "AbCdEfGhIjKlMnOpQrStUv";
    expect(parseShareRoutePath(`/share/private/${tok}`)).toEqual({
      mode: "private",
      token: tok,
      subPath: undefined,
      hasTrailingSlash: false,
      basePath: `/share/private/${tok}`,
    });
    expect(parseShareRoutePath(`/share/code/${tok}/`)).toEqual({
      mode: "passcode",
      token: tok,
      subPath: "",
      hasTrailingSlash: true,
      basePath: `/share/code/${tok}`,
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
    const assetParsed = parseShareRoutePath(`/share/code/${tok}/~a/6789abcd.AbCdEfGhIjKlMnOpQrStUvWxYz012345/assets/app.css`);
    expect(assetParsed).toEqual({
      mode: "passcode",
      token: tok,
      subPath: "assets/app.css",
      hasTrailingSlash: false,
      basePath: `/share/code/${tok}`,
      assetGrant: { kind: "a", grant: "6789abcd.AbCdEfGhIjKlMnOpQrStUvWxYz012345" },
    });
    for (const bad of ["/share", "/share/", "/share/link", "/share/code", "/share/private", "/share/auth", "/share/link/short", `/share/other/${tok}`]) {
      expect(parseShareRoutePath(bad)).toBeNull();
    }
    expect(sharePathFor("private", tok)).toBe(`/share/private/${tok}`);
    expect(sharePathFor("passcode", tok)).toBe(`/share/code/${tok}`);
    expect(sharePathFor("link", tok)).toBe(`/share/link/${tok}`);
    expect(shareVisibilityLabel("private")).toBe("私密");
    expect(shareVisibilityLabel("passcode")).toBe("凭码");
    expect(shareVisibilityLabel("link")).toBe("免登");
    // fail-closed 映射
    expect(normalizeShareVisibility("auth")).toBe("private");
    expect(normalizeShareVisibility("corrupted")).toBe("private");
    expect(normalizeShareVisibility(undefined)).toBe("private");
    expect(normalizeShareVisibility("passcode")).toBe("passcode");
    expect(normalizeShareVisibility("link")).toBe("link");
  });

  test("generates unambiguous 6-char passcodes and encrypts/decrypts bound to token with local derived key", () => {
    const dataRoot = freshDir("ownward-share-key-");
    for (let i = 0; i < 40; i++) {
      const code = generateSharePasscode(6);
      expect(code.length).toBe(6);
      for (const ch of code) {
        expect(SHARE_PASSCODE_ALPHABET.includes(ch)).toBe(true);
        expect(["0", "O", "1", "I", "L"].includes(ch)).toBe(false);
      }
    }
    expect(validateSharePasscode("ab12")).toBe("ab12");
    expect(validateSharePasscode("  MyCode#2026  ")).toBe("MyCode#2026");
    expect(validateSharePasscode("abc")).toBeNull();
    expect(validateSharePasscode("a".repeat(33))).toBeNull();
    expect(validateSharePasscode("has space")).toBeNull();

    const tokA = "AbCdEfGhIjKlMnOpQrStUv";
    const tokB = "ZyXwVuTsRqPoNmLkJiHgFe";
    const cipher = encryptSharePasscode("K7M9P2", tokA, dataRoot);
    expect(cipher).not.toContain("K7M9P2");
    expect(decryptSharePasscode(cipher, tokA, dataRoot)).toBe("K7M9P2");
    // AAD 绑定 token：把密文挪给另一条分享必须解密失败
    expect(decryptSharePasscode(cipher, tokB, dataRoot)).toBeNull();
  });

  test("defaults new shares to passcode, enforces single-page cookie isolation, immediate reset invalidation, and IP+token backoff", () => {
    const shareDir = freshDir("ownward-share-code-");
    const dataRoot = freshDir("ownward-share-data-");
    const now = Date.parse("2026-12-08T10:00:00Z");

    const prevDefault = cfg.share?.defaultVisibility;
    cfg.share = { ...(cfg.share || {}), defaultVisibility: "passcode" };
    try {
      const pubA = publishShare(
        { title: "凭码报告 A", html: "<h1>Report A</h1>", summary: "核心财务对比", expiresDays: 3 },
        { root: shareDir, dataRoot, now, baseUrl: "https://own.example.com" },
      );
      const pubB = publishShare(
        { title: "凭码报告 B", html: "<h1>Report B</h1>", passcode: "Custom888" },
        { root: shareDir, dataRoot, now, baseUrl: "https://own.example.com" },
      );

      expect(pubA.entry.visibility).toBe("passcode");
      expect(pubA.plainUrl).toBe(`https://own.example.com/share/code/${pubA.entry.token}`);
      expect(pubA.url).toBe(`https://own.example.com/share/code/${pubA.entry.token}#code=${pubA.passcode}`);
      expect(pubA.visibilityLabel).toBe("凭码");
      expect(pubA.passcode).toBeTruthy();
      expect(pubA.passcode!.length).toBe(6);
      expect(pubA.entry.passcodeVersion).toBe(1);
      expect(pubA.entry.passcodeHash).toStartWith("scrypt$");
      expect(decryptSharePasscode(pubA.entry.passcodeCipher, pubA.entry.token, dataRoot)).toBe(pubA.passcode!);

      // 未解锁访问 /share/code/<tok> 或手工拼 /share/link/<tok> 一律拦截要求访问码
      expect(resolveShareRequest(pubA.entry.token, undefined, { root: shareDir, dataRoot, routeMode: "passcode", ownerAuthed: false, now }).kind).toBe("passcode-required");
      expect(resolveShareRequest(pubA.entry.token, undefined, { root: shareDir, dataRoot, routeMode: "link", ownerAuthed: false, now }).kind).toBe("passcode-required");
      // 已登录工作台本人免输码放行
      const ownerView = resolveShareRequest(pubA.entry.token, undefined, { root: shareDir, dataRoot, routeMode: "passcode", ownerAuthed: true, now, requestOrigin: "https://own.example.com" });
      expect(ownerView.kind).toBe("file");
      if (ownerView.kind === "file") {
        expect(ownerView.csp).toContain("sandbox allow-scripts allow-popups allow-downloads allow-modals;");
        expect(ownerView.csp).not.toContain("allow-same-origin");
        expect(ownerView.csp).toContain("frame-ancestors 'none'");
      }
      // 资料库预览模式仅对 ownerAuthed 放行 frame-ancestors 'self'
      const ownerPreview = resolveShareRequest(pubA.entry.token, undefined, { root: shareDir, dataRoot, routeMode: "passcode", ownerAuthed: true, previewMode: true, now, requestOrigin: "https://own.example.com" });
      expect(ownerPreview.kind).toBe("file");
      if (ownerPreview.kind === "file") {
        expect(ownerPreview.allowFrame).toBe(true);
        expect(ownerPreview.csp).toContain("allow-modals");
        expect(ownerPreview.csp).toContain("form-action 'none'");
        if (ownerView.kind === "file") {
          expect(ownerPreview.bin).toEqual(ownerView.bin);
          expect(ownerPreview.etag).not.toBe(ownerView.etag);
        }
        expect(ownerPreview.csp).toContain("frame-ancestors 'self'");
        expect(ownerPreview.csp).not.toContain("allow-same-origin");
      }

      // IP + token 连续失败限速与退避锁定（前 4 次 401，第 5 次锁定 30s）
      for (let i = 1; i <= 4; i++) {
        expect(verifyShareUnlock(pubA.entry.token, "WRONG1", { ip: "198.51.100.1", root: shareDir, dataRoot, now }).kind).toBe("invalid");
      }
      const fifth = verifyShareUnlock(pubA.entry.token, "WRONG1", { ip: "198.51.100.1", root: shareDir, dataRoot, now });
      expect(fifth.kind).toBe("rate-limited");
      if (fifth.kind === "rate-limited") expect(fifth.retryAfterSec).toBeGreaterThanOrEqual(29);
      // 锁定期内即使输对码也拒绝
      expect(verifyShareUnlock(pubA.entry.token, pubA.passcode!, { ip: "198.51.100.1", root: shareDir, dataRoot, now: now + 5_000 }).kind).toBe("rate-limited");
      // 不同 IP 或不同 token 互不影响
      expect(checkPasscodeRateLimit("198.51.100.2", pubA.entry.token, now).blocked).toBe(false);
      expect(checkPasscodeRateLimit("198.51.100.1", pubB.entry.token, now).blocked).toBe(false);

      // 锁定期满后输对访问码签发单页 Cookie
      const unlocked = verifyShareUnlock(pubA.entry.token, pubA.passcode!, { ip: "198.51.100.1", root: shareDir, dataRoot, now: now + 35_000 });
      expect(unlocked.kind).toBe("ok");
      if (unlocked.kind !== "ok") throw new Error("expected unlock ok");
      expect(unlocked.maxAgeSec).toBeLessThanOrEqual(24 * 3600);

      // 凭单页 Cookie 可访问 A，绝不能跨页访问 B
      const readA = resolveShareRequest(pubA.entry.token, undefined, { root: shareDir, dataRoot, routeMode: "passcode", ownerAuthed: false, passcodeCookie: unlocked.cookieValue, now: now + 36_000 });
      expect(readA.kind).toBe("file");
      const crossB = resolveShareRequest(pubB.entry.token, undefined, { root: shareDir, dataRoot, routeMode: "passcode", ownerAuthed: false, passcodeCookie: unlocked.cookieValue, now: now + 36_000 });
      expect(crossB.kind).toBe("passcode-required");

      // 重置访问码递增 passcodeVersion，旧访客 Cookie 立即失效
      const resetRes = updateShare(pubA.entry.token, { resetPasscode: true }, { root: shareDir, dataRoot, now: now + 40_000 });
      expect(resetRes.ok).toBe(true);
      if (resetRes.ok) {
        expect(resetRes.share.passcodeVersion).toBe(2);
        expect(resetRes.share.passcode).toBeTruthy();
        expect(resetRes.share.passcode).not.toBe(pubA.passcode);
      }
      const afterReset = resolveShareRequest(pubA.entry.token, undefined, { root: shareDir, dataRoot, routeMode: "passcode", ownerAuthed: false, passcodeCookie: unlocked.cookieValue, now: now + 41_000 });
      expect(afterReset.kind).toBe("passcode-required");

      // Cookie 过期时间受分享过期时间约束
      const nearExpire = publishShare({ title: "短时分享", html: "<p>short</p>", visibility: "passcode", expiresDays: 1 }, { root: shareDir, dataRoot, now });
      const shortCookie = signPasscodeCookie(nearExpire.entry, { dataRoot, now: now + 23 * 3600 * 1000 });
      expect(shortCookie.maxAgeSec).toBeLessThanOrEqual(3600);
      expect(verifyPasscodeCookie(shortCookie.value, nearExpire.entry, { dataRoot, now: now + 23 * 3600 * 1000 + 1000 }).ok).toBe(true);
      expect(verifyPasscodeCookie(shortCookie.value, nearExpire.entry, { dataRoot, now: now + 25 * 3600 * 1000 }).ok).toBe(false);
    } finally {
      cfg.share = { ...(cfg.share || {}), defaultVisibility: prevDefault };
    }
  });

  test("handles legacy auth/corrupted visibility fail-closed as private, permanent expiresAt:null and retention after expiry, and safe deletion", () => {
    const shareDir = freshDir("ownward-share-priv-");
    const dataRoot = freshDir("ownward-share-priv-data-");
    const now = Date.parse("2026-12-04T12:00:00Z");

    // 历史 "auth" 入参自动映射为 private
    const pubPriv = publishShare(
      { title: "绝密复盘", html: "<!doctype html><html><body>secret</body></html>", visibility: "auth", expiresDays: 3 },
      { root: shareDir, dataRoot, now, baseUrl: "https://own.example.com" },
    );
    expect(pubPriv.entry.visibility).toBe("private");
    expect(pubPriv.url).toBe(`https://own.example.com/share/private/${pubPriv.entry.token}`);
    expect(pubPriv.visibilityLabel).toBe("私密");

    // 任意路径未登录一律返回 private-denied，绝不暴露过期状态
    expect(resolveShareRequest(pubPriv.entry.token, undefined, { root: shareDir, dataRoot, routeMode: "private", ownerAuthed: false, now }).kind).toBe("private-denied");
    expect(resolveShareRequest(pubPriv.entry.token, undefined, { root: shareDir, dataRoot, routeMode: "auth", ownerAuthed: false, now }).kind).toBe("private-denied");
    expect(resolveShareRequest(pubPriv.entry.token, undefined, { root: shareDir, dataRoot, routeMode: "link", ownerAuthed: false, now: now + 10 * 86_400_000 }).kind).toBe("private-denied");
    expect(resolveShareRequest(pubPriv.entry.token, undefined, { root: shareDir, dataRoot, routeMode: "legacy", ownerAuthed: false, now }).kind).toBe("private-denied");
    // 不存在的 private/auth token 未登录同样返回 private-denied
    expect(resolveShareRequest("aaaaaaaaaaaaaaaaaaaaaaaa", undefined, { root: shareDir, dataRoot, routeMode: "private", ownerAuthed: false, now }).kind).toBe("private-denied");
    expect(resolveShareRequest("aaaaaaaaaaaaaaaaaaaaaaaa", undefined, { root: shareDir, dataRoot, routeMode: "auth", ownerAuthed: false, now }).kind).toBe("private-denied");
    expect(resolveShareRequest("aaaaaaaaaaaaaaaaaaaaaaaa", undefined, { root: shareDir, dataRoot, routeMode: "private", ownerAuthed: true, now }).kind).toBe("not-found");

    // 已登录经旧 /share/auth/ 或 /share/ 或 /share/link/ 自动规范化重定向到 /share/private/
    expect(resolveShareRequest(pubPriv.entry.token, undefined, { root: shareDir, dataRoot, routeMode: "auth", ownerAuthed: true, now })).toMatchObject({
      kind: "redirect",
      location: `/share/private/${pubPriv.entry.token}`,
      reason: "visibility-mismatch",
    });
    expect(resolveShareRequest(pubPriv.entry.token, undefined, { root: shareDir, dataRoot, routeMode: "legacy", ownerAuthed: true, now })).toMatchObject({
      kind: "redirect",
      location: `/share/private/${pubPriv.entry.token}`,
      reason: "visibility-mismatch",
    });

    // 永久分享（expiresAt: null）不设到期时间
    const pubPerm = publishShare(
      { title: "永久架构文档", html: "<p>forever</p>", visibility: "link", expiresDays: 0 },
      { root: shareDir, dataRoot, now, baseUrl: "https://own.example.com" },
    );
    expect(pubPerm.entry.expiresAt).toBeNull();

    // 损坏 visibility 字段 fail-closed 按 private 处理
    const indexPath = join(shareDir, "index.json");
    const rawIdx = JSON.parse(readFileSync(indexPath, "utf8"));
    rawIdx.items.push({
      token: "CorruptedVisToken12345678",
      title: "损坏记录",
      slug: "bad",
      relDir: pubPerm.entry.relDir,
      entry: "index.html",
      visibility: "corrupted-value",
      createdAt: new Date(now).toISOString(),
      expiresAt: null,
      bytes: 10,
    });
    writeFileSync(indexPath, JSON.stringify(rawIdx));
    expect(resolveShareRequest("CorruptedVisToken12345678", undefined, { root: shareDir, dataRoot, routeMode: "link", ownerAuthed: false, now }).kind).toBe("private-denied");

    // 过期仅拦截访问，100 天后仍能在管理列表找到发布内容。
    const ended = listAdminShares({ root: shareDir, dataRoot, now: now + 100 * 86_400_000, includeExpired: true });
    expect(ended.shares.find(x => x.token === pubPriv.entry.token)?.expired).toBe(true);
    expect(existsSync(pubPriv.localPath)).toBe(true);
    expect(existsSync(pubPerm.localPath)).toBe(true);

    // 切换 link -> passcode 自动生成 6 位码；切回 private 立即失效；删除安全清理目录
    const toCode = updateShare(pubPerm.entry.token, { visibility: "passcode" }, { root: shareDir, dataRoot, now });
    expect(toCode.ok).toBe(true);
    if (toCode.ok) {
      expect(toCode.generatedPasscode).toBe(true);
      expect(toCode.share.passcode?.length).toBe(6);
      const unlocked = verifyShareUnlock(pubPerm.entry.token, toCode.share.passcode!, { ip: "10.0.0.1", root: shareDir, dataRoot, now });
      expect(unlocked.kind).toBe("ok");
      // 切回 private -> 再切回 passcode：旧 Cookie 必须彻底失效
      updateShare(pubPerm.entry.token, { visibility: "private" }, { root: shareDir, dataRoot, now: now + 1000 });
      expect(resolveShareRequest(pubPerm.entry.token, undefined, { root: shareDir, dataRoot, routeMode: "passcode", ownerAuthed: false, passcodeCookie: unlocked.kind === "ok" ? unlocked.cookieValue : "", now: now + 2000 }).kind).toBe("private-denied");
      updateShare(pubPerm.entry.token, { visibility: "passcode" }, { root: shareDir, dataRoot, now: now + 3000 });
      expect(resolveShareRequest(pubPerm.entry.token, undefined, { root: shareDir, dataRoot, routeMode: "passcode", ownerAuthed: false, passcodeCookie: unlocked.kind === "ok" ? unlocked.cookieValue : "", now: now + 4000 }).kind).toBe("passcode-required");
    }

    // 防止越界 relDir 删除外部目录
    const outsideDir = freshDir("ownward-share-outside-");
    const marker = join(outsideDir, "keep.txt");
    writeFileSync(marker, "keep");
    const rawIdx2 = JSON.parse(readFileSync(indexPath, "utf8"));
    rawIdx2.items.push({
      token: "EscapeRelDirToken12345678",
      title: "恶意路径",
      slug: "evil",
      relDir: `../../${outsideDir.split("/").pop()}`,
      entry: "index.html",
      visibility: "private",
      createdAt: new Date(now).toISOString(),
      expiresAt: null,
      bytes: 10,
    });
    writeFileSync(indexPath, JSON.stringify(rawIdx2));
    expect(deleteShare("EscapeRelDirToken12345678", { root: shareDir })).toBe(true);
    expect(existsSync(marker)).toBe(true);

    // 正常删除清理磁盘文件
    expect(deleteShare(pubPerm.entry.token, { root: shareDir })).toBe(true);
    expect(existsSync(pubPerm.localPath)).toBe(false);
  });

  test("directory share in passcode mode injects signed asset base without allow-same-origin and revokes on passcode reset", () => {
    const shareDir = freshDir("ownward-share-dir-");
    const dataRoot = freshDir("ownward-share-dir-data-");
    const srcDir = freshDir("ownward-share-dir-src-");
    const now = Date.parse("2026-12-08T12:00:00Z");

    mkdirSync(join(srcDir, "docs"), { recursive: true });
    mkdirSync(join(srcDir, "assets"), { recursive: true });
    writeFileSync(join(srcDir, "index.html"), "<!doctype html><html><head><link rel='stylesheet' href='assets/app.css'><script src='assets/app.js'></script></head><body><img src='chart.svg'><a href='docs/'>Docs</a></body></html>");
    writeFileSync(join(srcDir, "chart.svg"), "<svg xmlns='http://www.w3.org/2000/svg'></svg>");
    writeFileSync(join(srcDir, "assets", "app.css"), "body{color:rgb(12,34,56)}");
    writeFileSync(join(srcDir, "assets", "app.js"), "window.__APP_LOADED=true;");
    writeFileSync(join(srcDir, "docs", "index.html"), "<!doctype html><html><body>Nested Docs</body></html>");

    const pubDir = publishShare({ title: "凭码目录站点", sourcePath: srcDir, visibility: "passcode" }, { root: shareDir, dataRoot, now, baseUrl: "https://own.example.com" });
    expect(pubDir.entry.isDir).toBe(true);
    const unlocked = verifyShareUnlock(pubDir.entry.token, pubDir.passcode!, { ip: "198.51.100.7", root: shareDir, dataRoot, now });
    expect(unlocked.kind).toBe("ok");
    if (unlocked.kind !== "ok") throw new Error("unlock failed");

    // 缺末尾斜杠自动补 /
    expect(resolveShareRequest(pubDir.entry.token, undefined, { root: shareDir, dataRoot, routeMode: "passcode", passcodeCookie: unlocked.cookieValue, hasTrailingSlash: false, now })).toMatchObject({
      kind: "redirect",
      location: `/share/code/${pubDir.entry.token}/`,
      reason: "trailing-slash",
    });

    // 带末尾斜杠返回 HTML：严格无 allow-same-origin，且注入签名子资源 <base href="/share/code/<tok>/~a/<grant>/">
    const page = resolveShareRequest(pubDir.entry.token, "", {
      root: shareDir,
      dataRoot,
      routeMode: "passcode",
      passcodeCookie: unlocked.cookieValue,
      hasTrailingSlash: true,
      requestOrigin: "https://own.example.com",
      now,
    });
    expect(page.kind).toBe("file");
    if (page.kind !== "file") throw new Error("expected file");
    expect(page.csp).toContain("sandbox allow-scripts allow-popups allow-downloads allow-modals;");
    expect(page.csp).not.toContain("allow-same-origin");
    const html = Buffer.from(page.bin).toString("utf8");
    const baseMatch = html.match(/<base href="(\/share\/code\/[^"]+\/~a\/([^/"]+)\/)">/);
    expect(baseMatch).toBeTruthy();
    const grant = baseMatch![2]!;
    expect(page.csp).toContain(`https://own.example.com/share/code/${pubDir.entry.token}/~a/${grant}/`);

    // 无 Cookie 凭 ~a/<grant> 加载独立 CSS / JS / SVG 子资源
    const cssRes = resolveShareRequest(pubDir.entry.token, "assets/app.css", {
      root: shareDir,
      dataRoot,
      routeMode: "passcode",
      ownerAuthed: false,
      assetGrant: { kind: "a", grant },
      now,
    });
    expect(cssRes.kind).toBe("file");
    if (cssRes.kind === "file") {
      expect(cssRes.mime).toBe("text/css; charset=utf-8");
      expect(Buffer.from(cssRes.bin).toString("utf8")).toContain("rgb(12,34,56)");
    }
    const svgRes = resolveShareRequest(pubDir.entry.token, "chart.svg", {
      root: shareDir,
      dataRoot,
      routeMode: "passcode",
      ownerAuthed: false,
      assetGrant: { kind: "a", grant },
      now,
    });
    expect(svgRes.kind).toBe("file");
    if (svgRes.kind === "file") {
      expect(svgRes.csp).toContain("sandbox;");
      expect(svgRes.csp).not.toContain("allow-modals");
      expect(svgRes.csp).not.toContain("allow-scripts");
      expect(svgRes.csp).not.toContain("allow-same-origin");
    }

    // 通过 ~a/<grant> 访问子页面 HTML 时 302 跳回干净规范路径
    const subHtmlViaGrant = resolveShareRequest(pubDir.entry.token, "docs/", {
      root: shareDir,
      dataRoot,
      routeMode: "passcode",
      ownerAuthed: false,
      assetGrant: { kind: "a", grant },
      now,
    });
    expect(subHtmlViaGrant).toMatchObject({
      kind: "redirect",
      location: `/share/code/${pubDir.entry.token}/docs/`,
      reason: "asset-html",
    });

    // 重置访问码后，旧 ~a/<grant> 立即失效！
    updateShare(pubDir.entry.token, { resetPasscode: true }, { root: shareDir, dataRoot, now: now + 1000 });
    expect(resolveShareRequest(pubDir.entry.token, "assets/app.css", {
      root: shareDir,
      dataRoot,
      routeMode: "passcode",
      ownerAuthed: false,
      assetGrant: { kind: "a", grant },
      now: now + 2000,
    }).kind).toBe("passcode-required");
  });

  test("publish_share and list_shares MCP tools default to passcode, return code+expiry, and auto-capture source", async () => {
    const shareDir = freshDir("ownward-share-mcp-");
    const prevShare = cfg.share;
    const prevNotify = cfg.notify;
    cfg.share = { root: shareDir, defaultVisibility: "passcode", defaultExpireDays: 30 };
    cfg.notify = { ...(cfg.notify || {}), workbenchUrl: "https://own.example.com" };
    try {
      registerShareTools();
      const pubTool = findAgentTool("publish_share", "task");
      const listTool = findAgentTool("list_shares", "task");
      expect(pubTool).toBeDefined();
      expect(listTool).toBeDefined();
      expect(pubTool!.description).toContain("/share/code/<token>");
      expect(pubTool!.description).toContain("/share/private/<token>");

      const fakeCaller = {
        mainTask: { id: "t-share-1", roleId: "owner-internal", roleName: "ownward Owner" },
        sessionId: "sess-abc-123",
        sessionLive: true,
        kind: "task" as const,
      } as any;

      const rDefault = await pubTool!.handler(fakeCaller, { title: "默认凭码调研", html: "<h1>Default Passcode</h1>", summary: "一句话摘要" }) as any;
      const rLink = await pubTool!.handler(fakeCaller, { title: "公开简报", html: "<h1>Public</h1>", visibility: "link", expires_days: 0 }) as any;
      const rPriv = await pubTool!.handler(fakeCaller, { title: "私密笔记", html: "<h1>Private</h1>", visibility: "private" }) as any;

      expect(rDefault).toMatchObject({
        ok: true,
        visibility: "passcode",
        visibility_label: "凭码",
        source: { taskId: "t-share-1", sessionId: "sess-abc-123", roleId: "owner-internal", roleName: "ownward Owner" },
      });
      expect(rDefault.plain_url).toBe(`https://own.example.com/share/code/${rDefault.token}`);
      expect(rDefault.url).toBe(`https://own.example.com/share/code/${rDefault.token}#code=${rDefault.passcode}`);
      expect(rDefault.direct_url).toBe(rDefault.url);
      expect(rDefault.passcode).toBeTruthy();
      expect(rDefault.passcode.length).toBe(6);
      expect(rDefault.share_summary).toContain("[凭码]");
      expect(rDefault.share_summary).toContain(`#code=${rDefault.passcode}`);
      expect(rDefault.share_summary).toContain(rDefault.passcode);

      expect(rLink).toMatchObject({ ok: true, visibility: "link", visibility_label: "免登", expires_at: null, passcode: null });
      expect(rLink.url).toBe(`https://own.example.com/share/link/${rLink.token}`);
      expect(rPriv).toMatchObject({ ok: true, visibility: "private", visibility_label: "私密", passcode: null });
      expect(rPriv.url).toBe(`https://own.example.com/share/private/${rPriv.token}`);

      // list_shares 批量列出不暴露其他分享的明文访问码
      const listed = await listTool!.handler(fakeCaller, { limit: 10 }) as any;
      expect(listed.ok).toBe(true);
      expect(listed.count).toBe(3);
      const defItem = listed.shares.find((s: any) => s.token === rDefault.token);
      expect(defItem).toMatchObject({
        visibility: "passcode",
        visibility_label: "凭码",
        has_passcode: true,
        role_id: "owner-internal",
        role_name: "ownward Owner",
      });
      expect("passcode" in defItem).toBe(false);

      // listAdminShares 管理员视角可解密查看访问码、按关键词和权限筛选
      const adminPass = listAdminShares({ root: shareDir, q: "一句话摘要", visibility: "passcode", includeExpired: true });
      expect(adminPass.shares).toHaveLength(1);
      expect(adminPass.shares[0]!.passcode).toBe(rDefault.passcode);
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
    const pub = publishShare({ title: "带图报告", sourcePath: srcDir, visibility: "link" }, { root: shareDir });

    expect(resolveShareRequest(pub.entry.token, "chart.svg", { root: shareDir, routeMode: "link" }).kind).toBe("file");
    expect(resolveShareRequest(pub.entry.token, "../index.json", { root: shareDir, routeMode: "link" }).kind).toBe("not-found");
    expect(resolveShareRequest(pub.entry.token, "..%2Findex.json", { root: shareDir, routeMode: "link" }).kind).toBe("not-found");
    expect(resolveShareRequest(pub.entry.token, ".hidden", { root: shareDir, routeMode: "link" }).kind).toBe("not-found");

    symlinkSync(outsideFile, join(shareDir, pub.entry.relDir, "leak.txt"));
    expect(resolveShareRequest(pub.entry.token, "leak.txt", { root: shareDir, routeMode: "link" }).kind).toBe("not-found");

    const badSrc = freshDir("ownward-share-bad-");
    writeFileSync(join(badSrc, "index.html"), "<!doctype html><html></html>");
    writeFileSync(join(badSrc, "run.sh"), "#!/bin/sh\necho hi");
    expect(() => publishShare({ title: "非法文件", sourcePath: badSrc }, { root: shareDir })).toThrow(/不支持分享该文件类型/);

    const linkSrc = freshDir("ownward-share-link-");
    writeFileSync(join(linkSrc, "index.html"), "<!doctype html><html></html>");
    symlinkSync(outsideFile, join(linkSrc, "escape.txt"));
    expect(() => publishShare({ title: "含软链", sourcePath: linkSrc }, { root: shareDir })).toThrow(/符号链接/);
  });

  test("HTTP integration (listen=all): 3-tier routes, POST-only passcode unlock, reset kickout, dir assets, admin CRUD & sandbox protection", async () => {
    const dataRoot = freshDir("ownward-share-http-data-");
    const shareDir = freshDir("ownward-share-http-root-");
    const siteDir = freshDir("ownward-share-http-site-");
    mkdirSync(join(siteDir, "assets"), { recursive: true });
    mkdirSync(join(siteDir, "docs"), { recursive: true });
    writeFileSync(join(siteDir, "index.html"), "<!doctype html><html><head><link rel='stylesheet' href='assets/app.css'></head><body><h1>Dir Passcode Home</h1><img src='chart.svg'><a href='docs/'>Docs</a></body></html>");
    writeFileSync(join(siteDir, "assets", "app.css"), "body{background:#123456}");
    writeFileSync(join(siteDir, "chart.svg"), "<svg xmlns='http://www.w3.org/2000/svg'></svg>");
    writeFileSync(join(siteDir, "docs", "index.html"), "<!doctype html><html><body>Sub Docs Page</body></html>");

    const script = `
      import { readFileSync } from "fs";
      import { join } from "path";
      import { cfg } from ${JSON.stringify(join(import.meta.dir, "util.ts"))};
      import { publishShare } from ${JSON.stringify(join(import.meta.dir, "share.ts"))};
      const reservation = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
      const port = reservation.port;
      reservation.stop(true);
      cfg.dashboard = { ...(cfg.dashboard || {}), port, listen: "all" };
      cfg.notify = { ...(cfg.notify || {}), workbenchUrl: "https://own.example.com" };
      cfg.share = { root: ${JSON.stringify(shareDir)}, defaultVisibility: "passcode", defaultExpireDays: 30 };

      const pubLink = publishShare({ title: "公开对比", html: "<h1>Hello Link</h1>", visibility: "link" });
      const pubPriv = publishShare({ title: "绝密内部代号XYZ", html: "<h1>Private Only</h1>", visibility: "private" });
      const pubCode = publishShare({ title: "单页凭码", html: "<h1>Passcode Single</h1>", visibility: "passcode" });
      const pubCodeDir = publishShare({ title: "目录凭码站点", sourcePath: ${JSON.stringify(siteDir)}, visibility: "passcode" });

      const { startServer } = await import(${JSON.stringify(join(import.meta.dir, "server.ts"))});
      const server = startServer({ port }), base = "http://127.0.0.1:" + server.port;
      const apiToken = readFileSync(join(process.env.OWNWARD_DATA_ROOT, "secrets/api-token.txt"), "utf8").trim();
      const remoteHdr = { "x-forwarded-for": "203.0.113.42", "x-forwarded-proto": "https", host: "own.example.com" };
      const remoteHtmlHdr = { ...remoteHdr, accept: "text/html,application/xhtml+xml" };
      const remoteAuthHdr = { ...remoteHdr, authorization: "Bearer " + apiToken };

      // 1. /share/link 免登；旧 /share/<tok> 302 规范化跳到 /share/link/<tok>
      const rLink = await fetch(base + "/share/link/" + pubLink.entry.token, { headers: remoteHdr, redirect: "manual" });
      const rLinkBody = await rLink.text();
      const desktop = await fetch(base + "/share/link/" + pubLink.entry.token, {
        headers: { ...remoteHdr, "user-agent": "AppleWebKit OwnwardDesktop/Test", "if-none-match": rLink.headers.get("etag") },
      });
      const desktopBody = await desktop.text();
      const rLegacyLink = await fetch(base + "/share/" + pubLink.entry.token, { headers: remoteHdr, redirect: "manual" });

      // 2. private（含旧 /share/auth/ 和手工拼 /share/link/）：401 提示仅本人可查看，绝不提示或接受主 Token
      const rPrivDeny = await fetch(base + "/share/private/" + pubPriv.entry.token, { headers: remoteHtmlHdr, redirect: "manual" });
      const rPrivDenyBody = await rPrivDeny.text();
      const rPrivWithMasterTokQuery = await fetch(base + "/share/private/" + pubPriv.entry.token + "?token=" + apiToken, { headers: remoteHtmlHdr, redirect: "manual" });
      const rAuthCompatDeny = await fetch(base + "/share/auth/" + pubPriv.entry.token, { headers: remoteHdr, redirect: "manual" });
      const rPrivOwner = await fetch(base + "/share/private/" + pubPriv.entry.token, { headers: remoteAuthHdr, redirect: "manual" });
      const rPrivOwnerPreview = await fetch(base + "/share/private/" + pubPriv.entry.token + "?preview=1", { headers: remoteAuthHdr, redirect: "manual" });
      const privUrl = base + "/share/private/" + pubPriv.entry.token;
      const browser = { ...remoteHtmlHdr, cookie: "ownward_token=" + apiToken, "sec-fetch-dest": "document" };
      const wrapper = await fetch(privUrl, { headers: browser });
      const wrapperBody = await wrapper.text();
      const frameHeaders = { ...browser, "sec-fetch-dest": "iframe" };
      const frame = await fetch(privUrl + "?preview=1", { headers: frameHeaders });
      const frameBody = await frame.text();
      const revalidate = { ...frameHeaders, "if-none-match": frame.headers.get("etag") };
      const cachedFrame = await fetch(privUrl + "?preview=1", { headers: revalidate });
      const loggedOut = await fetch(privUrl + "?preview=1", { headers: { ...revalidate, cookie: "" } });
      const external = await fetch(privUrl, { headers: { ...remoteHtmlHdr, "sec-fetch-site": "cross-site" } });
      const loginAnon = await fetch(base + "/auth/share", { headers: remoteHtmlHdr, method: "HEAD" });
      const loginOwner = await fetch(base + "/auth/share", { headers: browser, method: "HEAD" });

      // 3. passcode：Query 传明文码无效；仅 POST 解锁生效，下发单页 HttpOnly Cookie
      const rCodeQueryBypass = await fetch(base + "/share/code/" + pubCode.entry.token + "?code=" + pubCode.passcode + "&passcode=" + pubCode.passcode, { headers: remoteHtmlHdr, redirect: "manual" });
      const rCodeWrongPost = await fetch(base + "/share/code/" + pubCode.entry.token, {
        method: "POST",
        headers: { ...remoteHtmlHdr, "content-type": "application/x-www-form-urlencoded", origin: "https://own.example.com" },
        body: "passcode=WRONG1",
        redirect: "manual",
      });
      const rCodeOkPost = await fetch(base + "/share/code/" + pubCode.entry.token, {
        method: "POST",
        headers: { ...remoteHtmlHdr, "content-type": "application/x-www-form-urlencoded", origin: "https://own.example.com" },
        body: "passcode=" + encodeURIComponent(pubCode.passcode),
        redirect: "manual",
      });
      const setCookie = rCodeOkPost.headers.get("set-cookie") || "";
      const codeCookiePair = setCookie.split(";")[0];
      const rCodeRead = await fetch(base + "/share/code/" + pubCode.entry.token, { headers: { ...remoteHtmlHdr, cookie: codeCookiePair }, redirect: "manual" });
      const rCodeReadBody = await rCodeRead.text();
      // 跨页隔离：拿 pubCode 的 cookie 访问 pubCodeDir 必须仍被拦
      const rCodeCross = await fetch(base + "/share/code/" + pubCodeDir.entry.token + "/", { headers: { ...remoteHtmlHdr, cookie: codeCookiePair }, redirect: "manual" });

      // 4. 目录型分享凭码解锁 + 无 Cookie 经 ~a/<grant> 加载 CSS
      const rDirPost = await fetch(base + "/share/code/" + pubCodeDir.entry.token, {
        method: "POST",
        headers: { ...remoteHtmlHdr, "content-type": "application/x-www-form-urlencoded", origin: "https://own.example.com" },
        body: "passcode=" + encodeURIComponent(pubCodeDir.passcode),
        redirect: "manual",
      });
      const dirCookie = (rDirPost.headers.get("set-cookie") || "").split(";")[0];
      const rDirPage = await fetch(base + (rDirPost.headers.get("location") || ""), { headers: { ...remoteHtmlHdr, cookie: dirCookie }, redirect: "manual" });
      const rDirHtml = await rDirPage.text();
      const baseHref = rDirHtml.match(/<base href="([^"]+)">/)?.[1] || "";
      const rDirCssNoCookie = baseHref ? await fetch(base + baseHref + "assets/app.css", { headers: remoteHdr, redirect: "manual" }) : null;

      // 5. 管理 API：未登录 401、沙箱 Origin:null 403、本机无 Origin 写 403 HUMAN_ONLY、管理员 PATCH 重置码立即踢掉旧 Cookie
      const rSharesAnon = await fetch(base + "/api/shares", { headers: remoteHdr });
      const rSharesSandbox = await fetch(base + "/api/shares", { headers: { ...remoteAuthHdr, origin: "null" } });
      const rSharesAdmin = await fetch(base + "/api/shares?includeExpired=1", { headers: remoteAuthHdr });
      const sharesJson = await rSharesAdmin.json();
      const rPatchLocalNoOrigin = await fetch(base + "/api/shares/" + pubCode.entry.token, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "偷改" }),
      });
      const rPatchReset = await fetch(base + "/api/shares/" + pubCode.entry.token, {
        method: "PATCH",
        headers: { ...remoteAuthHdr, "content-type": "application/json" },
        body: JSON.stringify({ title: "新标题", resetPasscode: true, permanent: true }),
      });
      const patchJson = await rPatchReset.json();
      const rCodeAfterReset = await fetch(base + "/share/code/" + pubCode.entry.token, { headers: { ...remoteHtmlHdr, cookie: codeCookiePair }, redirect: "manual" });

      // 6. /notes 兼容重定向到 /library?tab=notes
      const rNotesRedir = await fetch(base + "/notes?path=a.md", { headers: remoteAuthHdr, redirect: "manual" });

      // 7. 删除分享
      const rDel = await fetch(base + "/api/shares/" + pubLink.entry.token, { method: "DELETE", headers: remoteAuthHdr });
      const rAfterDel = await fetch(base + "/share/link/" + pubLink.entry.token, { headers: remoteHdr });

      server.stop(true);
      console.log(JSON.stringify({
        linkStatus: rLink.status,
        linkBodyOk: rLinkBody.includes("Hello Link"),
        desktopStatus: desktop.status,
        desktopCsp: desktop.headers.get("content-security-policy"),
        desktopHint: desktopBody.includes("data-ownward-print") && !rLinkBody.includes("data-ownward-print"),
        desktopVary: desktop.headers.get("vary"),
        linkCsp: rLink.headers.get("content-security-policy") || "",
        linkXfo: rLink.headers.get("x-frame-options") || "",
        legacyLinkStatus: rLegacyLink.status,
        legacyLinkLoc: rLegacyLink.headers.get("location") || "",
        privDenyStatus: rPrivDeny.status,
        privDenyHasText: rPrivDenyBody.includes(${JSON.stringify(SHARE_PRIVATE_DENIED_TEXT)}),
        privDenyHasTokenPrompt: rPrivDenyBody.includes("api-token") || rPrivDenyBody.includes("<input"),
        privDenyLeaks: rPrivDenyBody.includes("绝密内部代号XYZ") || rPrivDenyBody.includes("Private Only"),
        privMasterQueryStatus: rPrivWithMasterTokQuery.status,
        authCompatStatus: rAuthCompatDeny.status,
        privOwnerStatus: rPrivOwner.status,
        bearerGetsBody: (await rPrivOwner.text()).includes("Private Only"),
        wrapperOnly: wrapper.status === 200 && wrapperBody.includes("<iframe") && !wrapperBody.includes("Private Only"),
        previewOnly: frameBody.includes("Private Only") && frameBody.includes("ownward:open-private-share") && !frameBody.includes("<iframe"),
        frameRevalidate: [cachedFrame.status, cachedFrame.headers.get("x-frame-options"),
          cachedFrame.headers.get("content-security-policy") === frame.headers.get("content-security-policy"), loggedOut.status],
        resume: [(await external.text()).includes(" data-resume"), rPrivDenyBody.includes(" data-resume"), loginAnon.status, loginOwner.status],
        privOwnerPreviewXfo: rPrivOwnerPreview.headers.get("x-frame-options") || "",
        privOwnerPreviewCsp: rPrivOwnerPreview.headers.get("content-security-policy") || "",
        codeQueryBypassStatus: rCodeQueryBypass.status,
        codeUnlockReferrerPolicy: rCodeQueryBypass.headers.get("referrer-policy") || "",
        codeWrongPostStatus: rCodeWrongPost.status,
        codeOkPostStatus: rCodeOkPost.status,
        codeSetCookie: setCookie,
        codeReadStatus: rCodeRead.status,
        codeReadBodyOk: rCodeReadBody.includes("Passcode Single"),
        codeReadCsp: rCodeRead.headers.get("content-security-policy") || "",
        codeReadReferrerPolicy: rCodeRead.headers.get("referrer-policy") || "",
        codeCrossStatus: rCodeCross.status,
        dirPostLoc: rDirPost.headers.get("location") || "",
        dirPageStatus: rDirPage.status,
        dirHasBase: Boolean(baseHref),
        dirCssStatus: rDirCssNoCookie?.status ?? 0,
        sharesAnonStatus: rSharesAnon.status,
        sharesSandboxStatus: rSharesSandbox.status,
        sharesAdminStatus: rSharesAdmin.status,
        sharesCacheControl: rSharesAdmin.headers.get("cache-control") || "",
        sharesCodeDecrypted: sharesJson.shares?.find((x) => x.token === pubCode.entry.token)?.passcode === pubCode.passcode,
        patchLocalNoOriginStatus: rPatchLocalNoOrigin.status,
        patchResetStatus: rPatchReset.status,
        patchResetTitle: patchJson.share?.title,
        patchResetExpiresAt: patchJson.share?.expiresAt,
        patchResetChangedCode: patchJson.share?.passcode && patchJson.share?.passcode !== pubCode.passcode,
        codeAfterResetStatus: rCodeAfterReset.status,
        notesRedirStatus: rNotesRedir.status,
        notesRedirLoc: rNotesRedir.headers.get("location") || "",
        delStatus: rDel.status,
        afterDelStatus: rAfterDel.status,
        tokens: { link: pubLink.entry.token, code: pubCode.entry.token, codeDir: pubCodeDir.entry.token },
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

    expect(out.linkStatus).toBe(200);
    expect(out.linkBodyOk).toBe(true);
    expect(out.desktopStatus).toBe(200);
    expect(out.desktopCsp).toContain("sandbox allow-scripts");
    expect(out.desktopCsp).not.toMatch(/allow-modals|allow-same-origin/);
    expect(out.desktopHint).toBe(true);
    expect(out.desktopVary).toContain("User-Agent");
    expect(out.linkCsp).toContain("sandbox allow-scripts allow-popups allow-downloads allow-modals;");
    expect(out.linkCsp).not.toContain("allow-same-origin");
    expect(out.linkXfo).toBe("DENY");
    expect(out.legacyLinkStatus).toBe(302);
    expect(out.legacyLinkLoc).toBe(`/share/link/${out.tokens.link}`);

    expect(out.privDenyStatus).toBe(401);
    expect(out.privDenyHasText).toBe(true);
    expect(out.privDenyHasTokenPrompt).toBe(false);
    expect(out.privDenyLeaks).toBe(false);
    expect(out.privMasterQueryStatus).toBe(401);
    expect(out.authCompatStatus).toBe(401);
    expect(out.privOwnerStatus).toBe(200);
    expect(out.bearerGetsBody).toBe(true);
    expect(out.wrapperOnly).toBe(true);
    expect(out.previewOnly).toBe(true);
    expect(out.frameRevalidate).toEqual([304, "SAMEORIGIN", true, 401]);
    expect(out.resume).toEqual([true, false, 401, 204]);
    expect(out.privOwnerPreviewXfo).toBe("SAMEORIGIN");
    expect(out.privOwnerPreviewCsp).toContain("frame-ancestors 'self'");
    expect(out.privOwnerPreviewCsp).not.toContain("allow-same-origin");

    expect(out.codeQueryBypassStatus).toBe(401);
    expect(out.codeUnlockReferrerPolicy).toBe("same-origin");
    expect(out.codeWrongPostStatus).toBe(401);
    expect(out.codeOkPostStatus).toBe(303);
    expect(out.codeSetCookie).toContain(`${SHARE_PASSCODE_COOKIE}=`);
    expect(out.codeSetCookie).toContain(`Path=/share/code/${out.tokens.code}`);
    expect(out.codeSetCookie).toContain("HttpOnly");
    expect(out.codeSetCookie).toContain("Secure");
    expect(out.codeReadStatus).toBe(200);
    expect(out.codeReadBodyOk).toBe(true);
    expect(out.codeReadCsp).not.toContain("allow-same-origin");
    expect(out.codeReadReferrerPolicy).toBe("no-referrer");
    expect(out.codeCrossStatus).toBe(401);

    expect(out.dirPostLoc).toBe(`/share/code/${out.tokens.codeDir}/`);
    expect(out.dirPageStatus).toBe(200);
    expect(out.dirHasBase).toBe(true);
    expect(out.dirCssStatus).toBe(200);

    expect(out.sharesAnonStatus).toBe(401);
    expect(out.sharesSandboxStatus).toBe(403);
    expect(out.sharesAdminStatus).toBe(200);
    expect(out.sharesCacheControl).toBe("no-store");
    expect(out.sharesCodeDecrypted).toBe(true);
    expect(out.patchLocalNoOriginStatus).toBe(403);
    expect(out.patchResetStatus).toBe(200);
    expect(out.patchResetTitle).toBe("新标题");
    expect(out.patchResetExpiresAt).toBeNull();
    expect(out.patchResetChangedCode).toBe(true);
    expect(out.codeAfterResetStatus).toBe(401);

    expect(out.notesRedirStatus).toBe(302);
    expect(out.notesRedirLoc).toBe("/library?path=a.md&tab=notes");

    expect(out.delStatus).toBe(200);
    expect(out.afterDelStatus).toBe(404);
    expect(buildShareHtmlCsp()).not.toContain("allow-same-origin");
    expect(SHARE_PASSCODE_REQUIRED_TEXT).toContain("访问码");
  });

  test("in-place update preserves token/URL/visibility/passcode/passcodeVersion/visitor cookie, handles legacy 2-segment dirs, and fails atomically", () => {
    const shareDir = freshDir("ownward-share-inplace-");
    const dataRoot = freshDir("ownward-share-inplace-data-");
    const now = Date.parse("2026-12-08T12:00:00Z");

    const v1 = publishShare(
      {
        title: "初版原型",
        html: "<!doctype html><html><body><h1>Version 1</h1></body></html>",
        summary: "初版摘要",
        visibility: "passcode",
        expiresDays: 14,
        source: { taskId: "task-proto-1", roleId: "owner-internal", roleName: "ownward Owner" },
      },
      { root: shareDir, dataRoot, now, baseUrl: "https://own.example.com" },
    );
    expect(v1.action).toBe("created");
    expect(v1.revision).toBe(1);
    expect(v1.revisionsCount).toBe(0);
    const unlocked = verifyShareUnlock(v1.entry.token, v1.passcode!, { ip: "198.51.100.9", root: shareDir, dataRoot, now });
    expect(unlocked.kind).toBe("ok");
    if (unlocked.kind !== "ok") throw new Error("expected unlock ok");

    // 原地更新：不传 title/summary/visibility/passcode 时严格复用原值与访问码，且不递增 passcodeVersion
    const v2 = publishShare(
      {
        shareId: v1.entry.token,
        html: "<!doctype html><html><body><h1>Version 2</h1></body></html>",
        changeNote: "调整排版与对比度",
      },
      { root: shareDir, dataRoot, now: now + 60_000, baseUrl: "https://own.example.com" },
    );
    expect(v2.action).toBe("updated");
    expect(v2.revision).toBe(2);
    expect(v2.previousRevision).toBe(1);
    expect(v2.revisionsCount).toBe(1);
    expect(v2.entry.token).toBe(v1.entry.token);
    expect(v2.url).toBe(v1.url);
    expect(v2.entry.visibility).toBe("passcode");
    expect(v2.passcode).toBe(v1.passcode);
    expect(v2.entry.passcodeVersion).toBe(1);
    expect(v2.entry.title).toBe("初版原型");
    expect(v2.entry.summary).toBe("初版摘要");
    expect(v2.entry.expiresAt).toBe(v1.entry.expiresAt);
    expect(v2.entry.updatedAt).toBe(new Date(now + 60_000).toISOString());
    expect(v2.entry.changeNote).toBe("调整排版与对比度");

    // 现有访客 Cookie 仍有效，且刷新即看到 v2 内容与新 ETag
    const page2 = resolveShareRequest(v1.entry.token, undefined, {
      root: shareDir,
      dataRoot,
      routeMode: "passcode",
      passcodeCookie: unlocked.cookieValue,
      now: now + 61_000,
    });
    expect(page2.kind).toBe("file");
    if (page2.kind === "file") {
      expect(Buffer.from(page2.bin).toString("utf8")).toContain("Version 2");
      expect(page2.etag).toContain("sh-r2-");
    }

    // 显式传新 title/summary 且重复传同 visibility="passcode" 不重置码
    const v3 = publishShare(
      {
        shareId: v1.entry.token,
        title: "第三版原型",
        summary: "更新后的摘要",
        visibility: "passcode",
        html: "<!doctype html><html><body><h1>Version 3</h1></body></html>",
      },
      { root: shareDir, dataRoot, now: now + 120_000, baseUrl: "https://own.example.com" },
    );
    expect(v3.revision).toBe(3);
    expect(v3.entry.title).toBe("第三版原型");
    expect(v3.entry.summary).toBe("更新后的摘要");
    expect(v3.entry.passcodeVersion).toBe(1);
    expect(v3.passcode).toBe(v1.passcode);

    // 失败写入必须原子回滚：非法目录包含 .sh 时拒绝更新，当前 v3 完好且不留临时目录
    const badSrc = freshDir("ownward-share-bad-upd-");
    writeFileSync(join(badSrc, "index.html"), "<!doctype html><html><body>bad</body></html>");
    writeFileSync(join(badSrc, "evil.sh"), "echo bad");
    expect(() => publishShare({ shareId: v1.entry.token, sourcePath: badSrc }, { root: shareDir, dataRoot, now: now + 130_000 })).toThrow(/不支持分享该文件类型/);
    const afterFail = listAdminShares({ root: shareDir, dataRoot, includeExpired: true }).shares.find((x) => x.token === v1.entry.token)!;
    expect(afterFail.revision).toBe(3);
    const parentContainer = join(shareDir, v3.entry.relDir.split("/").slice(0, -1).join("/"));
    const leftovers = require("fs").readdirSync(parentContainer).filter((n: string) => n.startsWith(".tmp-"));
    expect(leftovers).toEqual([]);

    // 存量 2 段式目录（无 /r1）也能原地更新，原目录自动作为 v1 快照且可回滚与彻底删除
    const legacyRel = "2026-12/20261205-legacy-abcd1234";
    const legacyDir = join(shareDir, legacyRel);
    mkdirSync(legacyDir, { recursive: true });
    writeFileSync(join(legacyDir, "index.html"), "<!doctype html><html><body>Legacy V1</body></html>");
    const legacyTok = "LegacyShareToken12345678";
    const idxFile = join(shareDir, "index.json");
    const idxJson = JSON.parse(readFileSync(idxFile, "utf8"));
    idxJson.items.push({
      token: legacyTok,
      title: "存量旧分享",
      slug: "legacy",
      relDir: legacyRel,
      entry: "index.html",
      visibility: "link",
      passcodeVersion: 0,
      createdAt: "2026-12-05T08:00:00Z",
      expiresAt: null,
      bytes: 54,
    });
    writeFileSync(idxFile, JSON.stringify(idxJson));

    const legacyV2 = publishShare(
      { shareId: legacyTok, html: "<!doctype html><html><body>Legacy V2</body></html>" },
      { root: shareDir, dataRoot, now: now + 180_000, baseUrl: "https://own.example.com" },
    );
    expect(legacyV2.revision).toBe(2);
    expect(existsSync(join(legacyDir, "index.html"))).toBe(true); // v1 快照目录保留
    const rbLegacy = rollbackShare(legacyTok, 1, { root: shareDir, dataRoot, now: now + 190_000 });
    expect(rbLegacy.ok).toBe(true);
    const legacyPage = resolveShareRequest(legacyTok, undefined, { root: shareDir, dataRoot, routeMode: "link", now: now + 195_000 });
    expect(legacyPage.kind).toBe("file");
    if (legacyPage.kind === "file") expect(Buffer.from(legacyPage.bin).toString("utf8")).toContain("Legacy V1");
    expect(deleteShare(legacyTok, { root: shareDir })).toBe(true);
    expect(existsSync(legacyDir)).toBe(false);
    expect(existsSync(join(shareDir, legacyV2.entry.relDir))).toBe(false);
  });

  test("enforces 3-snapshot ring eviction with real disk cleanup, reversible atomic rollback, and full snapshot cleanup on delete", () => {
    const shareDir = freshDir("ownward-share-ring-");
    const dataRoot = freshDir("ownward-share-ring-data-");
    const now = Date.parse("2026-12-08T10:00:00Z");

    const r1 = publishShare(
      { title: "迭代报告", html: "<h1>REV_1</h1>", visibility: "passcode", expiresDays: 3, changeNote: "初版" },
      { root: shareDir, dataRoot, now, baseUrl: "https://own.example.com" },
    );
    const revDirs: Record<number, string> = { 1: join(shareDir, r1.entry.relDir) };
    expect(existsSync(revDirs[1]!)).toBe(true);

    // 连续更新到 v6：每次都验证磁盘上只留当前版 + 最近 3 份快照
    for (let rev = 2; rev <= 6; rev++) {
      const res = publishShare(
        { shareId: r1.entry.token, html: `<h1>REV_${rev}</h1>`, changeNote: `第 ${rev} 版修改` },
        { root: shareDir, dataRoot, now: now + rev * 60_000, baseUrl: "https://own.example.com" },
      );
      expect(res.revision).toBe(rev);
      revDirs[rev] = join(shareDir, res.entry.relDir);
      expect(res.revisionsCount).toBe(Math.min(rev - 1, MAX_SHARE_REVISIONS));
    }

    // v6 生效时，历史快照应为 [v5, v4, v3]，v1 与 v2 的磁盘目录必须已被彻底删除！
    expect(existsSync(revDirs[1]!)).toBe(false);
    expect(existsSync(revDirs[2]!)).toBe(false);
    expect(existsSync(revDirs[3]!)).toBe(true);
    expect(existsSync(revDirs[4]!)).toBe(true);
    expect(existsSync(revDirs[5]!)).toBe(true);
    expect(existsSync(revDirs[6]!)).toBe(true);

    const adminV6 = listAdminShares({ root: shareDir, dataRoot, includeExpired: true }).shares[0]!;
    expect(adminV6.revision).toBe(6);
    expect(adminV6.revisions.map((x) => x.revision)).toEqual([5, 4, 3]);

    // 回滚到已淘汰的 v1 或当前 v6 或非法版本号均报错
    expect(rollbackShare(r1.entry.token, 1, { root: shareDir, dataRoot, now: now + 400_000 })).toMatchObject({ ok: false, status: 404 });
    expect(rollbackShare(r1.entry.token, 6, { root: shareDir, dataRoot, now: now + 400_000 })).toMatchObject({ ok: false, status: 409 });
    expect(rollbackShare(r1.entry.token, 0, { root: shareDir, dataRoot, now: now + 400_000 })).toMatchObject({ ok: false, status: 400 });

    // 从 v6 回滚至 v4 → 成为 v7，原 v6 写入历史快照环（[v6, v5, v3]），访问码与 passcodeVersion 不变
    const rb1 = rollbackShare(r1.entry.token, 4, { root: shareDir, dataRoot, now: now + 500_000, baseUrl: "https://own.example.com" });
    expect(rb1.ok).toBe(true);
    if (!rb1.ok) throw new Error("expected rollback ok");
    expect(rb1.rolledBackTo).toBe(4);
    expect(rb1.revision).toBe(7);
    expect(rb1.share.revision).toBe(7);
    expect(rb1.share.restoredFromRevision).toBe(4);
    expect(rb1.share.passcode).toBe(r1.passcode);
    expect(rb1.share.passcodeVersion).toBe(1);
    expect(rb1.share.revisions.map((x) => x.revision)).toEqual([6, 5, 3]);

    const readV7 = resolveShareRequest(r1.entry.token, undefined, { root: shareDir, dataRoot, routeMode: "passcode", ownerAuthed: true, now: now + 501_000 });
    expect(readV7.kind).toBe("file");
    if (readV7.kind === "file") expect(Buffer.from(readV7.bin).toString("utf8")).toContain("REV_4");

    // 误点回滚后可立即切回原最新版 v6 → 成为 v8！
    const rbBack = rollbackShare(r1.entry.token, 6, { root: shareDir, dataRoot, now: now + 510_000, baseUrl: "https://own.example.com" });
    expect(rbBack.ok).toBe(true);
    if (!rbBack.ok) throw new Error("expected reverse rollback ok");
    expect(rbBack.revision).toBe(8);
    expect(rbBack.share.revisions.map((x) => x.revision)).toEqual([7, 5, 3]);
    const readV8 = resolveShareRequest(r1.entry.token, undefined, { root: shareDir, dataRoot, routeMode: "passcode", ownerAuthed: true, now: now + 511_000 });
    expect(readV8.kind).toBe("file");
    if (readV8.kind === "file") expect(Buffer.from(readV8.bin).toString("utf8")).toContain("REV_6");

    // 删除该分享：生效目录与全部 3 份历史快照目录彻底清理，不留孤儿文件
    expect(deleteShare(r1.entry.token, { root: shareDir })).toBe(true);
    for (const rev of [3, 4, 5, 6]) {
      expect(existsSync(revDirs[rev]!)).toBe(false);
    }

    // 仅显式删除清理历史，过期只停止访问
    const dupA = publishShare({ title: "旧副本 A", html: "<h1>A1</h1>", visibility: "link", expiresDays: 0 }, { root: shareDir, dataRoot, now });
    const dupA2 = publishShare({ shareId: dupA.entry.token, html: "<h1>A2</h1>" }, { root: shareDir, dataRoot, now: now + 1000 });
    const dupB = publishShare({ title: "最新副本 B", html: "<h1>B1</h1>", visibility: "link", expiresDays: 0 }, { root: shareDir, dataRoot, now: now + 2000 });
    const expShare = publishShare({ title: "即将过期", html: "<h1>E1</h1>", visibility: "link", expiresDays: 1 }, { root: shareDir, dataRoot, now });
    const expShare2 = publishShare({ shareId: expShare.entry.token, html: "<h1>E2</h1>" }, { root: shareDir, dataRoot, now: now + 1000 });

    const batchRes = deleteShares([dupA.entry.token, "MissingToken123456789012"], { root: shareDir });
    expect(batchRes.deletedIds).toEqual([dupA.entry.token]);
    expect(batchRes.notFoundIds).toEqual(["MissingToken123456789012"]);
    expect(batchRes.freedBytes).toBeGreaterThan(0);
    expect(existsSync(join(shareDir, dupA.entry.relDir))).toBe(false);
    expect(existsSync(join(shareDir, dupA2.entry.relDir))).toBe(false);
    expect(existsSync(join(shareDir, dupB.entry.relDir))).toBe(true);

    const later = now + 30 * 86_400_000;
    expect(resolveShareRequest(expShare.entry.token, undefined, { root: shareDir, now: later, routeMode: "link" }).kind).toBe("expired");
    expect(existsSync(expShare.localPath)).toBe(true);
    expect(existsSync(expShare2.localPath)).toBe(true);
    expect(existsSync(join(shareDir, dupB.entry.relDir))).toBe(true);
  });

  test("归档与恢复跨刷新保留，换版和回滚不出归档，批删先校验整批再回收", () => {
    const root = freshDir("ownward-organize-");
    const opts = { root, dataRoot: freshDir("ownward-organize-data-"), now: Date.now(), includeExpired: true };
    const a = publishShare({ title: "甲", html: "<p>A</p>", visibility: "link", expiresDays: 1 }, opts);
    const b = publishShare({ title: "乙", html: "<p>B</p>", visibility: "passcode" }, opts);
    const list = () => listAdminShares(opts).shares;
    const at = (id: string) => list().find(x => x.id === id)!;
    const before = list();
    const ids = before.map(x => x.id);
    const act = (action: string, items: unknown[]) => organizeShares({ action, items }, opts);
    expect(act("archive", [])).toMatchObject({ status: 400 });
    expect(act("archive", Array(201).fill(before[0]))).toMatchObject({ status: 400 });
    expect(act("delete", [before[0], before[0]])).toMatchObject({ status: 400 });
    expect(act("delete", [{ id: "../index.json", stateTag: "no" }])).toMatchObject({ status: 400 });
    expect(act("archive", before)).toMatchObject({ ok: true, count: 2 });
    expect(list().map(x => x.id)).toEqual(ids);
    for (const { stateTag, archived, ...original } of before) {
      expect(at(original.id)).toMatchObject({ ...original, archived: true });
      expect(at(original.id).stateTag).not.toBe(stateTag);
    }
    expect(resolveShareRequest(a.entry.token, undefined, { ...opts, routeMode: "link" }).kind).toBe("file");
    expect(act("delete", before)).toMatchObject({ status: 409 });
    expect(listAdminShares({ ...opts, includeArchived: false }).shares).toHaveLength(0);
    expect(() => deleteShares(ids, opts)).toThrow(/已归档/);
    expect(() => deleteShare(a.entry.token, opts)).toThrow(/已归档/);
    const stale = list();
    const v2 = publishShare({ shareId: a.entry.token, html: "<p>A2</p>" }, opts);
    expect(at(a.entry.token).archived).toBe(true);
    expect(act("delete", stale)).toMatchObject({ status: 409 });
    expect(list()).toHaveLength(2);
    expect(rollbackShare(a.entry.token, 1, opts).ok).toBe(true);
    expect(at(a.entry.token).archived).toBe(true);
    const archived = list();
    expect(updateShare(b.entry.token, { visibility: "private" }, opts).ok).toBe(true);
    expect(act("delete", archived)).toMatchObject({ status: 409 });
    expect(list().every(x => x.archived)).toBe(true);
    expect(act("restore", list())).toMatchObject({ ok: true, count: 2 });
    expect(list().some(x => x.archived)).toBe(false);
    expect(act("delete", [at(a.entry.token)])).toEqual({ ok: true, count: 1 });
    expect(existsSync(a.localPath)).toBe(false);
    expect(existsSync(v2.localPath)).toBe(false);
    expect(existsSync(b.localPath)).toBe(true);
    expect(list().map(x => x.id)).toEqual([b.entry.token]);
  });

  test("enforces ownership checks on publish_share in-place update and supports scope=current in list_shares", async () => {
    const shareDir = freshDir("ownward-share-own-");
    const prevShare = cfg.share;
    const prevNotify = cfg.notify;
    cfg.share = { root: shareDir, defaultVisibility: "passcode", defaultExpireDays: 30 };
    cfg.notify = { ...(cfg.notify || {}), workbenchUrl: "https://own.example.com" };
    try {
      registerShareTools();
      const pubTool = findAgentTool("publish_share", "task")!;
      const listTool = findAgentTool("list_shares", "task")!;
      const orgPubTool = findAgentTool("publish_share", "org-main")!;

      const callerTaskA = {
        mainTask: { id: "task-A", roleId: "owner-internal", roleName: "ownward Owner" },
        sessionId: "sess-task-A",
        sessionLive: true,
        kind: "task" as const,
      } as any;
      const callerTaskB = {
        mainTask: { id: "task-B", roleId: "owner-internal", roleName: "ownward Owner" },
        sessionId: "sess-task-B",
        sessionLive: true,
        kind: "task" as const,
      } as any;
      const callerOtherRole = {
        mainTask: { id: "task-A", roleId: "role-other", roleName: "其他角色" },
        sessionId: "sess-other",
        sessionLive: true,
        kind: "task" as const,
      } as any;

      const created = await pubTool.handler(callerTaskA, { title: "任务 A 页面", html: "<h1>A v1</h1>" }) as any;
      expect(created.action).toBe("created");
      expect(created.revision).toBe(1);
      expect(created.share_id).toBe(created.token);

      // 不存在或非法 share_id 返回明确报错
      await expect(pubTool.handler(callerTaskA, { share_id: "NotExistsToken1234567890", html: "<h1>x</h1>" })).rejects.toThrow(/未找到分享/);
      await expect(pubTool.handler(callerTaskA, { share_id: "bad!", html: "<h1>x</h1>" })).rejects.toThrow(/无效的 share_id/);

      // 跨任务（同角色不同 taskId）覆盖被安全拦截
      await expect(pubTool.handler(callerTaskB, { share_id: created.share_id, html: "<h1>hijack</h1>" })).rejects.toThrow(/无权原地更新/);

      // 跨角色覆盖被安全拦截
      await expect(pubTool.handler(callerOtherRole, { share_id: created.share_id, html: "<h1>hijack</h1>" })).rejects.toThrow(/跨角色/);

      // 无来源归属的存量分享不可被无关任务覆写
      const orphan = publishShare({ title: "无主分享", html: "<h1>orphan</h1>", visibility: "link" }, { root: shareDir });
      await expect(pubTool.handler(callerTaskA, { share_id: orphan.entry.token, html: "<h1>hijack</h1>" })).rejects.toThrow(/缺少归属来源/);

      // org-main 共享按日 sessionId 但不同 threadId（card）之间也严格隔离
      const orgCard1 = {
        mainTask: { id: "org-main-1", kind: "org-main", orgCardKey: "card:th-1|default" },
        sessionId: "org-daily-sess",
        sessionLive: true,
        kind: "org-main" as const,
      } as any;
      const orgCard2 = {
        mainTask: { id: "org-main-1", kind: "org-main", orgCardKey: "card:th-2|default" },
        sessionId: "org-daily-sess",
        sessionLive: true,
        kind: "org-main" as const,
      } as any;
      const orgShare1 = await orgPubTool.handler(orgCard1, { title: "主会话卡片 1", html: "<h1>Org 1</h1>" }) as any;
      await expect(orgPubTool.handler(orgCard2, { share_id: orgShare1.share_id, html: "<h1>Cross card</h1>" })).rejects.toThrow(/不属于当前对话卡片/);
      const orgUpd = await orgPubTool.handler(orgCard1, { share_id: orgShare1.share_id, html: "<h1>Org 1 v2</h1>" }) as any;
      expect(orgUpd).toMatchObject({ ok: true, action: "updated", revision: 2, share_id: orgShare1.share_id });

      // 同任务原地更新成功：返回 action="updated"、revision=2、原链接与原访问码不变
      const updated = await pubTool.handler(callerTaskA, {
        share_id: created.share_id,
        html: "<h1>A v2</h1>",
        change_note: "更新图表",
      }) as any;
      expect(updated).toMatchObject({
        ok: true,
        action: "updated",
        revision: 2,
        previous_revision: 1,
        history_count: 1,
        share_id: created.share_id,
        url: created.url,
        passcode: created.passcode,
      });
      expect(updated.update_notice).toContain("已更新原链接（v2");

      // list_shares(scope="current") 仅返回当前任务分享，且不暴露明文访问码
      const curListA = await listTool.handler(callerTaskA, { scope: "current" }) as any;
      expect(curListA.count).toBe(1);
      expect(curListA.shares[0]).toMatchObject({ share_id: created.share_id, revision: 2, history_count: 1 });
      expect("passcode" in curListA.shares[0]).toBe(false);

      const curListB = await listTool.handler(callerTaskB, { scope: "current" }) as any;
      expect(curListB.count).toBe(0);

      // listSharesForContext 供续聊上下文注入使用
      const ctxBriefs = listSharesForContext({ taskIds: ["task-A"], root: shareDir });
      expect(ctxBriefs).toHaveLength(1);
      expect(ctxBriefs[0]).toMatchObject({ shareId: created.share_id, revision: 2, visibility: "passcode" });
    } finally {
      cfg.share = prevShare;
      cfg.notify = prevNotify;
    }
  });

  test("HTTP integration: ETag/304 cache invalidation on in-place update, dir asset grant refresh, /rollback & /batch-delete APIs", async () => {
    const dataRoot = freshDir("ownward-share-upd-http-data-");
    const shareDir = freshDir("ownward-share-upd-http-root-");
    const dirV1 = freshDir("ownward-share-dir-v1-");
    const dirV2 = freshDir("ownward-share-dir-v2-");
    mkdirSync(join(dirV1, "assets"), { recursive: true });
    mkdirSync(join(dirV2, "assets"), { recursive: true });
    writeFileSync(join(dirV1, "index.html"), "<!doctype html><html><head><link rel='stylesheet' href='assets/app.css'></head><body><h1>Dir V1</h1></body></html>");
    writeFileSync(join(dirV1, "assets", "app.css"), "body{color:red}");
    writeFileSync(join(dirV2, "index.html"), "<!doctype html><html><head><link rel='stylesheet' href='assets/app.css'></head><body><h1>Dir V2</h1></body></html>");
    writeFileSync(join(dirV2, "assets", "app.css"), "body{color:green}");

    const script = `
      import { readFileSync } from "fs";
      import { join } from "path";
      import { cfg } from ${JSON.stringify(join(import.meta.dir, "util.ts"))};
      import { publishShare } from ${JSON.stringify(join(import.meta.dir, "share.ts"))};
      const reservation = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
      const port = reservation.port;
      reservation.stop(true);
      cfg.dashboard = { ...(cfg.dashboard || {}), port, listen: "all" };
      cfg.notify = { ...(cfg.notify || {}), workbenchUrl: "https://own.example.com" };
      cfg.share = { root: ${JSON.stringify(shareDir)}, defaultVisibility: "passcode", defaultExpireDays: 30 };

      const single = publishShare({ title: "单页报告", html: "<h1>Single V1</h1>", visibility: "passcode", source: { taskId: "t-dup" } });
      const singleDup1 = publishShare({ title: "旧重复 1", html: "<h1>Dup 1</h1>", visibility: "link", source: { taskId: "t-dup" } });
      const singleDup2 = publishShare({ title: "旧重复 2", html: "<h1>Dup 2</h1>", visibility: "link", source: { taskId: "t-dup" } });
      const dirShare = publishShare({ title: "目录原型", sourcePath: ${JSON.stringify(dirV1)}, visibility: "passcode" });

      const { startServer } = await import(${JSON.stringify(join(import.meta.dir, "server.ts"))});
      const server = startServer({ port }), base = "http://127.0.0.1:" + server.port;
      const apiToken = readFileSync(join(process.env.OWNWARD_DATA_ROOT, "secrets/api-token.txt"), "utf8").trim();
      const remoteHdr = { "x-forwarded-for": "203.0.113.55", "x-forwarded-proto": "https", host: "own.example.com" };
      const remoteHtmlHdr = { ...remoteHdr, accept: "text/html,application/xhtml+xml" };
      const remoteAuthHdr = { ...remoteHdr, authorization: "Bearer " + apiToken };

      // 1. 单页凭码解锁并验证 ETag + 304
      const unlockS = await fetch(base + "/share/code/" + single.entry.token, {
        method: "POST",
        headers: { ...remoteHtmlHdr, "content-type": "application/x-www-form-urlencoded", origin: "https://own.example.com" },
        body: "passcode=" + encodeURIComponent(single.passcode),
        redirect: "manual",
      });
      const cookieS = (unlockS.headers.get("set-cookie") || "").split(";")[0];
      const getV1 = await fetch(base + "/share/code/" + single.entry.token, { headers: { ...remoteHtmlHdr, cookie: cookieS } });
      const etagV1 = getV1.headers.get("etag") || "";
      const ccV1 = getV1.headers.get("cache-control") || "";
      const bodyV1 = await getV1.text();
      const getV1304 = await fetch(base + "/share/code/" + single.entry.token, { headers: { ...remoteHtmlHdr, cookie: cookieS, "if-none-match": etagV1 } });

      // 2. 原地更新单页至 v2：同 Cookie 携带旧 ETag 刷新立即拿到 200 与新正文
      publishShare({ shareId: single.entry.token, html: "<h1>Single V2</h1>", changeNote: "第二版" });
      const getV2 = await fetch(base + "/share/code/" + single.entry.token, { headers: { ...remoteHtmlHdr, cookie: cookieS, "if-none-match": etagV1 } });
      const etagV2 = getV2.headers.get("etag") || "";
      const bodyV2 = await getV2.text();

      // 3. 目录分享凭码解锁 → 原地更新至 v2 → 刷新拿到新 <base href> 签名，加载新 CSS，旧签名被拒
      const unlockD = await fetch(base + "/share/code/" + dirShare.entry.token, {
        method: "POST",
        headers: { ...remoteHtmlHdr, "content-type": "application/x-www-form-urlencoded", origin: "https://own.example.com" },
        body: "passcode=" + encodeURIComponent(dirShare.passcode),
        redirect: "manual",
      });
      const cookieD = (unlockD.headers.get("set-cookie") || "").split(";")[0];
      const dirPage1 = await fetch(base + "/share/code/" + dirShare.entry.token + "/", { headers: { ...remoteHtmlHdr, cookie: cookieD } });
      const dirCc1 = dirPage1.headers.get("cache-control") || "";
      const dirHtml1 = await dirPage1.text();
      const base1 = dirHtml1.match(/<base href="([^"]+)">/)?.[1] || "";
      const css1 = await (await fetch(base + base1 + "assets/app.css", { headers: remoteHdr })).text();

      publishShare({ shareId: dirShare.entry.token, sourcePath: ${JSON.stringify(dirV2)} });
      const dirPage2 = await fetch(base + "/share/code/" + dirShare.entry.token + "/", { headers: { ...remoteHtmlHdr, cookie: cookieD } });
      const dirHtml2 = await dirPage2.text();
      const base2 = dirHtml2.match(/<base href="([^"]+)">/)?.[1] || "";
      const css2Resp = await fetch(base + base2 + "assets/app.css", { headers: remoteHdr });
      const css2 = await css2Resp.text();
      const oldGrantAfterUpdate = await fetch(base + base1 + "assets/app.css", { headers: remoteHdr });

      // 4. POST /api/shares/:id/rollback（无 Origin 403、沙箱 403、管理员正常回滚后刷新立即回 v1 且 Cookie 仍有效）
      const rbNoOrigin = await fetch(base + "/api/shares/" + single.entry.token + "/rollback", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ revision: 1 }),
      });
      const rbSandbox = await fetch(base + "/api/shares/" + single.entry.token + "/rollback", {
        method: "POST",
        headers: { ...remoteAuthHdr, origin: "null", "content-type": "application/json" },
        body: JSON.stringify({ revision: 1 }),
      });
      const rbOk = await fetch(base + "/api/shares/" + single.entry.token + "/rollback", {
        method: "POST",
        headers: { ...remoteAuthHdr, "content-type": "application/json" },
        body: JSON.stringify({ revision: 1 }),
      });
      const rbJson = await rbOk.json();
      const getAfterRb = await fetch(base + "/share/code/" + single.entry.token, { headers: { ...remoteHtmlHdr, cookie: cookieS, "if-none-match": etagV2 } });
      const bodyAfterRb = await getAfterRb.text();

      const organize = (headers) => fetch(base + "/api/shares/organize", {
        method: "POST", headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ action: "archive", items: [{ id: single.entry.token, stateTag: rbJson.share.stateTag }] }),
      });
      const organizeStatuses = [];
      for (const headers of [{}, { ...remoteAuthHdr, origin: "null" }, remoteAuthHdr, remoteAuthHdr]) {
        organizeStatuses.push((await organize(headers)).status);
      }
      // 5. POST /api/shares/batch-delete 清理旧副本，保留最新一份
      const batchDel = await fetch(base + "/api/shares/batch-delete", {
        method: "POST",
        headers: { ...remoteAuthHdr, "content-type": "application/json" },
        body: JSON.stringify({ ids: [singleDup1.entry.token, singleDup2.entry.token] }),
      });
      const batchJson = await batchDel.json();
      const dup1After = await fetch(base + "/share/link/" + singleDup1.entry.token, { headers: remoteHdr });
      const singleStillAlive = await fetch(base + "/share/code/" + single.entry.token, { headers: { ...remoteHtmlHdr, cookie: cookieS } });

      server.stop(true);
      console.log(JSON.stringify({
        ccV1,
        etagV1,
        etagV2,
        bodyV1Has: bodyV1.includes("Single V1"),
        v1304Status: getV1304.status,
        v2Status: getV2.status,
        bodyV2Has: bodyV2.includes("Single V2"),
        dirCc1,
        baseChanged: Boolean(base1 && base2 && base1 !== base2),
        dirHtml2Has: dirHtml2.includes("Dir V2"),
        css1Has: css1.includes("color:red"),
        css2Status: css2Resp.status,
        css2Has: css2.includes("color:green"),
        oldGrantStatus: oldGrantAfterUpdate.status,
        rbNoOriginStatus: rbNoOrigin.status,
        rbSandboxStatus: rbSandbox.status,
        rbOkStatus: rbOk.status,
        rbRevision: rbJson.revision,
        rbRolledBackTo: rbJson.rolledBackTo,
        rbPasscodeVersion: rbJson.share?.passcodeVersion,
        afterRbStatus: getAfterRb.status,
        afterRbHasV1: bodyAfterRb.includes("Single V1"),
        organizeStatuses,
        batchDelStatus: batchDel.status,
        batchDeletedCount: batchJson.deletedIds?.length,
        dup1AfterStatus: dup1After.status,
        singleStillAliveStatus: singleStillAlive.status,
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

    expect(out.ccV1).toBe("private, no-cache, must-revalidate");
    expect(out.etagV1).toContain("sh-r1-");
    expect(out.bodyV1Has).toBe(true);
    expect(out.v1304Status).toBe(304);
    expect(out.v2Status).toBe(200);
    expect(out.etagV2).toContain("sh-r2-");
    expect(out.etagV2).not.toBe(out.etagV1);
    expect(out.bodyV2Has).toBe(true);

    expect(out.dirCc1).toBe("private, no-store");
    expect(out.baseChanged).toBe(true);
    expect(out.dirHtml2Has).toBe(true);
    expect(out.css1Has).toBe(true);
    expect(out.css2Status).toBe(200);
    expect(out.css2Has).toBe(true);
    expect(out.oldGrantStatus).toBe(401);

    expect(out.rbNoOriginStatus).toBe(403);
    expect(out.rbSandboxStatus).toBe(403);
    expect(out.rbOkStatus).toBe(200);
    expect(out.rbRevision).toBe(3);
    expect(out.rbRolledBackTo).toBe(1);
    expect(out.rbPasscodeVersion).toBe(1);
    expect(out.afterRbStatus).toBe(200);
    expect(out.afterRbHasV1).toBe(true);

    expect(out.organizeStatuses).toEqual([403, 403, 200, 409]);
    expect(out.batchDelStatus).toBe(200);
    expect(out.batchDeletedCount).toBe(2);
    expect(out.dup1AfterStatus).toBe(404);
    expect(out.singleStillAliveStatus).toBe(200);
  });

  test("corrupt share index.json fails closed without overwriting original file or leaving orphan staged dirs", () => {
    const shareDir = freshDir("ownward-share-corrupt-");
    const dataRoot = freshDir("ownward-share-corrupt-data-");
    const indexPath = join(shareDir, "index.json");

    for (const bad of ["{corrupt-share-index", JSON.stringify({ version: 1, items: "not-array" })]) {
      writeFileSync(indexPath, bad, "utf8");
      expect(() => publishShare({ title: "新分享", html: "<h1>x</h1>", visibility: "link" }, { root: shareDir, dataRoot })).toThrow(/分享索引文件/);
      expect(() => publishShare({ shareId: "ValidToken123456789012", html: "<h1>x</h1>" }, { root: shareDir, dataRoot })).toThrow(/分享索引文件/);
      expect(() => listAdminShares({ root: shareDir, dataRoot })).toThrow(/分享索引文件/);
      expect(() => deleteShare("ValidToken123456789012", { root: shareDir })).toThrow(/分享索引文件/);
      expect(() => deleteShares(["ValidToken123456789012"], { root: shareDir })).toThrow(/分享索引文件/);
      expect(() => organizeShares({ action: "archive", items: [{}] }, { root: shareDir })).toThrow(/分享索引文件/);

      const up = updateShare("ValidToken123456789012", { title: "改名" }, { root: shareDir, dataRoot });
      expect(up).toMatchObject({ ok: false, status: 500 });
      const rb = rollbackShare("ValidToken123456789012", 1, { root: shareDir, dataRoot });
      expect(rb).toMatchObject({ ok: false, status: 500 });

      expect(readFileSync(indexPath, "utf8")).toBe(bad);
      expect(readdirSync(shareDir)).toEqual(["index.json"]);
    }
  });

  test("extractShareTokensFromText and allowedShareIds authorize in-place update from a fresh task without weakening cross-task protection", () => {
    expect(extractShareTokensFromText(
      "请按文档修改 https://own.aittc.cn/share/private/0zBzZf7dmkgWEwHEo_5MLg、https://own.aittc.cn/share/link/AbCdEf1234567890?x=1 和重复的 /share/private/0zBzZf7dmkgWEwHEo_5MLg（忽略 https://example.com/other/abc）",
    )).toEqual(["0zBzZf7dmkgWEwHEo_5MLg", "AbCdEf1234567890"]);

    const shareDir = freshDir("ownward-share-allow-");
    const created = publishShare(
      {
        title: "历史分享页",
        html: "<h1>v1</h1>",
        visibility: "private",
        source: { taskId: "20261210-l3nn", roleId: "owner-ttc", roleName: "标准巡检 Owner" },
      },
      { root: shareDir, baseUrl: "https://own.example.com" },
    );

    // 未携带用户显式授权的跨任务覆写继续被拦截
    expect(() => publishShare(
      {
        shareId: created.entry.token,
        html: "<h1>hijack</h1>",
        callerSource: { taskId: "20261214-new1", roleId: "owner-ttc", roleName: "标准巡检 Owner" },
        allowedTaskIds: ["20261214-new1"],
      },
      { root: shareDir, baseUrl: "https://own.example.com" },
    )).toThrow(/无权原地更新/);

    // 携带用户原话显式贴出的 allowedShareIds 后，新任务可安全原地更新
    const updated = publishShare(
      {
        shareId: created.entry.token,
        html: "<h1>v2</h1>",
        changeNote: "按新指标重算",
        callerSource: { taskId: "20261214-new1", roleId: "owner-ttc", roleName: "标准巡检 Owner" },
        allowedTaskIds: ["20261214-new1"],
        allowedShareIds: [created.entry.token],
      },
      { root: shareDir, baseUrl: "https://own.example.com" },
    );
    expect(updated).toMatchObject({ action: "updated", revision: 2 });
    expect(updated.entry.token).toBe(created.entry.token);
    expect(listSharesForContext({ shareIds: [created.entry.token], root: shareDir, baseUrl: "https://own.example.com" }).map((x) => x.shareId))
      .toEqual([created.entry.token]);
  });

  test("passcode direct #code= links, special-char encoding, and legacy hash-only graceful degradation", () => {
    const shareDir = freshDir("ownward-share-direct-");
    const dataRoot = freshDir("ownward-share-direct-data-");
    const now = Date.parse("2026-12-15T10:00:00Z");

    expect(appendSharePasscodeHash("https://own.example.com/share/code/tok", "Z5PZ43"))
      .toBe("https://own.example.com/share/code/tok#code=Z5PZ43");
    expect(appendSharePasscodeHash("https://own.example.com/share/code/tok#old", "A#B+C&1"))
      .toBe("https://own.example.com/share/code/tok#code=A%23B%2BC%261");
    expect(shareDirectUrlFor("https://own.example.com/share/link/tok", "link", "Z5PZ43"))
      .toBe("https://own.example.com/share/link/tok");
    expect(shareDirectUrlFor("https://own.example.com/share/code/tok", "passcode", null))
      .toBe("https://own.example.com/share/code/tok");

    const custom = publishShare(
      { title: "自定义特殊码", html: "<h1>Special</h1>", visibility: "passcode", passcode: "Code#2026+" },
      { root: shareDir, dataRoot, now, baseUrl: "https://own.example.com" },
    );
    expect(custom.plainUrl).toBe(`https://own.example.com/share/code/${custom.entry.token}`);
    expect(custom.url).toBe(`https://own.example.com/share/code/${custom.entry.token}#code=Code%232026%2B`);

    const adminCustom = listAdminShares({ root: shareDir, dataRoot, now, baseUrl: "https://own.example.com", includeExpired: true }).shares[0]!;
    expect(adminCustom.url).toBe(custom.url);
    expect(adminCustom.plainUrl).toBe(custom.plainUrl);
    expect(adminCustom.passcode).toBe("Code#2026+");

    // 模拟历史仅存 passcodeHash、缺少 passcodeCipher 的旧记录：不报错，优雅降级为纯链，重置后恢复带码直达
    const idxFile = join(shareDir, "index.json");
    const rawIdx = JSON.parse(readFileSync(idxFile, "utf8"));
    delete rawIdx.items[0].passcodeCipher;
    writeFileSync(idxFile, JSON.stringify(rawIdx));

    const adminLegacy = listAdminShares({ root: shareDir, dataRoot, now, baseUrl: "https://own.example.com", includeExpired: true }).shares[0]!;
    expect(adminLegacy.hasPasscode).toBe(true);
    expect(adminLegacy.passcode).toBeNull();
    expect(adminLegacy.url).toBe(custom.plainUrl);
    expect(adminLegacy.plainUrl).toBe(custom.plainUrl);

    // 历史仅存哈希记录原地更新：仍保持纯链且不覆盖原密码哈希
    const updLegacy = publishShare(
      { shareId: custom.entry.token, html: "<h1>Special v2</h1>" },
      { root: shareDir, dataRoot, now: now + 60_000, baseUrl: "https://own.example.com" },
    );
    expect(updLegacy.passcode).toBeUndefined();
    expect(updLegacy.url).toBe(custom.plainUrl);
    expect(verifyShareUnlock(custom.entry.token, "Code#2026+", { ip: "198.51.100.9", root: shareDir, dataRoot, now: now + 65_000 }).kind).toBe("ok");

    // 重置访问码后立即恢复 #code= 直达链接
    const resetRes = updateShare(custom.entry.token, { resetPasscode: true }, { root: shareDir, dataRoot, now: now + 70_000, baseUrl: "https://own.example.com" });
    expect(resetRes.ok).toBe(true);
    if (resetRes.ok) {
      expect(resetRes.share.passcode).toBeTruthy();
      expect(resetRes.share.url).toBe(`${custom.plainUrl}#code=${resetRes.share.passcode}`);
    }
  });

  test("direct expiry modification: shorten, extend, exact date/datetime, permanent toggle, resurrect expired, and reject past/invalid values", () => {
    const shareDir = freshDir("ownward-share-exp-");
    const dataRoot = freshDir("ownward-share-exp-data-");
    const tz = "Asia/Shanghai";
    // 2026-12-15 19:00:00 +08:00 == 2026-12-15T11:00:00Z
    const now = Date.parse("2026-12-15T11:00:00Z");
    const DAY = 86_400_000;

    // 校验 parseShareExpiresAt：纯日期按目标时区当日 23:59:59.999 解析；非法日期返回 null
    const todayEnd = parseShareExpiresAt("2026-12-15", tz);
    expect(todayEnd).toBe(Date.parse("2026-12-15T15:59:59.999Z"));
    expect(formatShareDateInTz(new Date(todayEnd!).toISOString(), tz)).toBe("2026-12-15");
    expect(parseShareExpiresAt("2026-12-20T18:30", tz)).toBe(Date.parse("2026-12-20T10:30:00.000Z"));
    expect(parseShareExpiresAt("2026-02-30", tz)).toBeNull();
    expect(parseShareExpiresAt("2026-02-30T10:00:00Z", tz)).toBeNull();
    expect(parseShareExpiresAt("", tz)).toBeNull();

    const pub = publishShare(
      { title: "可调有效期报告", html: "<h1>Exp</h1>", visibility: "link", expiresDays: 30 },
      { root: shareDir, dataRoot, now, baseUrl: "https://own.example.com", timeZone: tz },
    );
    expect(pub.entry.expiresAt).toBe(new Date(now + 30 * DAY).toISOString());

    // 1. 直接缩短有效期：30 天 → 1 天（覆盖，绝不累加为 31 天）
    const shorten = updateShare(pub.entry.token, { expiresDays: 1 }, { root: shareDir, dataRoot, now, timeZone: tz });
    expect(shorten.ok).toBe(true);
    if (shorten.ok) {
      expect(shorten.share.expiresAt).toBe(new Date(now + 1 * DAY).toISOString());
      expect(shorten.share.expired).toBe(false);
    }

    // 2. 直接延长：1 天 → 90 天（从 now 起算覆盖为 90 天）
    const extend = updateShare(pub.entry.token, { expiresDays: 90 }, { root: shareDir, dataRoot, now, timeZone: tz });
    expect(extend.ok).toBe(true);
    if (extend.ok) {
      expect(extend.share.expiresAt).toBe(new Date(now + 90 * DAY).toISOString());
    }

    // 3. 指定具体日期（含今天：当日 23:59:59.999 在未来，合法）
    const setToday = updateShare(pub.entry.token, { expiresAt: "2026-12-15" }, { root: shareDir, dataRoot, now, timeZone: tz });
    expect(setToday.ok).toBe(true);
    if (setToday.ok) {
      expect(setToday.share.expiresAt).toBe("2026-12-15T15:59:59.999Z");
      expect(setToday.share.expired).toBe(false);
    }

    // 4. 指定完整 ISO 日期时间
    const setIso = updateShare(pub.entry.token, { expiresAt: "2026-12-22T20:00:00+08:00" }, { root: shareDir, dataRoot, now, timeZone: tz });
    expect(setIso.ok).toBe(true);
    if (setIso.ok) {
      expect(setIso.share.expiresAt).toBe("2026-12-22T12:00:00.000Z");
    }

    // 5. 有限期 ↔ 永久有效 双向切换
    const toPerm = updateShare(pub.entry.token, { permanent: true }, { root: shareDir, dataRoot, now, timeZone: tz });
    expect(toPerm.ok).toBe(true);
    if (toPerm.ok) expect(toPerm.share.expiresAt).toBeNull();

    const backTo7 = updateShare(pub.entry.token, { expiresDays: 7 }, { root: shareDir, dataRoot, now, timeZone: tz });
    expect(backTo7.ok).toBe(true);
    if (backTo7.ok) expect(backTo7.share.expiresAt).toBe(new Date(now + 7 * DAY).toISOString());

    // 通过 expiresAt: null 也可切为永久
    const toPermNull = updateShare(pub.entry.token, { expiresAt: null }, { root: shareDir, dataRoot, now, timeZone: tz });
    expect(toPermNull.ok).toBe(true);
    if (toPermNull.ok) expect(toPermNull.share.expiresAt).toBeNull();

    // 6. 过期复活：先缩短到 1 天，2 天后访问已过期，再通过 expiresAt / expiresDays 复活
    updateShare(pub.entry.token, { expiresDays: 1 }, { root: shareDir, dataRoot, now, timeZone: tz });
    const later = now + 2 * DAY;
    expect(resolveShareRequest(pub.entry.token, undefined, { root: shareDir, dataRoot, routeMode: "link", now: later }).kind).toBe("expired");
    const revived = updateShare(pub.entry.token, { expiresAt: "2026-12-31" }, { root: shareDir, dataRoot, now: later, timeZone: tz });
    expect(revived.ok).toBe(true);
    if (revived.ok) {
      expect(revived.share.expired).toBe(false);
      expect(revived.share.expiresAt).toBe("2026-12-31T15:59:59.999Z");
    }
    expect(resolveShareRequest(pub.entry.token, undefined, { root: shareDir, dataRoot, routeMode: "link", now: later }).kind).toBe("file");

    // 7. 非法 / 过去时间边界全部明确拦截（400）
    expect(updateShare(pub.entry.token, { expiresAt: "2026-12-14" }, { root: shareDir, dataRoot, now, timeZone: tz })).toMatchObject({ ok: false, status: 400 });
    expect(updateShare(pub.entry.token, { expiresAt: "2026-12-15T10:59:59Z" }, { root: shareDir, dataRoot, now, timeZone: tz })).toMatchObject({ ok: false, status: 400 });
    expect(updateShare(pub.entry.token, { expiresAt: "2026-02-30" }, { root: shareDir, dataRoot, now, timeZone: tz })).toMatchObject({ ok: false, status: 400 });
    expect(updateShare(pub.entry.token, { expiresAt: "" }, { root: shareDir, dataRoot, now, timeZone: tz })).toMatchObject({ ok: false, status: 400 });
    expect(updateShare(pub.entry.token, { expiresDays: -3 }, { root: shareDir, dataRoot, now, timeZone: tz })).toMatchObject({ ok: false, status: 400 });
    expect(updateShare(pub.entry.token, { expiresDays: 1.5 }, { root: shareDir, dataRoot, now, timeZone: tz })).toMatchObject({ ok: false, status: 400 });
    expect(updateShare(pub.entry.token, { extendDays: 0 }, { root: shareDir, dataRoot, now, timeZone: tz })).toMatchObject({ ok: false, status: 400 });
    expect(updateShare(pub.entry.token, { permanent: false }, { root: shareDir, dataRoot, now, timeZone: tz })).toMatchObject({ ok: false, status: 400 });
    // publishShare 传过去日期同样报错且不落盘孤儿目录
    expect(() => publishShare({ title: "过去时间", html: "<h1>past</h1>", expiresAt: "2026-12-14" }, { root: shareDir, dataRoot, now, timeZone: tz })).toThrow(/不能早于当前时间/);
  });

  test("HTTP integration: auto-unlock via #code= / ?code= / ?pwd= with history.replaceState cleanup, wrong-code fallback, CSP sha256, and PATCH direct expiry", async () => {
    const dataRoot = freshDir("ownward-share-auto-data-");
    const shareDir = freshDir("ownward-share-auto-root-");
    const siteDir = freshDir("ownward-share-auto-site-");
    mkdirSync(siteDir, { recursive: true });
    writeFileSync(join(siteDir, "index.html"), "<!doctype html><html><body><h1>Auto Dir Home</h1></body></html>");

    const script = `
      import { createHash } from "crypto";
      import { readFileSync } from "fs";
      import { join } from "path";
      import { cfg } from ${JSON.stringify(join(import.meta.dir, "util.ts"))};
      import { publishShare } from ${JSON.stringify(join(import.meta.dir, "share.ts"))};
      const reservation = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
      const port = reservation.port;
      reservation.stop(true);
      cfg.dashboard = { ...(cfg.dashboard || {}), port, listen: "all" };
      cfg.notify = { ...(cfg.notify || {}), workbenchUrl: "https://own.example.com" };
      cfg.share = { root: ${JSON.stringify(shareDir)}, defaultVisibility: "passcode", defaultExpireDays: 30 };

      const single = publishShare({ title: "单页自动解锁", html: "<h1>Auto Single OK</h1>", visibility: "passcode", passcode: "Z5PZ43" });
      const dirShare = publishShare({ title: "目录自动解锁", sourcePath: ${JSON.stringify(siteDir)}, visibility: "passcode", passcode: "DIR789" });

      const { startServer, SHARE_PASSCODE_UNLOCK_SCRIPT } = await import(${JSON.stringify(join(import.meta.dir, "server.ts"))});
      const server = startServer({ port }), base = "http://127.0.0.1:" + server.port;
      const apiToken = readFileSync(join(process.env.OWNWARD_DATA_ROOT, "secrets/api-token.txt"), "utf8").trim();
      const remoteHdr = { "x-forwarded-for": "203.0.113.88", "x-forwarded-proto": "https", host: "own.example.com" };
      const remoteHtmlHdr = { ...remoteHdr, accept: "text/html,application/xhtml+xml" };
      const remoteAuthHdr = { ...remoteHdr, authorization: "Bearer " + apiToken };

      // 1. 校验解锁页 HTML 与严格 sha256 CSP（无 unsafe-inline script）
      const gateRes = await fetch(base + "/share/code/" + single.entry.token, { headers: remoteHtmlHdr, redirect: "manual" });
      const gateHtml = await gateRes.text();
      const gateCsp = gateRes.headers.get("content-security-policy") || "";
      const scriptMatch = gateHtml.match(/<script>([\\s\\S]*?)<\\/script>/);
      const scriptHash = scriptMatch ? createHash("sha256").update(scriptMatch[1], "utf8").digest("base64") : "";

      // 2. 模拟浏览器前端运行解锁脚本（校验 #code= / ?code= / ?pwd= 自动 POST、清地址栏与错误码回退）
      async function runGateScript(pageUrl, html) {
        const u = new URL(pageUrl, "https://own.example.com");
        const actionMatch = html.match(/action="([^"]+)"/);
        const nextMatch = html.match(/name="next" value="([^"]*)"/);
        const locked = html.includes('data-locked="1"');
        const statusEl = { textContent: "", hidden: true };
        const errEl = { textContent: "", hidden: true };
        const input = { disabled: locked, value: "", focused: false, focus() { this.focused = true; } };
        const btn = { disabled: locked };
        const form = {
          getAttribute(k) { return k === "action" ? (actionMatch?.[1] || "") : k === "data-locked" ? (locked ? "1" : null) : null; },
          querySelector(sel) { return sel === 'input[name="next"]' && nextMatch ? { value: nextMatch[1] } : null; },
        };
        const replacedUrls = [];
        let reloaded = false;
        let locationReplacedTo = null;
        let fetchCount = 0;
        let lastCookie = "";
        const loc = {
          get pathname() { return u.pathname; },
          get search() { return u.search; },
          get hash() { return u.hash; },
          reload() { reloaded = true; },
          replace(next) { locationReplacedTo = next; },
        };
        const hist = {
          replaceState(_s, _t, next) {
            replacedUrls.push(next);
            const updated = new URL(next, "https://own.example.com");
            u.pathname = updated.pathname;
            u.search = updated.search;
            u.hash = updated.hash;
          },
        };
        const doc = {
          getElementById(id) {
            if (id === "unlock-form") return form;
            if (id === "passcode") return input;
            if (id === "unlock-btn") return btn;
            if (id === "auto-status") return statusEl;
            if (id === "err-box") return errEl;
            return null;
          },
        };
        const fakeFetch = async (path, init) => {
          fetchCount++;
          const res = await fetch(base + path, {
            method: init.method,
            headers: { ...remoteHdr, ...(init.headers || {}), origin: "https://own.example.com" },
            body: init.body,
            redirect: "manual",
          });
          const sc = res.headers.get("set-cookie");
          if (sc) lastCookie = sc.split(";")[0];
          return res;
        };
        const fn = new Function("document", "location", "history", "fetch", "URLSearchParams", SHARE_PASSCODE_UNLOCK_SCRIPT);
        fn(doc, loc, hist, fakeFetch, URLSearchParams);
        await new Promise((r) => setTimeout(r, 120));
        return { replacedUrls, reloaded, locationReplacedTo, fetchCount, lastCookie, errText: errEl.textContent, errHidden: errEl.hidden, inputDisabled: input.disabled, inputFocused: input.focused };
      }

      // 2a. 纯链接无码：不触发 fetch，保留手动输入
      const pureRun = await runGateScript("/share/code/" + single.entry.token, gateHtml);

      // 2b. #code=Z5PZ43（首选 Hash 方案）：自动 POST 解锁、history.replaceState 清掉 #code=、reload 并凭下发的 Cookie 200 直出正文
      const hashRun = await runGateScript("/share/code/" + single.entry.token + "#code=Z5PZ43", gateHtml);
      const afterHashCookie = await fetch(base + "/share/code/" + single.entry.token, { headers: { ...remoteHtmlHdr, cookie: hashRun.lastCookie }, redirect: "manual" });
      const afterHashBody = await afterHashCookie.text();

      // 2c. ?code=Z5PZ43&tab=2#sec1（兼容 Query）：清除 ?code= 但保留 ?tab=2#sec1
      const queryRun = await runGateScript("/share/code/" + single.entry.token + "?code=Z5PZ43&tab=2#sec1", gateHtml);

      // 2d. ?pwd=DIR789（百度网盘风格 + 目录型分享）：自动解锁并跳向目录规范路径 /share/code/<tok>/
      const dirGateHtml = await (await fetch(base + "/share/code/" + dirShare.entry.token + "?pwd=DIR789", { headers: remoteHtmlHdr, redirect: "manual" })).text();
      const pwdDirRun = await runGateScript("/share/code/" + dirShare.entry.token + "?pwd=DIR789", dirGateHtml);

      // 2e. 错误访问码 #code=BAD999：清除地址栏无效参数，平滑回退手动输入并提示明确错误
      const wrongRun = await runGateScript("/share/code/" + single.entry.token + "#code=BAD999", gateHtml);

      // 2f. 已带有效 Cookie 再次访问 ?pwd=Z5PZ43：服务端直接 302 剥离敏感查询参数
      const authedWithPwd = await fetch(base + "/share/code/" + single.entry.token + "?pwd=Z5PZ43&view=1", {
        headers: { ...remoteHtmlHdr, cookie: hashRun.lastCookie },
        redirect: "manual",
      });

      // 3. PATCH /api/shares/:id 直接修改有效期（缩短、指定日期、切永久、非法过去时间 400）
      const patchShort = await fetch(base + "/api/shares/" + single.entry.token, {
        method: "PATCH",
        headers: { ...remoteAuthHdr, "content-type": "application/json" },
        body: JSON.stringify({ expiresDays: 1 }),
      });
      const patchShortJson = await patchShort.json();

      const patchDate = await fetch(base + "/api/shares/" + single.entry.token, {
        method: "PATCH",
        headers: { ...remoteAuthHdr, "content-type": "application/json" },
        body: JSON.stringify({ expiresAt: "2027-02-14" }),
      });
      const patchDateJson = await patchDate.json();

      const patchPast = await fetch(base + "/api/shares/" + single.entry.token, {
        method: "PATCH",
        headers: { ...remoteAuthHdr, "content-type": "application/json" },
        body: JSON.stringify({ expiresAt: "2020-01-01" }),
      });
      const patchPastJson = await patchPast.json();

      server.stop(true);
      console.log(JSON.stringify({
        gateStatus: gateRes.status,
        gateCsp,
        scriptHashMatchesCsp: Boolean(scriptHash) && gateCsp.includes("script-src 'sha256-" + scriptHash + "'"),
        gateCspNoUnsafeScript: !/script-src[^;]*'unsafe-inline'/.test(gateCsp),
        pureRun,
        hashRun,
        afterHashStatus: afterHashCookie.status,
        afterHashOk: afterHashBody.includes("Auto Single OK"),
        queryRun,
        pwdDirRun,
        wrongRun,
        authedPwdStatus: authedWithPwd.status,
        authedPwdLoc: authedWithPwd.headers.get("location") || "",
        patchShortStatus: patchShort.status,
        patchShortUrl: patchShortJson.share?.url,
        patchShortPlainUrl: patchShortJson.share?.plainUrl,
        patchDateStatus: patchDate.status,
        patchDateExpiresAt: patchDateJson.share?.expiresAt,
        patchPastStatus: patchPast.status,
        patchPastMsg: patchPastJson.msg,
        tokens: { single: single.entry.token, dir: dirShare.entry.token },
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

    expect(out.gateStatus).toBe(401);
    expect(out.scriptHashMatchesCsp).toBe(true);
    expect(out.gateCspNoUnsafeScript).toBe(true);
    expect(out.gateCsp).toContain("connect-src 'self'");

    expect(out.pureRun.fetchCount).toBe(0);
    expect(out.pureRun.inputDisabled).toBe(false);

    expect(out.hashRun.fetchCount).toBe(1);
    expect(out.hashRun.replacedUrls).toEqual([`/share/code/${out.tokens.single}`]);
    expect(out.hashRun.reloaded).toBe(true);
    expect(out.hashRun.lastCookie).toContain(`${SHARE_PASSCODE_COOKIE}=`);
    expect(out.afterHashStatus).toBe(200);
    expect(out.afterHashOk).toBe(true);

    expect(out.queryRun.fetchCount).toBe(1);
    expect(out.queryRun.replacedUrls).toEqual([`/share/code/${out.tokens.single}?tab=2#sec1`]);
    expect(out.queryRun.reloaded).toBe(true);

    expect(out.pwdDirRun.fetchCount).toBe(1);
    expect(out.pwdDirRun.replacedUrls).toEqual([`/share/code/${out.tokens.dir}`]);
    expect(out.pwdDirRun.locationReplacedTo).toBe(`/share/code/${out.tokens.dir}/`);

    expect(out.wrongRun.fetchCount).toBe(1);
    expect(out.wrongRun.replacedUrls).toEqual([`/share/code/${out.tokens.single}`]);
    expect(out.wrongRun.reloaded).toBe(false);
    expect(out.wrongRun.errHidden).toBe(false);
    expect(out.wrongRun.errText).toContain("访问码无效或已重置");
    expect(out.wrongRun.inputDisabled).toBe(false);
    expect(out.wrongRun.inputFocused).toBe(true);

    expect(out.authedPwdStatus).toBe(302);
    expect(out.authedPwdLoc).toBe(`/share/code/${out.tokens.single}?view=1`);

    expect(out.patchShortStatus).toBe(200);
    expect(out.patchShortUrl).toBe(`https://own.example.com/share/code/${out.tokens.single}#code=Z5PZ43`);
    expect(out.patchShortPlainUrl).toBe(`https://own.example.com/share/code/${out.tokens.single}`);
    expect(out.patchDateStatus).toBe(200);
    expect(out.patchDateExpiresAt).toContain("2027-02-14");
    expect(out.patchPastStatus).toBe(400);
    expect(out.patchPastMsg).toContain("不能早于当前时间");
  });
});
