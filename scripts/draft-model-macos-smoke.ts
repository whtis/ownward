// bun run build:web && bash clients/macos/build.sh && bun scripts/draft-model-macos-smoke.ts
// --bundled 通过正式打包脚本提供内置主机。--pick 另编译测试入口，仅在可交互图形会话里点按。
// 用源码壳自带的快照入口。启动前隔离 Bundle ID、用户目录、凭据与本机端口。
import assert from "node:assert/strict";
import { readdirSync, existsSync, mkdirSync, writeFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isolatedEnv, prepareRoot } from "../test/daemon-fixture.ts";
import { draftFixture } from "./draft-model-fixture.ts";

assert.equal(process.platform, "darwin", "需要 macOS 桌面");
const repo = join(import.meta.dir, "..");
const source = join(repo, "clients/macos/build/Ownward.app");
assert(existsSync(join(repo, "web/dist/index.html")) && existsSync(source), "先构建 Web 和 macOS 源码壳");
assert(!existsSync(join(source, "Contents/Resources/runtime.tar.gz")), "仅使用不带安装器运行时的源码壳");
const home = mkdtempSync(join(tmpdir(), "ownward-mac-model-"));
const app = join(home, "Pilot.app");
const executable = join(app, "Contents/MacOS/Ownward");
let rev = "0", remote = false, handshakes = 0, pages = 0;
const bundled = Bun.argv.includes("--bundled");
const modes = bundled ? [false] : [false, true];
let service: ReturnType<typeof Bun.spawn> | undefined;
let runtimeOrigin = "";
// 内置模式只用解包后自带的 Bun、HTTP 入口、目录、页面与工作台。其余接口仍由只读测试站提供。
async function startBundle() {
  const packed = join(home, "Package.app");
  const release = join(home, "release");
  const archive = join(packed, "Contents/Resources/runtime.tar.gz");
  mkdirSync(join(packed, "Contents/Resources"), { recursive: true });
  mkdirSync(release);
  for (const cmd of [["bash", join(repo, "clients/macos/bundle-runtime.sh"), packed],
                     ["tar", "-xzf", archive, "-C", release]]) {
    const r = Bun.spawnSync(cmd);
    assert.equal(r.exitCode, 0, r.stderr.toString());
  }
  console.log("runtime archive SHA-256", Bun.SHA256.hash(readFileSync(archive), "hex"));
  const dirs = prepareRoot(join(home, "sandbox"));
  const models = ["gpt-test", "gpt-mini"].map((slug, i) => ({
    slug, display_name: i ? "GPT Mini" : "GPT Test", visibility: "list",
    supported_reasoning_levels: (i ? ["low"] : ["low", "high"]).map(effort => ({ effort })),
    default_reasoning_level: i ? "low" : "high",
  }));
  mkdirSync(join(dirs.home, ".codex"));
  writeFileSync(join(dirs.home, ".codex/models_cache.json"), JSON.stringify({ models }));
  const script = `
    import { cfg } from "./src/util.ts";
    import { startServer } from "./src/server.ts";
    import { existsSync } from "node:fs";
    cfg.dashboard = { ...cfg.dashboard, listen: "local" };
    cfg.providers = { codex: {enabled: true}, "claude-code": {enabled: false} };
    cfg.labs = { get draftModelPage() { return !existsSync("./off") } };
    const server = startServer({ port: 0 });
    await Bun.write("./port", String(server.port));
  `;
  service = Bun.spawn([join(packed, "Contents/Helpers/bun"), "-e", script],
    { cwd: release, env: isolatedEnv(dirs), stderr: "inherit" });
  const port = join(release, "port");
  for (let i = 0; !existsSync(port) && i < 150 && service.exitCode === null; i++) await Bun.sleep(100);
  assert.match(readFileSync(port, "utf8"), /^\d+$/);
  runtimeOrigin = "http://127.0.0.1:" + readFileSync(port, "utf8");
}
const fixture = draftFixture(() => rev);
const cookie = "ownward_token=pilot-test-only";
const workbench = new Map<string, () => Response>();

