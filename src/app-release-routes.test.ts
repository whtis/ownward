import { createHash } from "crypto";
import { describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { isolatedEnv, prepareRoot } from "../test/daemon-fixture.ts";

const REPO_ROOT = join(import.meta.dir, "..");

describe("Android 更新分发链路（工作流 + 发布脚本 + 服务端路由）", () => {
  test("android-release.yml 在轻量 tag 或默认提交标题下回退提取 CHANGELOG.md 并写入 sha256", () => {
    const releaseYml = readFileSync(join(REPO_ROOT, ".github", "workflows", "android-release.yml"), "utf8");
    const pyMatch = releaseYml.match(/python3 - "\$NAME" "\$CODE" "\$NOTES" "\$APK_SHA" > dist\/android\.json <<'PY'\n([\s\S]*?)\n\s*PY/);
    expect(pyMatch).not.toBeNull();
    const pyScript = pyMatch![1]
      .split("\n")
      .map((line) => line.replace(/^ {10}/, ""))
      .join("\n");

    const work = mkdtempSync(join(tmpdir(), "ownward-android-rel-yml-"));
    try {
      writeFileSync(
        join(work, "CHANGELOG.md"),
        "# Changelog\n\n## [4.3.0] — 2026-12-02\n\n- 新增双源构建号比对与直链回退\n\n## [4.2.1] — 2026-12-01\n\n- 旧说明\n",
      );
      const sha = "c".repeat(64);
      const fallbackProc = Bun.spawnSync(["python3", "-c", pyScript, "4.3.0", "202612021", "release: Ownward 4.3.0", sha], { cwd: work });
      expect(fallbackProc.exitCode, fallbackProc.stderr.toString()).toBe(0);
      expect(JSON.parse(fallbackProc.stdout.toString().trim())).toEqual({
        ok: true,
        versionName: "4.3.0",
        versionCode: 202612021,
        notes: "- 新增双源构建号比对与直链回退",
        sha256: sha,
      });

      const customProc = Bun.spawnSync(["python3", "-c", pyScript, "4.3.0", "202612021", "显式附注 tag 说明", sha], { cwd: work });
      expect(customProc.exitCode, customProc.stderr.toString()).toBe(0);
      expect(JSON.parse(customProc.stdout.toString().trim()).notes).toBe("显式附注 tag 说明");
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  test("pages.yml 监听 android-release 完成事件，并在生成元数据时按最高 versionCode 选包且提取干净说明与 sha256", () => {
    const pagesYml = readFileSync(join(REPO_ROOT, ".github", "workflows", "pages.yml"), "utf8");
    expect(pagesYml).toContain("workflow_run:");
    expect(pagesYml).toContain('"android-release"');
    expect(pagesYml).toContain("types: [completed]");
    expect(pagesYml).toContain("github.repository == 'whtis/ownward'");
    expect(pagesYml).toContain("github.event.workflow_run.conclusion == 'success'");

    const pyMatch = pagesYml.match(/python3 - <<'PY'\n([\s\S]*?)\n\s*PY/);
    expect(pyMatch).not.toBeNull();
    // 剥离 YAML run 块的 10 空格公共缩进
    const pyScript = pyMatch![1]
      .split("\n")
      .map((line) => line.replace(/^ {10}/, ""))
      .join("\n");

    const work = mkdtempSync(join(tmpdir(), "ownward-pages-meta-"));
    try {
      const binDir = join(work, "bin");
      mkdirSync(binDir, { recursive: true });
      mkdirSync(join(work, "site"), { recursive: true });
      writeFileSync(join(work, "site", "android.json"), JSON.stringify({ ok: true, versionName: "4.0.0", versionCode: 202611291 }));

      const expectedSha = "a".repeat(64);
      const fakeGh = join(binDir, "gh");
      writeFileSync(
        fakeGh,
        `#!/usr/bin/env python3
import json, sys
args = sys.argv[1:]
url = args[1] if len(args) > 1 else ""
if url == "repos/whtis/ownward/releases?per_page=50":
  # 故意把旧版 4.1.2 排前面、混入无 APK 的源码 tag 与 draft，验证按 versionCode 降序择优
  print(json.dumps([
    {
      "draft": False,
      "tag_name": "v4.2.1",
      "body": "source release without apk",
      "assets": []
    },
    {
      "draft": True,
      "tag_name": "android-v4.9.9+202612991",
      "body": "draft release",
      "assets": [{"name": "ownward-4.9.9-202612991.apk", "browser_download_url": "https://github.com/whtis/ownward/releases/download/draft/x.apk"}]
    },
    {
      "draft": False,
      "tag_name": "android-v4.1.2+202611303",
      "body": "old body",
      "assets": [{"name": "ownward-4.1.2-202611303.apk", "browser_download_url": "https://github.com/whtis/ownward/releases/download/android-v4.1.2%2B202611303/ownward-4.1.2-202611303.apk"}]
    },
    {
      "draft": False,
      "tag_name": "android-v4.2.1+202612012",
      "body": "## Android 4.2.1\\nraw markdown body",
      "assets": [
        {"name": "ownward-4.2.1-202612012.apk", "browser_download_url": "https://github.com/whtis/ownward/releases/download/android-v4.2.1%2B202612012/ownward-4.2.1-202612012.apk"},
        {"name": "SHA256SUMS", "url": "https://api.github.com/assets/sums"},
        {"name": "android.json", "url": "https://api.github.com/assets/meta"}
      ]
    }
  ]))
elif url == "https://api.github.com/assets/sums":
  print("${expectedSha}  ownward-4.2.1-202612012.apk\\n" + "b" * 64 + "  android.json")
elif url == "https://api.github.com/assets/meta":
  print(json.dumps({"ok": True, "versionName": "4.2.1", "versionCode": 202612012, "notes": "掌柜卡片主页与自动已读修复"}))
else:
  sys.exit(2)
`,
      );
      chmodSync(fakeGh, 0o755);

      const proc = Bun.spawnSync(["python3", "-c", pyScript], {
        cwd: work,
        env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` },
      });
      expect(proc.exitCode, proc.stderr.toString()).toBe(0);

      const generated = JSON.parse(readFileSync(join(work, "site", "android.json"), "utf8"));
      expect(generated).toEqual({
        ok: true,
        versionName: "4.2.1",
        versionCode: 202612012,
        notes: "掌柜卡片主页与自动已读修复",
        downloadUrl: "https://github.com/whtis/ownward/releases/download/android-v4.2.1%2B202612012/ownward-4.2.1-202612012.apk",
        sha256: expectedSha,
      });
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  test("scripts/android-release.sh --from-github 默认选最高 versionCode，校验并写入 sha256 与落盘 APK", () => {
    const work = mkdtempSync(join(tmpdir(), "ownward-android-release-sh-"));
    try {
      mkdirSync(join(work, "scripts"), { recursive: true });
      mkdirSync(join(work, "bin"), { recursive: true });
      copyFileSync(join(REPO_ROOT, "scripts", "android-release.sh"), join(work, "scripts", "android-release.sh"));
      chmodSync(join(work, "scripts", "android-release.sh"), 0o755);

      const apkBytes = Buffer.from("PK\x03\x04fake-signed-ownward-apk-payload");
      const apkSha = createHash("sha256").update(apkBytes).digest("hex");
      const metaRaw = JSON.stringify({ ok: true, versionName: "4.2.1", versionCode: 202612012, notes: "原始说明" });
      const metaSha = createHash("sha256").update(metaRaw).digest("hex");

      const fakeAssets = join(work, "fake-assets");
      mkdirSync(fakeAssets, { recursive: true });
      writeFileSync(join(fakeAssets, "ownward-4.2.1-202612012.apk"), apkBytes);
      writeFileSync(join(fakeAssets, "android.json"), metaRaw);
      writeFileSync(
        join(fakeAssets, "SHA256SUMS"),
        `${apkSha}  ownward-4.2.1-202612012.apk\n${metaSha}  android.json\n`,
      );

      // 模拟 gh（无 jq 依赖，仅响应脚本里用到的 api --jq 与 release download）
      const fakeGh = join(work, "bin", "gh");
      writeFileSync(
        fakeGh,
        `#!/usr/bin/env bash
set -euo pipefail
if [ "\${1:-}" = "api" ]; then
  if command -v jq >/dev/null 2>&1 && [ "\${3:-}" = "--jq" ]; then
    printf '%s' '[{"draft":false,"tag_name":"android-v4.1.2+202611303","assets":[{"name":"ownward-4.1.2-202611303.apk"}]},{"draft":false,"tag_name":"android-v4.2.1+202612012","assets":[{"name":"ownward-4.2.1-202612012.apk"}]},{"draft":false,"tag_name":"android-v4.3.0+202612021","assets":[]}]' | jq -r "\$4"
  else
    echo "android-v4.2.1+202612012"
  fi
  exit 0
fi
if [ "\${1:-}" = "release" ] && [ "\${2:-}" = "download" ]; then
  TAG="\$3"
  [ "\$TAG" = "android-v4.2.1+202612012" ] || { echo "unexpected tag: \$TAG" >&2; exit 2; }
  DEST=""
  shift 3
  while [ \$# -gt 0 ]; do
    case "\$1" in
      -D) DEST="\$2"; shift 2;;
      -R|-p) shift 2;;
      *) shift;;
    esac
  done
  cp "${fakeAssets}"/* "\$DEST/"
  exit 0
fi
exit 2
`,
      );
      chmodSync(fakeGh, 0o755);

      const proc = Bun.spawnSync(
        ["bash", join(work, "scripts", "android-release.sh"), "--from-github", "", "覆盖后的中文说明"],
        { cwd: work, env: { ...process.env, PATH: `${join(work, "bin")}:${process.env.PATH}` } },
      );
      expect(proc.exitCode, proc.stderr.toString()).toBe(0);

      expect(existsSync(join(work, "data", "app", "ownward.apk"))).toBe(true);
      expect(readFileSync(join(work, "data", "app", "ownward.apk"))).toEqual(apkBytes);
      const publishedJson = JSON.parse(readFileSync(join(work, "data", "app", "android.json"), "utf8"));
      expect(publishedJson).toEqual({
        ok: true,
        versionName: "4.2.1",
        versionCode: 202612012,
        notes: "覆盖后的中文说明",
        sha256: apkSha,
      });
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  test("server.ts 的 /api/app/android、/api/app/ios 带 no-cache，且 /app/ownward.apk 同时支持 GET 与 HEAD", () => {
    const dataRoot = mkdtempSync(join(tmpdir(), "ownward-app-routes-"));
    try {
      const script = `
        import { mkdirSync, writeFileSync } from "fs";
        import { join } from "path";
        import { cfg } from ${JSON.stringify(join(REPO_ROOT, "src", "util.ts"))};
        cfg.verticals = { ...(cfg.verticals || {}), dev: { enabled: false }, strategy: { enabled: false }, externalPaths: [] };
        const { startServer } = await import(${JSON.stringify(join(REPO_ROOT, "src", "server.ts"))});
        const server = startServer({ port: 0 });
        const base = "http://127.0.0.1:" + server.port;
        try {
          const missJson = await fetch(base + "/api/app/android");
          const missApk = await fetch(base + "/app/ownward.apk", { method: "HEAD" });
          const appDir = join(process.env.OWNWARD_DATA_ROOT, "app");
          mkdirSync(appDir, { recursive: true });
          writeFileSync(join(appDir, "android.json"), JSON.stringify({ ok: true, versionName: "4.2.1", versionCode: 202612012 }));
          writeFileSync(join(appDir, "ios.json"), JSON.stringify({ ok: true, versionName: "4.2.1", versionCode: 202612012 }));
          writeFileSync(join(appDir, "ownward.apk"), "0123456789abcdef");

          const hitAndroid = await fetch(base + "/api/app/android");
          const hitIos = await fetch(base + "/api/app/ios");
          const headApk = await fetch(base + "/app/ownward.apk", { method: "HEAD" });
          const getApk = await fetch(base + "/app/ownward.apk");

          console.log(JSON.stringify({
            missJson: missJson.status,
            missApk: missApk.status,
            androidStatus: hitAndroid.status,
            androidCache: hitAndroid.headers.get("cache-control"),
            androidBody: await hitAndroid.json(),
            iosCache: hitIos.headers.get("cache-control"),
            headStatus: headApk.status,
            headLen: headApk.headers.get("content-length"),
            headType: headApk.headers.get("content-type"),
            headBody: await headApk.text(),
            getStatus: getApk.status,
            getBody: await getApk.text(),
          }));
        } finally {
          server.stop(true);
        }
        process.exit(0);
      `;
      const dirs = prepareRoot(dataRoot);
      const proc = Bun.spawnSync([process.execPath, "-e", script], {
        cwd: REPO_ROOT,
        env: isolatedEnv(dirs),
      });
      expect(proc.exitCode, proc.stderr.toString()).toBe(0);
      const lastLine = proc.stdout.toString().trim().split("\n").pop() ?? "";
      const out = JSON.parse(lastLine);
      expect(out.missJson).toBe(404);
      expect(out.missApk).toBe(404);
      expect(out.androidStatus).toBe(200);
      expect(out.androidCache).toBe("no-cache");
      expect(out.androidBody.versionCode).toBe(202612012);
      expect(out.iosCache).toBe("no-cache");
      expect(out.headStatus).toBe(200);
      expect(out.headLen).toBe("16");
      expect(out.headType).toBe("application/vnd.android.package-archive");
      expect(out.headBody).toBe("");
      expect(out.getStatus).toBe(200);
      expect(out.getBody).toBe("0123456789abcdef");
    } finally {
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });
});

describe("macOS 桌面端更新分发链路（工作流 + Pages 元数据 + 服务端 /api/app/macos）", () => {
  test("macos-release.yml 生成 macos.json 并在默认 tag 说明时回退提取 CHANGELOG.md", () => {
    const yml = readFileSync(join(REPO_ROOT, ".github", "workflows", "macos-release.yml"), "utf8");
    const pyMatch = yml.match(/python3 - "\$NAME" "\$BUILD" "\$ARCH" "\$NOTES" "\$DMG_SHA" > dist\/macos\.json <<'MACOS_META_PY'\n([\s\S]*?)\n\s*MACOS_META_PY/);
    expect(pyMatch).not.toBeNull();
    const pyScript = pyMatch![1]
      .split("\n")
      .map((line) => line.replace(/^ {10}/, ""))
      .join("\n");

    const work = mkdtempSync(join(tmpdir(), "ownward-macos-rel-yml-"));
    try {
      writeFileSync(
        join(work, "CHANGELOG.md"),
        "# Changelog\n\n## [4.5.0] — 2026-12-03\n\n- 新增桌面端检查更新与一键外发\n\n## [4.4.0] — 2026-12-02\n\n- 旧说明\n",
      );
      const sha = "d".repeat(64);
      const proc = Bun.spawnSync(["python3", "-c", pyScript, "4.5.0", "202612031", "arm64", "Ownward 4.5.0", sha], { cwd: work });
      expect(proc.exitCode, proc.stderr.toString()).toBe(0);
      expect(JSON.parse(proc.stdout.toString().trim())).toEqual({
        ok: true,
        versionName: "4.5.0",
        build: 202612031,
        arch: "arm64",
        minMacOS: "14.0",
        notes: "- 新增桌面端检查更新与一键外发",
        sha256: sha,
      });
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  test("pages.yml 监听 macos-release 完成事件，按 build 择优生成 site/macos.json 并兼容无 macos.json 的旧版 Release", () => {
    const pagesYml = readFileSync(join(REPO_ROOT, ".github", "workflows", "pages.yml"), "utf8");
    expect(pagesYml).toContain('workflows: ["android-release", "macos-release"]');

    const pyMatch = pagesYml.match(/python3 - <<'MACOS_PY'\n([\s\S]*?)\n\s*MACOS_PY/);
    expect(pyMatch).not.toBeNull();
    const pyScript = pyMatch![1]
      .split("\n")
      .map((line) => line.replace(/^ {10}/, ""))
      .join("\n");

    const work = mkdtempSync(join(tmpdir(), "ownward-pages-macos-"));
    try {
      const binDir = join(work, "bin");
      mkdirSync(binDir, { recursive: true });
      mkdirSync(join(work, "site"), { recursive: true });
      const shaNew = "e".repeat(64);
      const shaOld = "f".repeat(64);
      const fakeGh = join(binDir, "gh");
      writeFileSync(
        fakeGh,
        `#!/usr/bin/env python3
import json, sys
args = sys.argv[1:]
url = args[1] if len(args) > 1 else ""
if url == "repos/whtis/ownward/releases?per_page=50":
  print(json.dumps([
    {
      "draft": False, "prerelease": True, "tag_name": "v4.9.0-beta.1", "published_at": "2026-12-09T00:00:00Z",
      "assets": [{"name": "Ownward-macOS-arm64.dmg", "browser_download_url": "https://github.com/whtis/ownward/releases/download/v4.9.0-beta.1/Ownward-macOS-arm64.dmg"}]
    },
    {
      "draft": False, "prerelease": False, "tag_name": "android-v4.4.0+202612022", "published_at": "2026-12-02T10:20:00Z",
      "assets": []
    },
    {
      "draft": False, "prerelease": False, "tag_name": "v4.4.0", "published_at": "2026-12-02T10:18:00Z",
      "html_url": "https://github.com/whtis/ownward/releases/tag/v4.4.0",
      "body": "Legacy 4.4.0 notes",
      "assets": [
        {"name": "Ownward-macOS-arm64.dmg", "browser_download_url": "https://github.com/whtis/ownward/releases/download/v4.4.0/Ownward-macOS-arm64.dmg"},
        {"name": "Ownward-macOS-arm64.dmg.sha256", "url": "https://api.github.com/assets/sha-old"}
      ]
    },
    {
      "draft": False, "prerelease": False, "tag_name": "v4.5.0", "published_at": "2026-12-03T11:00:00Z",
      "html_url": "https://github.com/whtis/ownward/releases/tag/v4.5.0",
      "body": "raw body",
      "assets": [
        {"name": "Ownward-macOS-arm64.dmg", "browser_download_url": "https://github.com/whtis/ownward/releases/download/v4.5.0/Ownward-macOS-arm64.dmg"},
        {"name": "macos.json", "url": "https://api.github.com/assets/macos-meta"}
      ]
    }
  ]))
elif url == "https://api.github.com/assets/sha-old":
  print("${shaOld}  Ownward-macOS-arm64.dmg")
elif url == "https://api.github.com/assets/macos-meta":
  print(json.dumps({"ok": True, "versionName": "4.5.0", "build": 202612031, "arch": "arm64", "minMacOS": "14.0", "notes": "桌面端检查更新上线", "sha256": "${shaNew}"}))
else:
  sys.exit(2)
`,
      );
      chmodSync(fakeGh, 0o755);

      const proc = Bun.spawnSync(["python3", "-c", pyScript], {
        cwd: work,
        env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` },
      });
      expect(proc.exitCode, proc.stderr.toString()).toBe(0);
      const generated = JSON.parse(readFileSync(join(work, "site", "macos.json"), "utf8"));
      expect(generated).toEqual({
        ok: true,
        versionName: "4.5.0",
        build: 202612031,
        arch: "arm64",
        minMacOS: "14.0",
        notes: "桌面端检查更新上线",
        downloadUrl: "https://github.com/whtis/ownward/releases/download/v4.5.0/Ownward-macOS-arm64.dmg",
        releaseUrl: "https://github.com/whtis/ownward/releases/tag/v4.5.0",
        sha256: shaNew,
      });
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  test("parseMacosReleaseMeta 拦截非法下载域，且 /api/app/macos 代理校验远端 feed 并带 no-cache", async () => {
    const { parseMacosReleaseMeta } = await import("./server.ts");
    expect(parseMacosReleaseMeta({
      ok: true,
      versionName: "4.5.0",
      build: 202612031,
      downloadUrl: "https://evil.example.com/Ownward.dmg",
    })).toBeNull();
    expect(parseMacosReleaseMeta({
      ok: true,
      versionName: "4.5.0",
      build: 202612031,
      downloadUrl: "https://github.com/whtis/ownward/releases/download/v4.5.0/Ownward-macOS-arm64.dmg",
      sha256: "ABCDEF",
    })).toMatchObject({
      ok: true,
      versionName: "4.5.0",
      build: 202612031,
      sha256: "abcdef",
    });

    const dataRoot = mkdtempSync(join(tmpdir(), "ownward-macos-route-"));
    try {
      const script = `
        const feed = Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          fetch(req) {
            const p = new URL(req.url).pathname;
            if (p === "/macos.json") {
              return Response.json({
                ok: true,
                versionName: "4.5.0",
                build: 202612031,
                notes: "远端桌面版说明",
                downloadUrl: "https://github.com/whtis/ownward/releases/download/v4.5.0/Ownward-macOS-arm64.dmg",
                sha256: "${"a".repeat(64)}",
              });
            }
            return new Response("not found", { status: 404 });
          },
        });
        process.env.OWNWARD_MACOS_UPDATE_URL = "http://127.0.0.1:" + feed.port + "/macos.json";
        const { cfg } = await import(${JSON.stringify(join(REPO_ROOT, "src", "util.ts"))});
        cfg.verticals = { ...(cfg.verticals || {}), dev: { enabled: false }, strategy: { enabled: false }, externalPaths: [] };
        const { startServer } = await import(${JSON.stringify(join(REPO_ROOT, "src", "server.ts"))});
        const server = startServer({ port: 0 });
        try {
          const res = await fetch("http://127.0.0.1:" + server.port + "/api/app/macos?remote=1");
          console.log(JSON.stringify({
            status: res.status,
            cache: res.headers.get("cache-control"),
            body: await res.json(),
          }));
        } finally {
          server.stop(true);
          feed.stop(true);
        }
        process.exit(0);
      `;
      const dirs = prepareRoot(dataRoot);
      const proc = Bun.spawnSync([process.execPath, "-e", script], {
        cwd: REPO_ROOT,
        env: isolatedEnv(dirs),
      });
      expect(proc.exitCode, proc.stderr.toString()).toBe(0);
      const out = JSON.parse(proc.stdout.toString().trim().split("\n").pop() ?? "");
      expect(out.status).toBe(200);
      expect(out.cache).toBe("no-cache");
      expect(out.body).toMatchObject({
        ok: true,
        versionName: "4.5.0",
        build: 202612031,
        notes: "远端桌面版说明",
      });
    } finally {
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });
});
