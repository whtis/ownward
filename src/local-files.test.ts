import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  attachmentContentDisposition,
  LOCAL_FILE_PREVIEW_MAX_BYTES,
  parseLocalFileInput,
  resolveAllowedLocalRoots,
  resolveLocalFile,
  routeLocalFiles,
  type LocalFileResolveOptions,
  type LocalFilesRouteContext,
} from "./local-files.ts";
import { isHumanOnlyRoute } from "./server.ts";

const sandbox = mkdtempSync(join(tmpdir(), "ownward-local-files-test-"));
const fakeHome = join(sandbox, "home");
const workspace = join(fakeHome, "workspace", "demo");
const brainDir = join(fakeHome, ".gemini", "antigravity-cli", "brain", "conv-1");
const fakeData = join(sandbox, "ownward-data");
const fakeConfig = join(sandbox, "ownward-config");
const fakeSource = join(sandbox, "ownward-source");
const outsideDir = join(sandbox, "outside");

mkdirSync(workspace, { recursive: true });
mkdirSync(join(workspace, ".git"), { recursive: true });
mkdirSync(join(workspace, ".ssh"), { recursive: true });
mkdirSync(brainDir, { recursive: true });
mkdirSync(join(fakeData, "uploads", "t1"), { recursive: true });
mkdirSync(join(fakeData, "secrets"), { recursive: true });
mkdirSync(fakeConfig, { recursive: true });
mkdirSync(join(fakeSource, "prompts"), { recursive: true });
mkdirSync(outsideDir, { recursive: true });

// 合法测试文件
const mdFile = join(workspace, "报告 终稿.md");
writeFileSync(mdFile, "# 标题\n\n第 3 行\n第 4 行\n");
const jsonFile = join(brainDir, "metrics.json");
writeFileSync(jsonFile, JSON.stringify({ count: 3, ok: true }));
const archiveFile = join(workspace, "产出包-v1.tar.gz");
writeFileSync(archiveFile, Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x00, 0x01, 0x02]));
const pngFile = join(brainDir, "shot.png");
writeFileSync(pngFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]));
const svgFile = join(workspace, "diagram.svg");
writeFileSync(svgFile, `<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`);
const bigTxtFile = join(workspace, "big.log");
writeFileSync(bigTxtFile, "a".repeat(LOCAL_FILE_PREVIEW_MAX_BYTES + 2048));
const disguisedBinary = join(workspace, "weird.txt");
writeFileSync(disguisedBinary, Buffer.from([0x68, 0x69, 0x00, 0x01, 0x02]));
const cmdFile = join(workspace, "安装到手机.command");
const cmdSource = "#!/bin/sh\necho hi\n";
writeFileSync(cmdFile, cmdSource, { mode: 0o700 });
const execBin = join(workspace, "toolbin");
writeFileSync(execBin, Buffer.from([0x7f, 0x45, 0x4c, 0x46]));
chmodSync(execBin, 0o755);
const envExample = join(workspace, ".env.example");
writeFileSync(envExample, "PORT=4517\n");
const uploadFile = join(fakeData, "uploads", "t1", "spec.txt");
writeFileSync(uploadFile, "hello upload");

// 敏感与越界测试文件
const envFile = join(workspace, ".env");
writeFileSync(envFile, "SECRET=123\n");
const envLocalFile = join(workspace, ".env.local");
writeFileSync(envLocalFile, "API_KEY=abc\n");
const sshKeyInWs = join(workspace, ".ssh", "id_rsa");
writeFileSync(sshKeyInWs, "PRIVATE KEY");
const pemFile = join(workspace, "server.pem");
writeFileSync(pemFile, "-----BEGIN PRIVATE KEY-----");
const npmrcFile = join(workspace, ".npmrc");
writeFileSync(npmrcFile, "//registry.npmjs.org/:_authToken=secret");
const gitConfigFile = join(workspace, ".git", "config");
writeFileSync(gitConfigFile, "[core]\n");
const secretTokenFile = join(fakeData, "secrets", "api-token.txt");
writeFileSync(secretTokenFile, "tok_secret");
const ownwardConfig = join(fakeConfig, "config.json");
writeFileSync(ownwardConfig, "{}");
const outsideFile = join(outsideDir, "secret.txt");
writeFileSync(outsideFile, "outside");