// snapshot 的 --eval 只取同步结果。测试点击放在临时站的主文档里，保持工作台构建与子页面不变。
const probe = `<script>
addEventListener("load", () => {
  let opened = false;
  const poll = setInterval(() => {
    const trigger = document.querySelector(".nx-composer-models .nx-etp-trigger");
    if (!trigger || trigger.disabled) return;
    if (trigger.getAttribute("aria-expanded") !== "true") return trigger.click();
    const codex = document.querySelector(".nx-etp-seg-btn[title='Codex']");
    if (!codex) return;
    if (codex.getAttribute("aria-selected") !== "true") return codex.click();
    const button = document.querySelector("[data-act='compare-models']");
    if (button && !opened) {
      opened = true;
      clearInterval(poll);
      button.click();
    }
  }, 50);
});
</script>`;
const check = `(() => {
  const frame = document.querySelector("iframe[srcdoc]");
  const page = frame?.contentDocument;
  return JSON.stringify({
    mode: window.__ownwardDesktop?.mode,
    host: new URL(window.__ownwardDesktop.serverOrigin).origin === location.origin,
    original: document.querySelectorAll(".nx-etp-model").length,
    title: page?.querySelector("h1")?.textContent,
    second: page?.body.textContent.includes("Preview B"),
    models: page?.querySelectorAll("a").length,
    width: frame?.clientWidth,
    overflow: page && page.documentElement.scrollWidth > frame.clientWidth + 1,
    blocked: frame?.hasAttribute("sandbox") && !frame.sandbox.contains("allow-scripts"),
    secret: document.cookie.includes("ownward_token=")
  });
})()`;
const proxy = Bun.serve({hostname: "127.0.0.1", port: 0, async fetch(req) {
  const { pathname, search } = new URL(req.url);
  if (remote && pathname === "/api/auth/session" && req.method === "POST") {
    if (req.headers.get("Authorization") !== "Bearer pilot-test-only") return new Response(null, { status: 401 });
    handshakes++;
    const headers = new Headers();
    for (const value of [cookie, "ownward_ui_session=pilot-session"])
      headers.append("Set-Cookie", value + "; Path=/; HttpOnly; SameSite=Strict");
    return Response.json({ ok: true, authRequired: true, authenticated: true }, { headers });
  }
  if (remote && ![cookie, "ownward_ui_session=pilot-session"].every(c => req.headers.get("Cookie")?.includes(c))) return new Response(null, { status: 401 });
  // web/src/state.ts 的启动语言上报与选择模型无关。其余写请求一律由测试站记录并拒绝。
  if (pathname === "/api/ui/lang" && req.method === "POST") return Response.json({ ok: true });
  if (pathname === "/api/providers/draft-model-page") pages++;
  // 固定工作台，避免并行构建导致多轮快照读到不同的资源。
  const asset = req.method === "GET" && !pathname.startsWith("/api/");
  if (asset && workbench.has(pathname)) return workbench.get(pathname)!();
  const fromBundle = bundled && (asset || (req.method === "GET" && pathname.startsWith("/api/providers/")));
  const res = await fetch((fromBundle ? runtimeOrigin : fixture.server.url.origin) + pathname + search, { method: req.method, redirect: "manual" });
  if (!asset) return res;
  const body = pathname === "/" ? (await res.text()).replace("</body>", probe + "</body>") : await res.arrayBuffer();
  const mime = pathname === "/" ? "text/html; charset=utf-8" : res.headers.get("Content-Type") || "";
  const frozen = () => new Response(body, { status: res.status, headers: { "Content-Type": mime, "Cache-Control": "no-store" } });
  workbench.set(pathname, frozen);
  return frozen();
}});
function runEnv(): Record<string, string> {
  return {
    HOME: home, CFFIXED_USER_HOME: home, PATH: "/usr/bin:/bin", TMPDIR: home,
    OWNWARD_DASHBOARD_PORT: remote ? "1" : String(proxy.port),
    ...(remote ? { OWNWARD_API_TOKEN: "pilot-test-only" } : {}),
  };
}
const digest = () => Bun.SHA256.hash(readFileSync(executable), "hex");
try {
  for (const cmd of [
    ["/usr/bin/ditto", source, app],
    ["/usr/bin/plutil", "-replace", "CFBundleIdentifier", "-string", "ai.ownward.pilot." + crypto.randomUUID(), join(app, "Contents/Info.plist")],
    ["/usr/bin/codesign", "--force", "--sign", "-", app],
  ]) {
    const result = Bun.spawnSync(cmd);
    assert.equal(result.exitCode, 0, result.stderr.toString());
  }
  const hash = digest();
  console.log("macOS snapshot binary SHA-256", hash);
  if (bundled) await startBundle();
  const off = join(home, "release/off");
  for (remote of modes) for (rev of (bundled ? ["0", "off"] : ["0", "1", "2", "0", "off"])) {
    if (bundled && rev === "off") {
      writeFileSync(off, "");
      assert.equal((await fetch(runtimeOrigin + "/api/providers/draft-model-page?v=1")).status, 404);
    }
    handshakes = pages = 0;
    const child = Bun.spawn([executable, "--url", proxy.url.origin, "--path", "/?tab=work&item=assistant",
      "--snapshot", join(home, "snapshot.png"), "--wait", "2.5", "--eval", check], {
      env: runEnv(), stdout: "pipe", stderr: "pipe",
    });
    const [exit, stdout, stderr] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
    assert.equal(exit, 0, stdout + stderr);
    assert.equal(digest(), hash);
    const result = JSON.parse(stdout.match(/^eval: (\{.*\})$/m)?.[1] || "null");
    assert(result, stdout);
    console.log(result.mode, rev, JSON.stringify(result));
    assert.equal(result.mode, remote ? "remote" : "local");
    assert.equal(handshakes, remote ? 1 : 0);
    assert(result.host && !result.secret);
    assert.equal(pages, rev === "off" ? 0 : 1);
    if (rev === "off") {
      assert.equal(result.title, undefined);
      assert.equal(result.original, 2);
      continue;
    }
    assert.match(result.title, rev === "0" ? /^(对比 Codex 模型|Compare Codex models)$/ : / · A$/);
    assert.equal(result.second, rev === "2");
    assert.equal(result.models, 2);
    assert(result.width > 0 && !result.overflow && result.blocked);
  }
  // 同一套壳源码，测试入口通过本进程 NSWindow 验证受信任的点击。应用和页面不增加测试权限。
  if (Bun.argv.includes("--pick")) {
    const src = join(repo, "clients/macos");
    const bundle = join(home, "Pick.app");
    const pick = join(bundle, "Contents/MacOS/Pick");
    mkdirSync(join(bundle, "Contents/MacOS"), { recursive: true });
    writeFileSync(join(bundle, "Contents/Info.plist"), `<plist version="1.0"><dict>
      <key>CFBundleExecutable</key><string>Pick</string>
      <key>CFBundleIdentifier</key><string>ai.ownward.pilot.${crypto.randomUUID()}</string>
      <key>CFBundlePackageType</key><string>APPL</string></dict></plist>`);
    const build = Bun.spawnSync(["swiftc", "-swift-version", "5", "-target",
      (process.arch === "arm64" ? "arm64" : "x86_64") + "-apple-macos14.0",
      "-framework", "CryptoKit", "-framework", "UserNotifications", "-framework", "Security", "-framework", "Network",
      ...["tests/DraftModelPick.swift", "ConnectionManager.swift", "ConnectPanel.swift", "Ownward.swift",
        "NotificationRouter.swift", "DesktopSetup.swift", "DesktopUpdater.swift"].map(file => join(src, file)),
      ...readdirSync(join(src, "Pet")).filter(f => f.endsWith(".swift")).map(f => join(src, "Pet", f)),
      "-o", pick]);
    assert.equal(build.exitCode, 0, build.stderr.toString());
    const sign = Bun.spawnSync(["/usr/bin/codesign", "--force", "--sign", "-", bundle]);
    assert.equal(sign.exitCode, 0, sign.stderr.toString());
    rev = "0";
    if (bundled) rmSync(off);
    for (remote of modes) {
      handshakes = pages = 0;
      const child = Bun.spawn([pick, "--url", proxy.url.origin], { env: runEnv(), stdout: "pipe", stderr: "pipe" });
      const [exit, stdout, stderr] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
      if (exit === 77) {
        console.error(remote ? "remote" : "local", stdout.trim());
        process.exitCode = 77;
        continue;
      }
      assert.equal(exit, 0, stdout + stderr);
      assert.match(stdout, /PASS WKWebView/);
      assert.equal(handshakes, remote ? 1 : 0);
      assert.equal(pages, 1);
      console.log(remote ? "remote" : "local", stdout.trim());
    }
  }
  assert.deepEqual(fixture.writes, []);
} finally {
  if (service) { service.kill(); await service.exited; }
  proxy.stop(true);
  fixture.server.stop(true);
  rmSync(home, { recursive: true, force: true });
}
