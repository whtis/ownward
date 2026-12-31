// 页面与静态资产路由：/ = 前端（web/dist），根上单段文件 dist → web/public，/next/ 301 回 /。webStaticRoute 是纯函数，用临时目录当 dist / public 测。
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { webStaticCache, webStaticEtag, webStaticRoute } from "./server.ts";

const root = mkdtempSync(join(tmpdir(), "ownward-web-routes-"));
const dist = join(root, "dist"), nextDist = join(root, "next-dist"), pub = join(root, "public");
const PUBLIC_FILES = ["style.css", "i18n-en.js", "i18n.js", "icon.svg", "favicon.ico", "apple-touch-icon.png", "icon-192.png", "icon-512.png", "manifest.webmanifest", "strategy.html"];
mkdirSync(dist); mkdirSync(nextDist); mkdirSync(pub);
for (const f of ["index.html", "main.js", "boot.js", "main.css", "chunk-abc123.js"]) writeFileSync(join(dist, f), f);
for (const f of ["index.html", "main.js", "boot.js", "main.css", "chunk-next99.js"]) writeFileSync(join(nextDist, f), f);
for (const f of PUBLIC_FILES) writeFileSync(join(pub, f), f);
afterAll(() => rmSync(root, { recursive: true, force: true }));
const route = (p: string) => webStaticRoute(p, { distRoot: dist, nextDistRoot: nextDist, publicRoot: pub });

describe("webStaticRoute：/ 是前端", () => {
  test("/、/index.html 与 /library 回 dist/index.html（壳）", () => {
    expect(route("/")).toEqual({ kind: "file", file: join(dist, "index.html"), mime: "text/html; charset=utf-8", shell: true });
    expect(route("/index.html")).toMatchObject({ file: join(dist, "index.html"), shell: true });
    expect(route("/library")).toMatchObject({ file: join(dist, "index.html"), shell: true });
    expect(route("/library/")).toMatchObject({ file: join(dist, "index.html"), shell: true });
  });
  test("根上的 main.js / boot.js / main.css / chunk-*.js 从 dist 出", () => {
    for (const f of ["main.js", "boot.js", "main.css", "chunk-abc123.js"]) expect(route(`/${f}`)).toMatchObject({ kind: "file", file: join(dist, f) });
    expect(route("/main.css")).toMatchObject({ mime: "text/css; charset=utf-8" });
  });
  test("web/public 里的文件（皮肤 token、英文词典、PWA 清单 / 图标、策略页）在根上", () => {
    for (const f of PUBLIC_FILES) expect(route(`/${f}`)).toMatchObject({ kind: "file", file: join(pub, f) });
    expect(route("/manifest.webmanifest")).toMatchObject({ mime: "application/manifest+json" });
    expect(route("/strategy.html")).not.toHaveProperty("shell");   // 策略页不是壳：不改写 lang、不发 cookie
  });
  test("dist 里的 html 不在根上出（只有 / 一个壳），public 里没有的一律 404", () => {
    writeFileSync(join(dist, "extra.html"), "x");
    expect(route("/extra.html")).toBeNull();
    for (const p of ["/tasks.js", "/app.js", "/board.css", "/nope.js", "/legacy-banner.js"]) expect(route(p)).toBeNull();
  });
  test("dist 没建出来：/ 与 /next 回 missing-dist，不假装有页面", () => {
    expect(webStaticRoute("/", { distRoot: join(root, "no-dist"), nextDistRoot: nextDist, publicRoot: pub })).toEqual({ kind: "missing-dist" });
    expect(webStaticRoute("/next", { distRoot: dist, nextDistRoot: join(root, "no-next-dist"), publicRoot: pub })).toEqual({ kind: "missing-dist" });
    expect(webStaticRoute("/next/", { distRoot: dist, nextDistRoot: join(root, "no-next-dist"), publicRoot: pub })).toEqual({ kind: "missing-dist" });
  });
  test("/next、/next/ 与 /next/library 回 nextDist/index.html（React 统一工作台壳），/next/* 单段资产从 nextDist 或 public 出", () => {
    expect(route("/next")).toEqual({ kind: "file", file: join(nextDist, "index.html"), mime: "text/html; charset=utf-8", shell: true });
    expect(route("/next/")).toEqual({ kind: "file", file: join(nextDist, "index.html"), mime: "text/html; charset=utf-8", shell: true });
    expect(route("/next/library")).toEqual({ kind: "file", file: join(nextDist, "index.html"), mime: "text/html; charset=utf-8", shell: true });
    expect(route("/next/library/")).toEqual({ kind: "file", file: join(nextDist, "index.html"), mime: "text/html; charset=utf-8", shell: true });
    for (const f of ["main.js", "boot.js", "main.css", "chunk-next99.js"]) {
      expect(route(`/next/${f}`)).toMatchObject({ kind: "file", file: join(nextDist, f) });
    }
    expect(route("/next/style.css")).toMatchObject({ kind: "file", file: join(pub, "style.css") });
    writeFileSync(join(nextDist, "extra.html"), "x");
    expect(route("/next/extra.html")).toBeNull();
    expect(route("/next/index.html")).toBeNull();
  });
  test("旧 /legacy/ 已删：不再有页面、不再有资产", () => {
    for (const p of ["/legacy", "/legacy/", "/legacy/index.html", "/legacy/tasks.js", "/legacy/style.css"]) expect(route(p)).toBeNull();
  });
  test("穿越与多段路径一律不认", () => {
    for (const p of ["/../web/index.html", "/.env.js", "/a/main.js", "/main.ts", "/public/style.css", "/dist/main.js", "/..%2fpackage.json", "/%2e%2e/x.js", "/next/../web/index.html", "/next/sub/main.js", "/next/.env.js"])
      expect(route(p)).toBeNull();
  });
});

