// 前端（web/，V3 起的唯一工作台）构建：唯一的构建命令定义处。verify.sh、release 快照（build.ts）、手动构建都走这里。
//
// 为什么不是 `bun build web/index.html`：Bun 1.4.2 的 HTML 入口会解析页面里每个 <link>/<script>，
// /style.css、/i18n-en.js 这类根路径引用（由 daemon 从 web/public/ 提供，不进打包器）它在磁盘上找不到就整包失败，
// --external 和 onResolve 插件都拦不住。所以打包 JS 入口（CSS 由 import 带出成 main.css），
// web/index.html 是手写的、原样拷进 dist/。
//
// 两次打包（W2 起，main.js 撞 150KB 预算后按路由拆 chunk）：
//   ① src/boot.ts → boot.js：iife，<head> 里同步跑，首屏绘制前回放皮肤（skin.ts）——这件事不能等模块脚本；
//   ② src/main.tsx → main.js：ESM + --splitting，<script type="module">。产物 = index.html + boot.js + main.js + main.css + 若干 chunk-*.js。
//
// 分块（2026-11-07 起，SELF.md「web/」一段有全图）：
//   main.js            壳：轨 / 路由 / 全局状态 / 通知 / 快捷键。no-cache（服务端带 ETag，没变就 304）
//   chunk（框架）       preact + hooks + signals，由第二个入口 web/src/framework.ts 锚出来；不引别的 chunk，名字跨版本稳定
//   chunk（每个 tab）   工作 / 今日 / 来源 / 笔记 / 扩展 / 设置各一块，再往下是弹层、面板、特殊页
//   chunk-*.js 文件名是内容哈希：服务端给 immutable 长缓存（server.ts webStaticCache）
// 默认路由（「工作」）那块和它的静态依赖写进 index.html 的 <link rel="modulepreload">（PRELOAD_ROUTES），
// 和 main.js 并行下载；别的 tab 的 chunk 在 import() 时由 Bun 的运行时自己补 modulepreload。
// 样式只从入口带出（web/src/styles.ts）：chunk 里 import 的 CSS 会被拆成没人加载的 chunk-*.css。
//
// 用法：bun scripts/build-web.ts [仓库根]        （默认当前模块所在的仓库）
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { basename, join, resolve } from "path";
import { fileURLToPath } from "url";

/** 必有的产物；按路由拆出的 chunk-*.js 数目随代码变，不在这张表里，buildWeb 照实全列 */
export const WEB_OUTPUTS = ["boot.js", "index.html", "main.css", "main.js"] as const;

/** 首屏要预加载的路由入口（相对 web/src）：默认 tab「工作」（route.ts DEFAULT_TAB）。它和它的静态依赖进 index.html 的 modulepreload */
export const PRELOAD_ROUTES = ["work/WorkPage.tsx"] as const;

/** 只在构建时存在的锚点入口（框架 chunk 靠它分出来），产物构建完删掉 */
const FRAMEWORK_ANCHOR = "framework.js";

type MetaOutput = { entryPoint?: string; imports?: { path: string; kind: string }[] };
/** Bun metafile → 首屏要预加载的 chunk 文件名（main.js 的静态依赖 + PRELOAD_ROUTES 各自的那块及其静态依赖），按发现顺序、去重、不含 main.js。
 *  找不到某个预加载路由的 chunk 就抛错：它要么被改成了静态引用（又回到 main.js 里），要么改了名——都该让构建失败而不是悄悄不预加载 */
export function modulePreloads(meta: { outputs: Record<string, MetaOutput> }, routes: readonly string[] = PRELOAD_ROUTES): string[] {
  const byName = new Map(Object.entries(meta.outputs).filter(([k]) => k.endsWith(".js")).map(([k, o]) => [basename(k), o]));
  const out: string[] = [], seen = new Set<string>(["main.js", FRAMEWORK_ANCHOR]);
  const walk = (name: string) => {
    for (const i of byName.get(name)?.imports || []) {
      if (i.kind === "dynamic-import") continue;
      const n = basename(i.path);
      if (seen.has(n)) continue;
      seen.add(n); out.push(n); walk(n);
    }
  };
  if (!byName.has("main.js")) throw new Error("metafile 里没有 main.js");
  walk("main.js");
  for (const r of routes) {
    const hit = [...byName].find(([, o]) => (o.entryPoint || "").replace(/\\/g, "/").endsWith(`web/src/${r}`));
    if (!hit) throw new Error(`预加载路由 ${r} 没有单独的 chunk（被静态引用进 main.js 了，还是改了名？）`);
    if (!seen.has(hit[0])) { seen.add(hit[0]); out.push(hit[0]); }
    walk(hit[0]);
  }
  return out;
}