// 符号链接逃逸测试
const escapeLink = join(workspace, "link-outside.txt");
symlinkSync(outsideFile, escapeLink);
const envLink = join(workspace, "readme-link.md");
symlinkSync(envFile, envLink);

const baseResolveOpts: LocalFileResolveOptions = {
  allowedRoots: [workspace, brainDir, join(fakeData, "uploads")],
  homeDir: fakeHome,
  dataRoot: fakeData,
  configRoot: fakeConfig,
  sourceRoot: fakeSource,
  isLocal: true,
};

afterAll(() => {
  rmSync(sandbox, { recursive: true, force: true });
});

describe("parseLocalFileInput", () => {
  test("解析 file:///、file://localhost/、中文编码、行号锚点与 ~ 路径", () => {
    const a = parseLocalFileInput(`file://${encodeURI(mdFile)}#L3-L4`, fakeHome);
    expect(a).toEqual({ ok: true, parsed: { path: mdFile, lineStart: 3, lineEnd: 4 } });

    const jsonPathUri = encodeURI(jsonFile.replace(/\\/g, "/"));
    const b = parseLocalFileInput(`file://localhost${jsonPathUri.startsWith("/") ? "" : "/"}${jsonPathUri}#L12`, fakeHome);
    expect(b).toEqual({ ok: true, parsed: { path: jsonFile, lineStart: 12, lineEnd: 12 } });

    const c = parseLocalFileInput("~/workspace/demo/a.md#L5", fakeHome);
    expect(c).toEqual({ ok: true, parsed: { path: join(fakeHome, "workspace", "demo", "a.md"), lineStart: 5, lineEnd: 5 } });
  });

  test("拒绝远程主机 file://、相对路径、控制字符与非法编码", () => {
    expect(parseLocalFileInput("file://evil.example/share/a.txt").ok).toBe(false);
    expect(parseLocalFileInput("relative/path.md").ok).toBe(false);
    expect(parseLocalFileInput("../etc/passwd").ok).toBe(false);
    expect(parseLocalFileInput("/tmp/a\0b.txt").ok).toBe(false);
    expect(parseLocalFileInput("file:///tmp/%00evil.txt").ok).toBe(false);
    expect(parseLocalFileInput("file:///tmp/%E0%A4%A").ok).toBe(false);
  });
});

