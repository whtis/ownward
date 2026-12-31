// 跨平台验证门（Windows 10/11 & CI `windows-2022` 等价于 `./verify.sh` 6 步门禁）：
// 1. TS 语法与打包检查 -> 2. 根与 Web `tsc --noEmit` -> 3. 跨平台单测集 -> 4. Web 构建体积预算 -> 5. daemon 空目录冷启动 -> 6. 核心 API 与静态路由探活。
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "fs";
import { homedir, tmpdir } from "os";
import { join, resolve } from "path";
import { gzipSync } from "zlib";

const ROOT = resolve(import.meta.dir, "..");
const canonicalTmpDir = (() => {
  try {
    return typeof realpathSync.native === "function" ? realpathSync.native(tmpdir()) : tmpdir();
  } catch {
    return tmpdir();
  }
})();
const verifyDataRoot = mkdtempSync(join(canonicalTmpDir, "ownward-win-verify-data-"));
const verifyTmp = mkdtempSync(join(canonicalTmpDir, "ownward-win-verify-tmp-"));

let failed = false;
const step = (title: string) => console.log(`\n== ${title}`);
const ok = (msg: string) => console.log(`   ✅ ${msg}`);
const bad = (msg: string) => {
  console.error(`   ❌ ${msg}`);
  failed = true;
};

const cleanEnv = (): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v !== "string") continue;
    if (
      [
        "OWNWARD_SOURCE_ROOT",
        "OWNWARD_CONFIG_ROOT",
        "OWNWARD_BUILD_IDENTITY",
        "OWNWARD_RELEASE_ROOT",
        "OWNWARD_RUNNER_BUILD_IDENTITY",
        "OWNWARD_V4_OVERLAY",
        "OWNWARD_COMPAT_V3",
      ].includes(k)
    ) {
      continue;
    }
    out[k] = v;
  }
  if (process.platform === "win32") {
    out.TEMP = canonicalTmpDir;
    out.TMP = canonicalTmpDir;
    out.HOME = out.HOME || homedir();
  }
  out.OWNWARD_DATA_ROOT = verifyDataRoot;
  out.OWNWARD_PLUGINS_ROOT = join(verifyDataRoot, "plugins");
  return out;
};

const POSIX_ONLY_TESTS = new Set([
  "src/agy-catalog.test.ts",
  "src/app-release-routes.test.ts",
  "src/cli-catalog.test.ts",
  "src/codex-catalog.test.ts",
  "src/cutover-backup-guard.test.ts",
  "src/delivery-actions.test.ts",
  "src/deploy-helper.test.ts",
  "src/export-public.test.ts",
  "src/install-readiness.test.ts",
  "src/install-runner.test.ts",
  "src/llm.test.ts",
  "src/release-snapshot.test.ts",
  "src/release-train.test.ts",
  "src/runner/install-runner.test.ts",
  "src/runner/launchd.test.ts",
  "src/schedules.test.ts",
  "src/stage-config.test.ts",
]);

function collectTests(): { serverTests: string[]; webDomTests: string[]; webNextDomTests: string[] } {
  const git = Bun.spawnSync(
    [
      "git",
      "ls-files",
      "-zco",
      "--exclude-standard",
      "--",
      "src/**/*.test.ts",
      "src/*.test.ts",
      "scripts/*.test.ts",
      "web/src/**/*.test.ts",
      "web/src/*.test.ts",
      "web/src/**/*.test.tsx",
      "web/src/*.test.tsx",
      "web-next/src/**/*.test.ts",
      "web-next/src/*.test.ts",
      "web-next/src/**/*.test.tsx",
      "web-next/src/*.test.tsx",
    ],
    { cwd: ROOT, stdout: "pipe", stderr: "ignore" },
  );
  const raw = new TextDecoder().decode(git.stdout);
  const serverTests: string[] = [];
  const webDomTests: string[] = [];
  const webNextDomTests: string[] = [];
  for (const rel of raw.split("\0").filter(Boolean)) {
    const posixRel = rel.replace(/\\/g, "/");
    if (process.platform === "win32" && POSIX_ONLY_TESTS.has(posixRel)) continue;
    const abs = join(ROOT, rel);
    if (!existsSync(abs)) continue;
    if (/^web\/.*dom-smoke\.test\.ts$|^web\/.*\.test\.tsx$/.test(posixRel)) {
      webDomTests.push(abs);
    } else if (/^web-next\/.*dom-smoke\.test\.ts$|^web-next\/.*\.test\.tsx$/.test(posixRel)) {
      webNextDomTests.push(abs);
    } else {
      serverTests.push(abs);
    }
  }
  return { serverTests, webDomTests, webNextDomTests };
}

