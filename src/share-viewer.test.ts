import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { privateShareTarget } from "./share-target.ts";
import {
  privateGatePolicy, privateGateScript, privateShareBridge, privateShareViewer, shareLoginResponse,
} from "./share-viewer.ts";

const origin = "https://own.example.com";
const id = "abcdefghijklmnopqrstuv";
const path = "/share/private/" + id;

test("私密分享跳转仅承接本实例的页面，保留子页与锚点，拒绝任意 URL 和签名资源", () => {
  expect(privateShareTarget(origin + path + "/docs/?page=1&preview=1&TOKEN=secret#team=test", origin))
    .toBe(path + "/docs/?page=1#team=test");
  expect(privateShareTarget(path + "?pWd=secret&code=secret#%74oken=secret", origin)).toBe(path);
  expect(privateShareTarget("/share/" + id, origin)).toBe("/share/" + id);
  expect(privateShareTarget("/share/auth/" + id, origin)).toBe("/share/auth/" + id);
  expect(privateShareTarget(origin + path, "http://localhost:4517", origin)).toBe(path);
  for (const bad of [
    null, {}, 1, [path], "/api/state", "/logout", "/auth/share", "/share/private/bad",
    "/share/code/" + id, "/share/link/" + id, "https://user@own.example.com" + path,
    "javascript:alert(1)", "https://other.example" + path, "//other.example" + path,
    "http://own.example.com" + path, origin + ":4433" + path, path + "/~a/sign/docs/",
    path + "/%7ep/sign/index.html", path + "/%2e%2e/../../api/state", path + "/%252e%252e",
    path + "/%5c", path + "/%2f", path + "/%", path + "/%00", path + "//docs",
  ]) expect(privateShareTarget(bad, origin)).toBeNull();
});

function checkScript(csp: string | null, script: string) {
  expect(csp).toContain("script-src 'sha256-" + createHash("sha256").update(script).digest("base64") + "'");
  expect(csp).toContain("frame-ancestors 'none'");
  expect(csp).not.toContain("allow-same-origin");
  expect(csp).not.toContain("script-src 'unsafe-inline'");
  expect(() => new Function(script)).not.toThrow();
}

test("可信外层不解析标题中的标签，登录及外层只允许固定脚本执行", async () => {
  const res = privateShareViewer("</title><script>BAD()</script>", false);
  const html = await res.text();
  expect(html).not.toContain("<script>BAD");
  expect(html).toContain('sandbox="allow-scripts allow-popups allow-downloads allow-modals"');
  expect(html).not.toContain("allow-same-origin");
  expect(res.headers.get("cache-control")).toBe("private, no-store");
  expect(res.headers.get("x-frame-options")).toBe("DENY");
  checkScript(res.headers.get("content-security-policy"), html.match(/<script>([\s\S]+?)<\/script>/)![1]!);
  checkScript(privateGatePolicy, privateGateScript);
  for (const authed of [false, true]) {
    const gate = shareLoginResponse(authed, false, "");
    const body = await gate.text();
    checkScript(gate.headers.get("content-security-policy"), body.match(/<script>([\s\S]+?)<\/script>/)![1]!);
    expect(gate.status).toBe(authed ? 200 : 401);
    expect(body.includes("<input")).toBe(!authed);
    expect(body).not.toContain("?token=");
    expect(body).toContain("/api/auth/session");
  }
  const bridge = privateShareBridge(origin);
  expect(() => new Function(bridge.slice(8, -9))).not.toThrow();
});