// W6 信息规则「语言」：壳 HTML 的 <html lang> 按 config.lang 改写（zh → zh-CN、en → en、auto → auto 让前端看浏览器）
describe("shellHtmlWithLang / langSetting", () => {
  test("只改根元素的 lang：zh → zh-CN、en → en、auto → auto；别的 lang= 属性、正文不碰", async () => {
    const { shellHtmlWithLang } = await import("./server.ts");
    const html = `<!DOCTYPE html>\n<html lang="zh-CN" data-theme="light">\n<head><meta charset="utf-8"></head><body><div lang="en">x</div><p>lang="zh-CN"</p></body></html>`;
    expect(shellHtmlWithLang(html, "en")).toContain(`<html lang="en" data-theme="light">`);
    expect(shellHtmlWithLang(html, "zh")).toContain(`<html lang="zh-CN" data-theme="light">`);
    expect(shellHtmlWithLang(html, "auto")).toContain(`<html lang="auto" data-theme="light">`);
    const en = shellHtmlWithLang(html, "en");
    expect(en).toContain(`<div lang="en">x</div><p>lang="zh-CN"</p>`);
    expect(en.match(/lang="/g)!.length).toBe(3);
    expect(shellHtmlWithLang(`<html data-theme="light"><head></head></html>`, "en")).toBe(`<html data-theme="light"><head></head></html>`);   // 没写 lang 的壳：原样
  });
  test("真的 web/index.html 能改写", async () => {
    const { shellHtmlWithLang } = await import("./server.ts");
    const html = readFileSync(join(import.meta.dir, "..", "web", "index.html"), "utf8");
    expect(html).toMatch(/<html lang="zh-CN"/);
    expect(shellHtmlWithLang(html, "en")).toMatch(/<html lang="en"/);
    expect(shellHtmlWithLang(html, "zh")).toBe(html);
  });
  test("langSetting：只认 zh / en / auto，其余（没配、错字）按 auto", async () => {
    const { langSetting } = await import("./server.ts");
    expect([undefined, "zh", "en", "auto", "fr", "", 1, "EN"].map((v) => langSetting(v))).toEqual(["auto", "zh", "en", "auto", "auto", "auto", "auto", "auto"]);
  });
});

describe("webStaticCache / webStaticEtag：内容哈希的 chunk 长缓存，其余 no-cache + 校验器", () => {
  test("chunk-<hash>.js 一年 immutable（根上与 /next/ 下解析出来的同一个文件名）", () => {
    for (const f of [join(dist, "chunk-abc123.js"), "/r/web/dist/chunk-279ehctx.js", "C:\\r\\web\\dist\\chunk-0k05yntk.js"]) expect(webStaticCache(f)).toBe("public, max-age=31536000, immutable");
  });
  test("壳的入口与 public 里的文件不长缓存：文件名不带哈希，发版后要拿到新的", () => {
    for (const f of ["main.js", "boot.js", "main.css", "style.css", "i18n-en.js", "manifest.webmanifest", "icon.svg"]) expect(webStaticCache(join(dist, f))).toBe("no-cache");
    // 像 chunk 但不是打包器出的（大写、别的后缀、前缀不对）不当成内容哈希
    for (const f of ["chunk-ABC.js", "chunk-abc.css", "xchunk-abc.js", "chunk-.js", "chunk-abc.js.map"]) expect(webStaticCache(join(dist, f))).toBe("no-cache");
  });
  test("字体周级缓存", () => { expect(webStaticCache(join(pub, "a.woff2"))).toBe("public, max-age=604800"); });
  test("ETag：弱校验器，大小或修改时间变了就变", () => {
    const e = webStaticEtag({ size: 63620, mtimeMs: 1762500000123.7 });
    expect(e).toMatch(/^W\/"[0-9a-z]+-[0-9a-z]+"$/);
    expect(webStaticEtag({ size: 63620, mtimeMs: 1762500000123.2 })).toBe(e);
    expect(webStaticEtag({ size: 63621, mtimeMs: 1762500000123.7 })).not.toBe(e);
    expect(webStaticEtag({ size: 63620, mtimeMs: 1762500001123.7 })).not.toBe(e);
  });
});
