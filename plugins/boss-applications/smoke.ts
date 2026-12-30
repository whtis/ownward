// 使用隔离数据和临时 Chrome 资料，只打开空白台账，不登录招聘平台或执行投递。
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchCdp } from "../../scripts/cdp.ts";

const sandbox = mkdtempSync(join(tmpdir(), "ownward-panel-smoke-"));
for (const k of ["OWNWARD_SOURCE_ROOT", "OWNWARD_V4_OVERLAY", "OWNWARD_CONFIG_OVERLAY", "OWNWARD_RELEASE_ROOT"]) delete process.env[k];
Object.assign(process.env, {
  OWNWARD_TEST: "1", OWNWARD_CONFIG_ROOT: sandbox, OWNWARD_DATA_ROOT: sandbox,
  OWNWARD_PLUGINS_ROOT: join(sandbox, "plugins"), HOME: sandbox,
});
const { cfg, DATA } = await import("../../src/util.ts");
const { startServer } = await import("../../src/server.ts");
const { startLocalPanelHost } = await import("../../src/plugins/local-panels.ts");
const { defaultPluginsRoot } = await import("../../src/plugins/loader.ts");
if (DATA !== sandbox || defaultPluginsRoot() !== join(sandbox, "plugins")) throw new Error("测试目录不匹配");
const reservation = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
const port = reservation.port!;
reservation.stop(true);
cfg.dashboard = { ...cfg.dashboard, port, listen: "local" };
cfg.lang = "zh";
const stop = startLocalPanelHost({ root: defaultPluginsRoot(), dataRoot: sandbox, notify() {} });
const server = startServer({ port });
const url = `http://127.0.0.1:${port}/?tab=plugins`;
const browser = await launchCdp();

async function wait(expr: string) {
  for (let i = 0; i < 100; i++) {
    if (await browser.ev<boolean>(expr)) return;
    await Bun.sleep(60);
  }
  throw new Error(`页面未就绪 ${expr} ${browser.takeErrors().join(" ")}`);
}
async function click(selector: string) {
  const node = `document.querySelector(${JSON.stringify(selector)})`;
  await wait(`!!${node} && !${node}.disabled`);
  await browser.ev(`${node}.click()`);
}
async function check() {
  const row = '[data-plugin-id="boss-applications"]';
  const field = 'input[placeholder="~/workspace/my-plugin"]';
  const absent = `!document.querySelector('${row}') && !document.querySelector('[data-view-tab="boss-applications"]')`;
  await browser.open(url, { waitMs: 500 });
  await wait(absent);
  await click(".nx-plg-section:last-of-type .nx-plg-sec-acts button:last-child");
  await wait(`!!document.querySelector('${field}')`);
  const path = join(sandbox, "boss-applications");
  cpSync(join(import.meta.dir, "dist/boss-applications"), path, { recursive: true });
  await browser.ev(`(() => {const el = document.querySelector('${field}'); el.value = ${JSON.stringify(path)}; el.dispatchEvent(new Event('input', { bubbles:true }));})()`);
  await click(".nx-plg-inline-form button.primary");
  await click(row + " .nx-btn");
  const frame = 'document.querySelector("iframe.nx-plg-iframe")?.contentDocument';
  await wait(`!!${frame}?.querySelector('.nx-boss [data-act="login"]')`);
  await wait(`${frame}.querySelectorAll('.nx-boss-rule input').length > 0`);
  await click(".nx-plg-view-head-r button:last-child");
  await wait(`!!document.querySelector('[data-view-tab="boss-applications"] .nx-plg-nav-pin')`);
  await browser.open(url, { waitMs: 250 });
  await click(row + ' [role="switch"]');
  await wait(`!!document.querySelector('${row}[data-off]') && !document.querySelector('[data-view-tab="boss-applications"]')`);
  await click(row + ' [role="switch"]');
  await wait(`!!document.querySelector('${row} .nx-btn')`);
  await click(row);
  await browser.ev("new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))");
  await click(".nx-plg-insp-foot button.danger");
  await click(".nx-plg-confirm-inline button.danger");
  await wait(absent);
  if (browser.takeExceptions().length) throw new Error("插件页存在未捕获错误");
}

let code = 0;
try { await check(); }
catch (e) { code = 1; console.error(e); }
finally {
  await browser.close();
  server.stop(true);
  stop();
  rmSync(sandbox, { recursive: true, force: true });
}
process.exit(code);