test("可信外层复核来源、激活状态与目标，不能被沙箱诱导去外站或调用 API", async () => {
  const html = await privateShareViewer("title", false).text();
  const script = html.match(/<script>([\s\S]+?)<\/script>/)![1]!;
  const frame = { contentWindow: {}, src: "" };
  const listeners: Record<string, (evt?: any) => void> = {};
  const opened: string[][] = [];
  const userActivation = { isActive: false };
  const location = { origin, href: origin + path + "#team=sample" };
  const win = { origin, open: (...args: string[]) => opened.push(args) };
  new Function("document", "location", "navigator", "window", "self", "top", "addEventListener", script)(
    { querySelector: () => frame }, location, {userActivation}, win, win, win,
    (t: string, f: () => void) => { listeners[t] = f; },
  );
  expect(frame.src).toBe(origin + path + "?preview=1#team=sample");
  location.href = origin + path + "#code=secret";
  listeners.hashchange();
  expect(frame.src).toBe(origin + path + "?preview=1");
  const data = { type: "ownward:open-private-share", path };
  const msg = { data, origin: "null", source: frame.contentWindow };
  listeners.message(msg);
  userActivation.isActive = true;
  listeners.message({...msg, source: {}});
  listeners.message({...msg, origin});
  listeners.message({...msg, data: {...data, type:"other"}});
  for (const bad of ["/api/auth/session", "https://other.example" + path, path + "/~p/sign/"]) {
    listeners.message({...msg, data: {...data, path:bad}});
  }
  expect(opened).toHaveLength(0);
  listeners.message(msg);
  expect(opened).toEqual([[path, "_blank", "noopener,noreferrer"]]);
});

test("站外首跳只有工作台已登录才自动恢复，同源 401 不会循环，登录仅回到本站分享", async () => {
  for (const [first, status] of [[true, 204], [true, 401], [false, 204]] as const) {
    const next: string[] = [];
    const location = {origin, href:origin + path + "?token=x#team=t", replace:(s: string) => next.push(s)};
    const link = { href:"", hasAttribute:() => first };
    const top = {};
    new Function("document","location","self","window","top","fetch",privateGateScript)(
      {getElementById:() => link},location, {origin},top,top, async () => ({status}),
    );
    await Promise.resolve();
    expect(next).toEqual(first && status === 204 ? [link.href] : []);
    expect(link.href).toBe("/auth/share#" + encodeURIComponent(path + "#team=t"));
  }
  const body = await shareLoginResponse(true, false, "").text();
  const resume = new Function("document","location","window","self","top",body.match(/<script>([\s\S]+?)<\/script>/)![1]!);
  for (const raw of [path + "#team=t", "https://other.example" + path, "/api/state", "//other.example", "%"]) {
    const urls: string[] = [];
    const win = {origin};
    resume({querySelector:() => null}, {origin,hash:"#"+encodeURIComponent(raw),replace:(s:string) => urls.push(s)}, win, win, win);
    expect(urls).toEqual([raw.startsWith(path) ? raw : "/"]);
  }
});

test("受限弹窗中的私密分享、401、登录和自动回跳都不收取令牌，只给出安全的原链接", async () => {
  const viewer = await privateShareViewer("test", false).text();
  const scripts = [privateGateScript, viewer.match(/<script>([\s\S]+?)<\/script>/)![1]!];
  for (const authed of [true, false]) {
    const login = await shareLoginResponse(authed, false, "").text();
    if (!authed) {
      expect(login).toContain("<form hidden>");
      expect(login).toContain('type="password" required disabled');
    }
    scripts.push(login.match(/<script>([\s\S]+?)<\/script>/)![1]!);
  }
  for (const script of scripts) {
    for (const raw of [path + "?token=secret#team=test", "https://other.example" + path, "/api/state"]) {
      const field = {value:""};
      const main = {innerHTML: "", querySelector: (s: string) => s === "textarea" ? field : {}};
      let shown = false;
      const document = {createElement: () => main, body: {replaceChildren: (v: unknown) => { shown = v === main; }}};
      const location = {origin, href: new URL(raw, origin).href, hash: "#" + encodeURIComponent(raw)};
      const popup = {origin: "null"};
      new Function("document","location","window","self","top","fetch",script)(document,location,popup,popup,popup,
        () => { throw new Error("受限窗口不应请求登录接口"); });
      expect(shown).toBe(true);
      expect(main.innerHTML).not.toMatch(/password|<form|<iframe|secret/);
      expect(field.value).toBe(origin + (raw.startsWith(path) ? path + "#team=test" : "/"));
    }
  }
});