describe("resolveAllowedLocalRoots & resolveLocalFile 安全边界", () => {
  test("绝不把 /、$HOME 或 DATA 根列入允许目录白名单", () => {
    const roots = resolveAllowedLocalRoots({
      allowedRoots: ["/", fakeHome, fakeData, workspace, join(fakeData, "uploads")],
      homeDir: fakeHome,
      dataRoot: fakeData,
    });
    expect(roots).not.toContain("/");
    expect(roots).not.toContain(realpathSync(fakeHome));
    expect(roots).not.toContain(realpathSync(fakeData));
    expect(roots).toContain(realpathSync(workspace));
    expect(roots).toContain(realpathSync(join(fakeData, "uploads")));
  });

  test("允许白名单内的正常文件并正确分类（md/json/tar.gz/png/uploads/.env.example）", () => {
    const rMd = resolveLocalFile(`file://${encodeURI(mdFile)}#L2-L3`, baseResolveOpts);
    expect(rMd.ok).toBe(true);
    if (rMd.ok) {
      expect(rMd.info.kind).toBe("markdown");
      expect(rMd.info.ext).toBe("MD");
      expect(rMd.info.canPreview).toBe(true);
      expect(rMd.info.canOpen).toBe(true);
      expect(rMd.info.lineStart).toBe(2);
      expect(rMd.info.lineEnd).toBe(3);
      expect(rMd.info.displayPath.startsWith("~/")).toBe(true);
    }

    const rTar = resolveLocalFile(archiveFile, baseResolveOpts);
    expect(rTar.ok).toBe(true);
    if (rTar.ok) {
      expect(rTar.info.kind).toBe("archive");
      expect(rTar.info.ext).toBe("TAR.GZ");
      expect(rTar.info.canPreview).toBe(false);
      expect(rTar.info.canDownload).toBe(true);
      expect(rTar.info.canReveal).toBe(true);
    }

    const rUpload = resolveLocalFile(uploadFile, baseResolveOpts);
    expect(rUpload.ok).toBe(true);

    const rEnvExample = resolveLocalFile(envExample, baseResolveOpts);
    expect(rEnvExample.ok).toBe(true);
  });

  test("拦截路径穿越、符号链接逃逸与敏感文件（.env/SSH/pem/npmrc/.git/secrets/config.json）", () => {
    // 路径穿越到白名单外
    const trav = resolveLocalFile(`${workspace}/../../../outside/secret.txt`, baseResolveOpts);
    expect(trav.ok).toBe(false);
    if (trav.ok === false) {
      expect(trav.status).toBe(403);
      expect(trav.code).toBe("OUTSIDE_ALLOWED_ROOTS");
    }

    // 符号链接逃逸出白名单
    const symOut = resolveLocalFile(escapeLink, baseResolveOpts);
    expect(symOut.ok).toBe(false);
    if (symOut.ok === false) {
      expect(symOut.status).toBe(403);
      expect(symOut.code).toBe("OUTSIDE_ALLOWED_ROOTS");
    }

    // 符号链接指向 .env（即使名字看起来像正常 .md）
    const symEnv = resolveLocalFile(envLink, baseResolveOpts);
    expect(symEnv.ok).toBe(false);
    if (symEnv.ok === false) {
      expect(symEnv.status).toBe(403);
      expect(symEnv.code).toBe("SENSITIVE_PATH");
    }

    // 工作区内部敏感文件一律拒绝
    for (const bad of [envFile, envLocalFile, sshKeyInWs, pemFile, npmrcFile, gitConfigFile]) {
      const r = resolveLocalFile(bad, baseResolveOpts);
      expect(r.ok).toBe(false);
      if (r.ok === false) {
        expect(r.status).toBe(403);
        expect(r.code).toBe("SENSITIVE_PATH");
      }
    }

    // Ownward data/secrets 与 config.json 即使放进白名单也拒绝
    const wideOpts: LocalFileResolveOptions = {
      ...baseResolveOpts,
      allowedRoots: [workspace, fakeConfig, join(fakeData, "secrets")],
    };
    for (const bad of [secretTokenFile, ownwardConfig]) {
      const r = resolveLocalFile(bad, wideOpts);
      expect(r.ok).toBe(false);
      if (r.ok === false) {
        expect(r.status).toBe(403);
        expect(r.code).toBe("SENSITIVE_PATH");
      }
    }

    // 不存在的文件返回 404
    const missing = resolveLocalFile(join(workspace, "nope.md"), baseResolveOpts);
    expect(missing.ok).toBe(false);
    if (missing.ok === false) {
      expect(missing.status).toBe(404);
      expect(missing.code).toBe("NOT_FOUND");
    }
  });

  test("可执行体（.command / 无后缀可执行二进制）禁止系统直接 open，但允许下载与访达/资源管理器定位", () => {
    for (const f of process.platform === "win32" ? [cmdFile] : [cmdFile, execBin]) {
      const rMac = resolveLocalFile(f, { ...baseResolveOpts, platform: "darwin" });
      expect(rMac.ok).toBe(true);
      if (rMac.ok) {
        expect(rMac.info.canOpen).toBe(false);
        expect(rMac.info.openBlockedReason).toContain("访达");
        expect(rMac.info.canReveal).toBe(true);
        expect(rMac.info.canDownload).toBe(true);
      }
      const rWin = resolveLocalFile(f, { ...baseResolveOpts, platform: "win32" });
      expect(rWin.ok).toBe(true);
      if (rWin.ok) {
        expect(rWin.info.canOpen).toBe(false);
        expect(rWin.info.openBlockedReason).toContain("资源管理器");
      }
    }
  });
});

