import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isolatedEnv, prepareRoot } from "../test/daemon-fixture.ts";
import { draftModelResponse, type DraftCatalog } from "./draft-model-page.ts";
import { draftFixture } from "../scripts/draft-model-fixture.ts";

const path = "/api/providers/draft-model-page?v=1&lang=zh";

test("同一份 v1 样例由生产渲染器生成，作为两端原生解码输入", async () => {
  const { server } = draftFixture(() => "0");
  try {
    const page = await fetch(new URL(path, server.url));
    expect(page.headers.get("cache-control")).toBe("no-store");
    const sample = await Bun.file(join(import.meta.dir, "../test/contract/payloads/draft_model_page.json")).json();
    expect(await page.json()).toEqual(sample);
    expect(sample.html).toContain("支持 Fast · low / high");
    expect(sample.html).toContain("不支持 Fast · low");
  } finally { server.stop(true); }
});

test("协议、开关和请求方式在探测前检查，取目录期间关闭也立即降级", async () => {
  let enabled = true, calls = 0;
  const get = (query = "?v=1", method = "GET") => draftModelResponse(new Request("https://host.invalid/" + query, { method }),
    () => enabled, async () => { calls++; enabled = false; return {} as DraftCatalog; });
  expect((await get("")).status).toBe(406);
  expect((await get("?v=2")).status).toBe(406);
  expect((await get("?v=1", "POST")).status).toBe(405);
  expect(calls).toBe(0);
  expect((await get()).status).toBe(404);
  expect((await get()).status).toBe(404);
  expect(calls).toBe(1);
});

test("真实 HTTP 入口需要远程鉴权，支持启停和旧客户端，目录文本不能变成标签", async () => {
  const root = mkdtempSync(join(tmpdir(), "ownward-draft-http-"));
  try {
    const dirs = prepareRoot(root);
    const home = join(dirs.home, ".codex");
    mkdirSync(home);
    writeFileSync(join(home, "models_cache.json"), JSON.stringify({ models: [
      { slug: "gpt-test", display_name: "Test <input>", visibility: "list" },
      { slug: "provider/other", visibility: "list" },
    ] }));
    const script = `
      import { cfg } from "./src/util.ts";
      import { startServer } from "./src/server.ts";
      // 仅在隔离子进程把远程模式的监听地址收窄到回环，仍经真实鉴权与路由。
      const serve = Bun.serve;
      Bun.serve = opts => serve({ ...opts, hostname: "127.0.0.1" });
      cfg.dashboard = { ...cfg.dashboard, listen: "all" };
      cfg.labs = {};
      cfg.providers = { codex: {enabled: true}, "claude-code": {enabled: false} };
      const server = startServer({ port: 0 });
      const token = (await Bun.file(process.env.OWNWARD_DATA_ROOT + "/secrets/api-token.txt").text()).trim();
      const request = (page, auth = true) => fetch("http://127.0.0.1:" + server.port + (page ? "${path}" : "/api/providers/catalog"),
        { headers: { "x-forwarded-for": "192.0.2.2", ...(auth ? {Authorization: "Bearer " + token} : {}) } });
      const before = await (await request(false)).json();
      const disabled = (await request(true)).status;
      cfg.labs.draftModelPage = true;
      const denied = (await request(true, false)).status;
      const after = await (await request(false)).json();
      const page = await (await request(true)).json();
      cfg.labs.draftModelPage = false;
      const rollback = (await request(true)).status;
      server.stop(true);
      console.log(JSON.stringify({disabled, denied, rollback, flag: after.draftModelPage, old: before.draftModelPage,
        same: JSON.stringify(before.codex.models) === JSON.stringify(after.codex.models), page}));
      process.exit(0);`;
    const proc = Bun.spawn([process.execPath, "-e", script], {
      cwd: join(import.meta.dir, ".."), env: isolatedEnv(dirs), stdout: "pipe", stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
    expect(code, err).toBe(0);
    const { page, ...result } = JSON.parse(out.trim().split("\n").at(-1)!);
    expect(result).toEqual({ disabled: 404, denied: 401, rollback: 404, flag: "v1", same: true });
    expect(page.version).toBe(1);
    expect(page.html).toContain("Test &lt;input&gt;");
    expect(page.html).not.toContain("provider/other");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