/** 把 modulepreload 插到 main.js 那行 <script> 前面。找不到那一行就抛错（index.html 被改了，预加载不能悄悄丢） */
export function injectPreloads(html: string, files: readonly string[], prefix = ""): string {
  const tag = `<script type="module" src="${prefix}/main.js"></script>`;
  if (!html.includes(tag)) throw new Error(`index.html 里找不到 ${tag}`);
  const links = files.map((f) => `<link rel="modulepreload" href="${prefix}/${f}">`).join("\n");
  return html.replace(tag, links ? `${links}\n${tag}` : tag);
}

/** 构建超时：正常一两秒；挂住（打包器卡死、磁盘 IO 卡住）就当失败，不能让发布事务无限等 */
export const WEB_BUILD_TIMEOUT_MS = 120_000;
/** 滚动构建保留近期旧 chunk-*.js：已打开的页面点按需功能（划选分享、弹层、邻近 tab）时旧哈希仍在，不撞 404 */
export const STALE_CHUNK_TTL_MS = 7 * 86_400_000;
export const DEFAULT_MAX_STALE_CHUNKS = 500;
const CHUNK_JS_RE = /^chunk-[a-z0-9]+\.js$/;

export type CommitDistOpts = { retainChunkMs?: number; maxStaleChunks?: number; nowMs?: number };

/** 把暂存目录里的本轮构建产物原子同步进 outdir：
 *  1) 先落新 chunk-*.js，再原子替换 boot.js / main.css / main.js / index.html（切换瞬间无半成品、无白页）；
 *  2) 清理非本轮产物时保留近期旧 chunk-*.js（按 TTL + 上限淘汰），返回本轮产物文件名列表。 */
export function commitStageDir(stageDir: string, outdir: string, opts: CommitDistOpts = {}): string[] {
  mkdirSync(outdir, { recursive: true });
  const nextFiles = readdirSync(stageDir).filter((f) => !f.startsWith(".")).sort();
  const nextSet = new Set(nextFiles);
  const chunksFirst = [...nextFiles.filter((f) => CHUNK_JS_RE.test(f)), ...nextFiles.filter((f) => !CHUNK_JS_RE.test(f))];
  for (const f of chunksFirst) {
    const tmp = join(outdir, `.tmp-${process.pid}-${f}`);
    copyFileSync(join(stageDir, f), tmp);
    renameSync(tmp, join(outdir, f));
  }
  const retainMs = opts.retainChunkMs ?? STALE_CHUNK_TTL_MS;
  const maxStale = opts.maxStaleChunks ?? DEFAULT_MAX_STALE_CHUNKS;
  const now = opts.nowMs ?? Date.now();
  const staleChunks: { name: string; mtimeMs: number }[] = [];
  for (const existing of readdirSync(outdir)) {
    if (nextSet.has(existing)) continue;
    if (CHUNK_JS_RE.test(existing)) {
      try {
        staleChunks.push({ name: existing, mtimeMs: statSync(join(outdir, existing)).mtimeMs });
        continue;
      } catch { /* stat 失败就当普通残留删掉 */ }
    }
    rmSync(join(outdir, existing), { recursive: true, force: true });
  }
  staleChunks.sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name));
  staleChunks.forEach((c, idx) => {
    if (idx >= maxStale || now - c.mtimeMs > retainMs) rmSync(join(outdir, c.name), { force: true });
  });
  return nextFiles;
}

/** root 下 web/ 构建到 outdir（默认 root/web/dist）。失败抛错，带上打包器输出。
 *  异步 spawn + 超时：daemon（applyEvolve）里调用，同步 spawn 会把整个事件循环卡到构建结束。 */