describe("routeLocalFiles 会话鉴权与 HTTP 契约", () => {
  const mkCtx = (overrides: Partial<LocalFilesRouteContext> = {}): LocalFilesRouteContext => ({
    isLocal: true,
    tokenAuthed: false,
    expectedHost: "127.0.0.1:4517",
    ownsBrowserSession: () => true,
    hasBrowserSessionCookie: () => true,
    issuedHumanDenial: () => null,
    resolveOpts: baseResolveOpts,
    reveal: async () => ({ ok: true }),
    open: async () => ({ ok: true }),
    ...overrides,
  });

  test("未登录 / 过期会话 / 跨站与沙箱来源一律拒绝", async () => {
    const u = new URL(`http://127.0.0.1:4517/api/local-files/info?path=${encodeURIComponent(mdFile)}`);

    // 无会话 cookie -> 401 SESSION_REQUIRED
    const rNoSess = await routeLocalFiles(new Request(u.href), u, mkCtx({
      ownsBrowserSession: () => false,
      hasBrowserSessionCookie: () => false,
    }));
    expect(rNoSess?.status).toBe(401);
    expect((await rNoSess!.json() as { code: string }).code).toBe("SESSION_REQUIRED");

    // 过期 cookie -> 401 SESSION_EXPIRED
    const rExp = await routeLocalFiles(new Request(u.href), u, mkCtx({
      ownsBrowserSession: () => false,
      hasBrowserSessionCookie: () => true,
    }));
    expect(rExp?.status).toBe(401);
    expect((await rExp!.json() as { code: string }).code).toBe("SESSION_EXPIRED");

    // 跨站 Sec-Fetch-Site -> 403
    const rCross = await routeLocalFiles(new Request(u.href, { headers: { "sec-fetch-site": "cross-site" } }), u, mkCtx());
    expect(rCross?.status).toBe(403);

    // 沙箱 Origin: null -> 403
    const rSandbox = await routeLocalFiles(new Request(u.href, { headers: { origin: "null" } }), u, mkCtx());
    expect(rSandbox?.status).toBe(403);

    // 不匹配的 Origin -> 403
    const rBadOrigin = await routeLocalFiles(new Request(u.href, { headers: { origin: "https://evil.example" } }), u, mkCtx());
    expect(rBadOrigin?.status).toBe(403);
  });

  test("预览支持 markdown/json/大文件截断/伪装二进制嗅探/位图/压缩包/目录，raw 拦截 SVG", async () => {
    const call = async (path: string, endpoint = "preview") => {
      const u = new URL(`http://127.0.0.1:4517/api/local-files/${endpoint}?path=${encodeURIComponent(path)}`);
      return (await routeLocalFiles(new Request(u.href, { headers: { "sec-fetch-site": "same-origin" } }), u, mkCtx()))!;
    };

    const rMd = await call(mdFile);
    expect(rMd.status).toBe(200);
    const jMd = await rMd.json() as any;
    expect(jMd.mode).toBe("markdown");
    expect(jMd.content).toContain("# 标题");
    expect(jMd.truncated).toBe(false);

    const rJson = await call(jsonFile);
    const jJson = await rJson.json() as any;
    expect(jJson.mode).toBe("json");
    expect(JSON.parse(jJson.content)).toEqual({ count: 3, ok: true });

    const rBig = await call(bigTxtFile);
    const jBig = await rBig.json() as any;
    expect(jBig.mode).toBe("text");
    expect(jBig.truncated).toBe(true);
    expect(jBig.shownBytes).toBe(LOCAL_FILE_PREVIEW_MAX_BYTES);

    const rBinTxt = await call(disguisedBinary);
    expect((await rBinTxt.json() as any).mode).toBe("binary");

    const rTar = await call(archiveFile);
    expect((await rTar.json() as any).mode).toBe("binary");

    const rDir = await call(workspace);
    expect((await rDir.json() as any).mode).toBe("directory");

    const rCmd = await call(cmdFile);
    expect(await rCmd.json()).toMatchObject({
      mode: "text", content: cmdSource,
      info: { canPreview: true, canReveal: true, canOpen: false },
    });
    expect((await call(cmdFile, "raw")).status).toBe(415);

    // SVG 预览按源码文本，raw 接口硬拦截 415（防同源脚本执行）
    const rSvgPrev = await call(svgFile, "preview");
    expect((await rSvgPrev.json() as any).mode).toBe("text");
    const rSvgRaw = await call(svgFile, "raw");
    expect(rSvgRaw.status).toBe(415);

    // PNG raw 正常放行且带 sandbox CSP + nosniff
    const rPngRaw = await call(pngFile, "raw");
    expect(rPngRaw.status).toBe(200);
    expect(rPngRaw.headers.get("Content-Type")).toBe("image/png");
    expect(rPngRaw.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(rPngRaw.headers.get("Content-Security-Policy")).toContain("sandbox");
  });

  test("下载流式返回 octet-stream 与 RFC 5987 中文文件名，拒绝下载目录", async () => {
    const u = new URL(`http://127.0.0.1:4517/api/local-files/download?path=${encodeURIComponent(archiveFile)}`);
    const res = (await routeLocalFiles(new Request(u.href), u, mkCtx()))!;
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/octet-stream");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Content-Disposition")).toBe(attachmentContentDisposition("产出包-v1.tar.gz"));
    expect(res.headers.get("Content-Disposition")).toContain("filename*=UTF-8''");
    expect((await res.arrayBuffer()).byteLength).toBe(7);

    const uDir = new URL(`http://127.0.0.1:4517/api/local-files/download?path=${encodeURIComponent(workspace)}`);
    expect((await routeLocalFiles(new Request(uDir.href), uDir, mkCtx()))?.status).toBe(400);
  });

  test("POST /reveal 与 /open 遵守人工门、本机限制、可执行拦截与真实错误回传", async () => {
    expect(isHumanOnlyRoute("POST", "/api/local-files/open")).toBe(true);
    expect(isHumanOnlyRoute("POST", "/api/local-files/reveal")).toBe(true);

    const called: string[] = [];
    const post = async (endpoint: "reveal" | "open", path: string, ctxOverrides: Partial<LocalFilesRouteContext> = {}) => {
      const u = new URL(`http://127.0.0.1:4517/api/local-files/${endpoint}`);
      return (await routeLocalFiles(
        new Request(u.href, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ path }) }),
        u,
        mkCtx({
          reveal: async (p) => { called.push(`reveal:${p}`); return { ok: true }; },
          open: async (p) => { called.push(`open:${p}`); return { ok: true }; },
          ...ctxOverrides,
        }),
      ))!;
    };

    // 本机正常 reveal & open
    expect((await post("reveal", archiveFile)).status).toBe(200);
    expect((await post("open", mdFile)).status).toBe(200);
    expect(called).toEqual([`reveal:${realpathSync(archiveFile)}`, `open:${realpathSync(mdFile)}`]);

    // 即使支持脚本源码预览，也只允许定位，不得把脚本交给系统执行。
    called.length = 0;
    expect((await post("reveal", cmdFile)).status).toBe(200);
    const rExec = await post("open", cmdFile);
    expect(rExec.status).toBe(403);
    expect((await rExec.json() as any).code).toBe("OPEN_BLOCKED");
    expect(called).toEqual([`reveal:${realpathSync(cmdFile)}`]);

    // 远程会话（isLocal: false）可下载预览，但禁止调用宿主机 reveal/open
    const rRemoteOpen = await post("open", mdFile, { isLocal: false, tokenAuthed: true });
    expect(rRemoteOpen.status).toBe(403);
    expect((await rRemoteOpen.json() as any).code).toBe("LOCAL_ONLY");

    const uDl = new URL(`http://127.0.0.1:4517/api/local-files/download?path=${encodeURIComponent(archiveFile)}`);
    const rRemoteDl = await routeLocalFiles(new Request(uDl.href), uDl, mkCtx({
      isLocal: false,
      tokenAuthed: true,
      ownsBrowserSession: () => false,
    }));
    expect(rRemoteDl?.status).toBe(200);

    // 人工门未过 -> 403
    const rHuman = await post("reveal", mdFile, { issuedHumanDenial: () => "需要页面会话" });
    expect(rHuman.status).toBe(403);

    // Windows 宿主机返回「资源管理器」文案
    const rWinReveal = await post("reveal", archiveFile, { resolveOpts: { ...baseResolveOpts, platform: "win32" } });
    expect((await rWinReveal.json() as any).msg).toBe("已在资源管理器中显示");
    const rWinRemote = await post("open", mdFile, { isLocal: false, tokenAuthed: true, resolveOpts: { ...baseResolveOpts, platform: "win32" } });
    expect((await rWinRemote.json() as any).msg).toContain("资源管理器");

    // 系统命令失败如实返回 500（不假成功）
    const rFail = await post("open", mdFile, { open: async () => ({ ok: false, msg: "应用启动失败" }) });
    expect(rFail.status).toBe(500);
    expect((await rFail.json() as any).code).toBe("OPEN_FAILED");
  });

  test("server.ts 端到端集成：未带签发会话 cookie 被拒 401，带 / 签发 cookie 可预览下载白名单文件且拦截 .env 与穿越", async () => {
    const iso = mkdtempSync(join(tmpdir(), "ownward-lf-srv-"));
    const cfgDir = join(iso, "cfg");
    const dataDir = join(iso, "data");
    const wsDir = join(iso, "ws");
    mkdirSync(cfgDir, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(wsDir, { recursive: true });
    const sampleMd = join(wsDir, "note.md");
    const sampleEnv = join(wsDir, ".env");
    writeFileSync(sampleMd, "# Hello\nWorld");
    writeFileSync(sampleEnv, "SECRET=1");
    writeFileSync(join(cfgDir, "config.json"), JSON.stringify({
      dashboard: { listen: "local" },
      architecture: { allowedRoots: [wsDir] },
    }));

    const script = `
      import { mkdirSync, writeFileSync } from "fs";
      import { join } from "path";
      import { DATA } from ${JSON.stringify(join(import.meta.dir, "util.ts"))};
      import { startServer } from ${JSON.stringify(join(import.meta.dir, "server.ts"))};
      const webDist = join(DATA, "web");
      mkdirSync(webDist, { recursive: true });
      writeFileSync(join(webDist, "index.html"), "<!doctype html><html><body>ok</body></html>");
      const server = startServer({ port: 0, webDist });
      const base = "http://127.0.0.1:" + server.port;
      try {
        const noAuth = await fetch(base + "/api/local-files/info?path=" + encodeURIComponent(${JSON.stringify(sampleMd)}));
        const shell = await fetch(base + "/"); await shell.text();
        const cookie = (shell.headers.get("set-cookie") || "").split(";")[0];
        const prev = await fetch(base + "/api/local-files/preview?path=" + encodeURIComponent("file://" + ${JSON.stringify(sampleMd)}), {
          headers: { cookie, "sec-fetch-site": "same-origin" },
        });
        const dl = await fetch(base + "/api/local-files/download?path=" + encodeURIComponent(${JSON.stringify(sampleMd)}), {
          headers: { cookie, "sec-fetch-site": "same-origin" },
        });
        const envDeny = await fetch(base + "/api/local-files/preview?path=" + encodeURIComponent(${JSON.stringify(sampleEnv)}), {
          headers: { cookie, "sec-fetch-site": "same-origin" },
        });
        const openNoOrigin = await fetch(base + "/api/local-files/open", {
          method: "POST",
          headers: { cookie, "content-type": "application/json" },
          body: JSON.stringify({ path: ${JSON.stringify(sampleMd)} }),
        });
        console.log(JSON.stringify({
          noAuth: noAuth.status,
          prevStatus: prev.status,
          prevBody: await prev.json(),
          dlStatus: dl.status,
          dlType: dl.headers.get("content-type"),
          dlText: await dl.text(),
          envDeny: envDeny.status,
          openNoOrigin: openNoOrigin.status,
        }));
      } finally {
        server.stop(true);
      }
      process.exit(0);
    `;

    try {
      const env: Record<string, string | undefined> = { ...process.env, OWNWARD_CONFIG_ROOT: cfgDir, OWNWARD_DATA_ROOT: dataDir };
      delete env.OWNWARD_SOURCE_ROOT;
      delete env.OWNWARD_CONFIG_OVERLAY;
      delete env.OWNWARD_V4_OVERLAY;
      const proc = Bun.spawn([process.execPath, "-e", script], { cwd: join(import.meta.dir, ".."), env, stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      expect(code, stderr.slice(-1500)).toBe(0);
      const out = JSON.parse(stdout.trim().split("\n").at(-1)!);
      expect(out.noAuth).toBe(401);
      expect(out.prevStatus).toBe(200);
      expect(out.prevBody.mode).toBe("markdown");
      expect(out.prevBody.content).toBe("# Hello\nWorld");
      expect(out.dlStatus).toBe(200);
      expect(out.dlType).toBe("application/octet-stream");
      expect(out.dlText).toBe("# Hello\nWorld");
      expect(out.envDeny).toBe(403);
      expect(out.openNoOrigin).toBe(403);
    } finally {
      rmSync(iso, { recursive: true, force: true });
    }
  });
});

test("资料库即使位于允许根下也必须经专用鉴权入口", () => {
  const dir = join(fakeData, "library-files");
  mkdirSync(dir);
  const file = join(dir, "content");
  writeFileSync(file, "private");
  const alias = join(workspace, "alias");
  symlinkSync(fakeData, alias, process.platform === "win32" ? "junction" : "dir");
  const opts = { ...baseResolveOpts, dataRoot: alias, allowedRoots: [sandbox] };
  for (const path of [(realpathSync.native ?? realpathSync)(file), join(alias, "library-files", "content")])
    expect(resolveLocalFile(path, opts).ok).toBe(false);
});