async function main() {
  const env = cleanEnv();
  const bunBin = process.execPath;
  const tscJs = join(ROOT, "node_modules", "typescript", "bin", "tsc");

  try {
    if (!existsSync(tscJs) || !existsSync(join(ROOT, "node_modules", "@preact", "signals-react", "package.json"))) {
      Bun.spawnSync([bunBin, "install"], { cwd: ROOT, env, stdout: "ignore", stderr: "ignore" });
    }
    step("1/6 TS 语法与打包检查");
    const buildDir = join(verifyTmp, "build");
    const buildRes = Bun.spawnSync(
      [bunBin, "build", "src/daemon.ts", "src/cli.ts", "src/runner/entry.ts", "src/runner/health.ts", "--target", "bun", "--outdir", buildDir],
      { cwd: ROOT, env, stdout: "pipe", stderr: "pipe" },
    );
    if (buildRes.exitCode === 0) ok("bun build");
    else {
      console.error(new TextDecoder().decode(buildRes.stderr).slice(-800));
      bad("bun build 失败");
    }

    step("2/6 TS 类型检查（根与 Web tsconfig）");
    const rootTsc = Bun.spawnSync([bunBin, tscJs, "--noEmit"], { cwd: ROOT, env, stdout: "pipe", stderr: "pipe" });
    if (rootTsc.exitCode === 0) ok("tsc --noEmit (root)");
    else {
      console.error(new TextDecoder().decode(rootTsc.stdout).split("\n").slice(0, 20).join("\n"));
      bad("根 tsconfig 类型检查失败");
    }
    const webTsc = Bun.spawnSync([bunBin, tscJs, "-p", "web/tsconfig.json", "--noEmit"], { cwd: ROOT, env, stdout: "pipe", stderr: "pipe" });
    if (webTsc.exitCode === 0) ok("tsc -p web/tsconfig.json --noEmit");
    else {
      console.error(new TextDecoder().decode(webTsc.stdout).split("\n").slice(0, 20).join("\n"));
      bad("web tsconfig 类型检查失败");
    }
    const webNextTsc = Bun.spawnSync([bunBin, tscJs, "-p", "web-next/tsconfig.json", "--noEmit"], { cwd: ROOT, env, stdout: "pipe", stderr: "pipe" });
    if (webNextTsc.exitCode === 0) ok("tsc -p web-next/tsconfig.json --noEmit");
    else {
      console.error(new TextDecoder().decode(webNextTsc.stdout).split("\n").slice(0, 20).join("\n"));
      bad("web-next tsconfig 类型检查失败");
    }

    step("3/6 单元测试（跨平台服务端 + Web 单测与 DOM 冒烟）");
    const { serverTests, webDomTests, webNextDomTests } = collectTests();
    if (!serverTests.length) {
      bad("未找到服务端测试文件");
    } else {
      const srv = Bun.spawnSync([bunBin, "test", "--timeout", "30000", ...serverTests], {
        cwd: ROOT,
        env,
        stdout: "pipe",
        stderr: "pipe",
      });
      if (srv.exitCode !== 0) {
        const stderrText = new TextDecoder().decode(srv.stderr);
        const onlyFails = stderrText.split("\n").filter((l) => l.includes("(fail)"));
        const errLines = stderrText.split("\n").filter((l) => /(?:error:|::error |Error:)/.test(l));
        console.error("=== FAILING TESTS ===");
        console.error(onlyFails.join("\n"));
        console.error("=== ERROR DETAILS (first 120) ===");
        console.error(errLines.slice(0, 120).join("\n"));
        console.error(stderrText.slice(-3000));
        bad("服务端/纯逻辑单测失败");
      } else {
        let domOk = true;
        for (const domTest of webDomTests) {
          const dom = Bun.spawnSync([bunBin, "test", "--timeout", "30000", domTest], {
            cwd: join(ROOT, "web"),
            env,
            stdout: "pipe",
            stderr: "pipe",
          });
          if (dom.exitCode !== 0) {
            console.error(`DOM test failed: ${domTest}\n${new TextDecoder().decode(dom.stderr).slice(-1200)}`);
            domOk = false;
            break;
          }
        }
        for (const domTest of webNextDomTests) {
          if (!domOk) break;
          const dom = Bun.spawnSync([bunBin, "test", "--timeout", "30000", domTest], {
            cwd: join(ROOT, "web-next"),
            env,
            stdout: "pipe",
            stderr: "pipe",
          });
          if (dom.exitCode !== 0) {
            console.error(`web-next DOM test failed: ${domTest}\n${new TextDecoder().decode(dom.stderr).slice(-1200)}`);
            domOk = false;
            break;
          }
        }
        if (domOk) ok(`bun test (${serverTests.length} files + ${webDomTests.length + webNextDomTests.length} DOM suites)`);
        else bad("Web DOM 冒烟单测失败");
      }
    }

    step("4/6 Web 前端构建与首屏体积预算");
    const webBuild = Bun.spawnSync([bunBin, "scripts/build-web.ts"], { cwd: ROOT, env, stdout: "pipe", stderr: "pipe" });
    if (webBuild.exitCode !== 0) {
      console.error(new TextDecoder().decode(webBuild.stderr).slice(-800));
      bad("scripts/build-web.ts 失败");
    } else {
      const mainJs = readFileSync(join(ROOT, "web", "dist", "main.js"));
      const mainGz = gzipSync(mainJs);
      if (mainJs.byteLength < 81920 && mainGz.byteLength < 30720) {
        ok(`web build (main.js ${mainJs.byteLength} B, gzip ${mainGz.byteLength} B)`);
      } else {
        bad(`web main.js 超过预算 (${mainJs.byteLength} B / gzip ${mainGz.byteLength} B)`);
      }
      const cssChunks = readdirSync(join(ROOT, "web", "dist")).filter((f) => /^chunk-.*\.css$/.test(f));
      if (cssChunks.length === 0) ok("dist 无 chunk-*.css");
      else bad(`dist 存在 ${cssChunks.length} 个 chunk-*.css`);
    }

    step("5/6 daemon 空目录冷启动与核心路由探活");
    const port = 45200 + Math.floor(Math.random() * 1500);
    const bootStart = Date.now();
    const daemon = Bun.spawn([bunBin, "src/daemon.ts"], {
      cwd: ROOT,
      env: { ...env, OWNWARD_TEST: "1", OWNWARD_TEST_PORT: String(port) },
      stdout: "ignore",
      stderr: "pipe",
    });

    try {
      let booted = false;
      for (let i = 0; i < 50; i++) {
        try {
          const r = await fetch(`http://127.0.0.1:${port}/api/state`);
          if (r.ok) {
            const body = (await r.json()) as { pid?: number };
            if (body.pid === daemon.pid) {
              booted = true;
              break;
            }
          }
        } catch {}
        await Bun.sleep(100);
      }
      const bootMs = Date.now() - bootStart;
      const budgetMs = process.platform === "win32" ? 5000 : 3000;
      if (booted && bootMs <= budgetMs) {
        ok(`daemon 冷启动探活通过 (pid=${daemon.pid}, ${bootMs}ms <= ${budgetMs}ms)`);
      } else {
        bad(`daemon 冷启动失败或超时 (booted=${booted}, ${bootMs}ms)`);
      }

      if (booted) {
        step("6/6 核心 API 与静态壳探活");
        for (const ep of ["api/feed?limit=1", "api/tasks", "api/config", "api/skills", "api/vault/list", "style.css", "main.js"]) {
          const r = await fetch(`http://127.0.0.1:${port}/${ep}`);
          if (r.ok) ok(ep);
          else bad(`${ep} -> HTTP ${r.status}`);
        }
        const shellHtml = await (await fetch(`http://127.0.0.1:${port}/`)).text();
        if (shellHtml.includes('src="/main.js"')) ok("/ 返回前端壳");
        else bad("/ 未返回前端壳");
        const nextHtml = await (await fetch(`http://127.0.0.1:${port}/next`)).text();
        if (nextHtml.includes('src="/next/main.js"')) ok("/next 返回 React 统一工作台壳");
        else bad("/next 未返回 React 统一工作台壳");
      }
    } finally {
      try { daemon.kill(); } catch {}
      await daemon.exited.catch(() => -1);
    }
  } finally {
    mkdirSync(verifyTmp, { recursive: true });
    rmSync(verifyDataRoot, { recursive: true, force: true });
    rmSync(verifyTmp, { recursive: true, force: true });
  }

  console.log("");
  if (!failed) {
    console.log("VERIFY-WINDOWS: PASS");
    process.exit(0);
  }
  console.error("VERIFY-WINDOWS: FAIL");
  process.exit(1);
}

void main();