export async function buildWeb(root: string, outdir = join(root, "web", "dist"), opts: { timeoutMs?: number; bunPath?: string } & CommitDistOpts = {}): Promise<string[]> {
  root = resolve(root); outdir = resolve(outdir);
  const entry = join(root, "web", "src", "main.tsx"), framework = join(root, "web", "src", "framework.ts"), boot = join(root, "web", "src", "boot.ts"), html = join(root, "web", "index.html");
  for (const f of [entry, framework, boot, html]) if (!existsSync(f)) throw new Error(`web 源码不全：缺 ${f}`);
  // 先在独立暂存目录里打包完再原子同步到 outdir：构建期间线上 dist 不空窗，构建失败也不破坏已有 dist
  const workDir = mkdtempSync(join(tmpdir(), "ownward-web-build-")), stageDir = join(workDir, "dist"), metaFile = join(workDir, "meta.json");
  mkdirSync(stageDir, { recursive: true });
  // 两次打包共用一个超时预算；每次都是异步 spawn（daemon 的 applyEvolve 里调用，同步 spawn 会把事件循环卡到构建结束）
  const timeoutMs = opts.timeoutMs ?? WEB_BUILD_TIMEOUT_MS, deadline = Date.now() + timeoutMs;
  const run = async (args: string[]) => {
    const proc = Bun.spawn([opts.bunPath || process.execPath, "build", ...args, "--outdir", stageDir, "--target", "browser", "--minify", "--entry-naming", "[name].[ext]", "--asset-naming", "[name].[ext]"],
      { cwd: root, stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { ...process.env, NO_COLOR: "1" } });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; proc.kill("SIGKILL"); }, Math.max(1, deadline - Date.now()));
    // 两路管道都要并发读完，否则输出多时子进程写满缓冲区卡住
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]).finally(() => clearTimeout(timer));
    if (timedOut) throw new Error(`web bun build 超时（${Math.round(timeoutMs / 1000)}s），已终止`);
    if (code !== 0) throw new Error(`web bun build 失败：\n${stderr}${stdout}`.trim());
  };
  try {
    // iife：boot.js 在 <head> 里当 classic script 同步跑（皮肤要在首屏绘制前回放），不能是 ES module
    await run([boot, "--format", "iife"]);
    // metafile 写到 stageDir 外面：它不是产物，release 快照也不该收它
    await run([entry, framework, "--format", "esm", "--splitting", "--chunk-naming", "chunk-[hash].[ext]", `--metafile=${metaFile}`]);
    rmSync(join(stageDir, FRAMEWORK_ANCHOR), { force: true });
    const preloads = modulePreloads(JSON.parse(readFileSync(metaFile, "utf8")));
    writeFileSync(join(stageDir, "index.html"), injectPreloads(readFileSync(html, "utf8"), preloads));
    const missing = WEB_OUTPUTS.filter((f) => !existsSync(join(stageDir, f)));
    if (missing.length) throw new Error(`web 产物缺 ${missing.join(", ")}`);
    return commitStageDir(stageDir, outdir, opts);
  } finally { rmSync(workDir, { recursive: true, force: true }); }
}

/** root 下 web-next/（标准 React 19 新一代跨端统一工作台，挂载于 /next，完整承载 V4 全量侧边栏与业务能力）构建到 outdir。 */
export async function buildWebNext(root: string, outdir = join(root, "web-next", "dist"), opts: { timeoutMs?: number; bunPath?: string } & CommitDistOpts = {}): Promise<string[]> {
  root = resolve(root); outdir = resolve(outdir);
  const entry = join(root, "web-next", "src", "main.tsx"), framework = join(root, "web-next", "src", "framework.ts"), boot = join(root, "web-next", "src", "boot.ts"), html = join(root, "web-next", "index.html");
  const runner = join(root, "scripts", "build-web-next-bundle.ts");
  for (const f of [entry, framework, boot, html, runner]) if (!existsSync(f)) throw new Error(`web-next 源码不全：缺 ${f}`);
  const workDir = mkdtempSync(join(tmpdir(), "ownward-web-next-build-")), stageDir = join(workDir, "dist"), metaFile = join(workDir, "meta.json");
  mkdirSync(stageDir, { recursive: true });
  const timeoutMs = opts.timeoutMs ?? WEB_BUILD_TIMEOUT_MS;
  try {
    const proc = Bun.spawn([opts.bunPath || process.execPath, runner, root, stageDir, metaFile],
      { cwd: root, stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { ...process.env, NO_COLOR: "1" } });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; proc.kill("SIGKILL"); }, Math.max(1, timeoutMs));
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]).finally(() => clearTimeout(timer));
    if (timedOut) throw new Error(`web-next bun build 超时（${Math.round(timeoutMs / 1000)}s），已终止`);
    if (code !== 0) throw new Error(`web-next bun build 失败：\n${stderr}${stdout}`.trim());

    rmSync(join(stageDir, FRAMEWORK_ANCHOR), { force: true });
    const nextManifest = join(root, "web-next", "manifest.webmanifest");
    if (existsSync(nextManifest)) copyFileSync(nextManifest, join(stageDir, "manifest.webmanifest"));
    const preloads = modulePreloads(JSON.parse(readFileSync(metaFile, "utf8")), PRELOAD_ROUTES);
    writeFileSync(join(stageDir, "index.html"), injectPreloads(readFileSync(html, "utf8"), preloads, "/next"));
    const missing = WEB_OUTPUTS.filter((f) => !existsSync(join(stageDir, f)));
    if (missing.length) throw new Error(`web-next 产物缺 ${missing.join(", ")}`);
    return commitStageDir(stageDir, outdir, opts);
  } finally { rmSync(workDir, { recursive: true, force: true }); }
}

if (import.meta.main) {
  const root = resolve(process.argv[2] || fileURLToPath(new URL("..", import.meta.url)));
  const [files, nextFiles] = await Promise.all([
    buildWeb(root),
    existsSync(join(root, "web-next", "src", "main.tsx")) ? buildWebNext(root) : Promise.resolve([]),
  ]);
  for (const f of files) console.log(`${f}\t${statSync(join(root, "web", "dist", f)).size}`);
  for (const f of nextFiles) console.log(`next/${f}\t${statSync(join(root, "web-next", "dist", f)).size}`);
}
