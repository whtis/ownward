// Exercise real browser + daemon admission, progress, indexing and role linkage without
// touching a user's config or CLI history. The only stub is the local model process.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import { freePort, isolatedEnv, prepareRoot } from "../test/daemon-fixture.ts";
import { launchCdp } from "./cdp.ts";
import { verifyImportedObservation } from "./observe-import-smoke.ts";

async function waitFor(description: string, check: () => Promise<unknown>, maxAttempts = 300) {
  for (let i = 0; i < maxAttempts; i++) {
    if (await check()) return;
    await Bun.sleep(100);
  }
  throw new Error(description);
}

async function runViewport(viewport: { width: number; height: number }) {
  const root = mkdtempSync(join(tmpdir(), "ownward-import-smoke-"));
  const dirs = prepareRoot(root);
  const cwd = join(root, "smoke-project");
  const sessionId = "-smoke-project/11111111-2222-4333-8444-555555555555";
  const ts = new Date(Date.now() - 4 * 3600_000);
  const git = Bun.spawnSync(["git", "init", "-q", cwd]);
  if (git.exitCode !== 0) throw new Error("Could not initialize fixture repository");
  writeFileSync(join(cwd, "README.md"), "# Import smoke project");
  const transcripts = join(dirs.home, ".claude", "projects");
  mkdirSync(join(transcripts, "-smoke-project"), { recursive: true });
  writeFileSync(join(transcripts, sessionId + ".jsonl"), [
    { type: "user", cwd, entrypoint: "cli", message: { role: "user", content: "Import smoke conversation" } },
    { type: "assistant", cwd, message: { role: "assistant", content: [{ type: "text", text: "A message from before onboarding." }] } },
  ].map(x => JSON.stringify(x)).join("\n") + "\n");
  utimesSync(join(transcripts, sessionId + ".jsonl"), ts, ts);
  const cfgFile = join(dirs.config, "config.json");
  writeFileSync(cfgFile, JSON.stringify({
    ...JSON.parse(readFileSync(cfgFile, "utf8")), quietHours: { start: "23:00", end: "08:00" }, vault: { root: join(root, "vault") },
    llm: { engine: "claude", claudeBin: join(dirs.bin, "claude") },
  }));
  writeFileSync(join(dirs.bin, "claude"), `#!/bin/sh
if [ "$1" != "-p" ]; then exit 1; fi
i=0
while [ ! -f "$HOME/release-model" ] && [ "$i" -lt 600 ]; do sleep 0.1; i=$((i+1)); done
echo '{"overview":"Imported smoke project","candidates":[]}'
`, { mode: 0o755 });
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const daemon = Bun.spawn([process.execPath, resolve(import.meta.dir, "../src/daemon.ts")], {
    env: isolatedEnv(dirs, { OWNWARD_TEST: "1", OWNWARD_TEST_PORT: String(port) }), stdout: "ignore", stderr: "ignore",
  });
  let cdp: Awaited<ReturnType<typeof launchCdp>> | undefined;
  try {
    await waitFor("fixture daemon did not start", () => fetch(base + "/api/state").then(r => r.ok).catch(() => false));
    const browser = cdp = await launchCdp();
    await browser.open(base + "/?tab=roles&item=onboarding", { ...viewport, waitMs: 100 });
    const button = 'document.querySelector("[data-act=submit-onboarding-import]")';
    // 手机没有桌面导航栏的状态灯。两种布局都要等到 EventSource 真正连通。
    await waitFor("import button or live stream unavailable", () => browser.ev(
      `document.querySelector('.nx-shell')?.dataset.live === "connected" && !!${button} && !${button}.disabled`,
    ));
    await browser.ev(`${button}.click()`);
    const started = performance.now();
    await waitFor("workbench did not open while import running", () => browser.ev(`location.search.includes("item=assistant") && [...document.querySelectorAll('[data-import-progress="running"]')].some(e => e.getClientRects().length) && !document.querySelector('.nx-ob-card')`));
    const entryMs = Math.round(performance.now() - started);
    const progress = () => fetch(base + "/api/onboarding/state?progress").then(r => r.json()) as Promise<{ state: { completedAt: string | null }; job: { status: string; rolesCreated: number } }>;
    const initial = await progress();
    if (!initial.state.completedAt || initial.job.status !== "running") throw new Error("missing durable job receipt");
    await waitFor("role not ready while model held", async () => (await progress()).job.rolesCreated === 1);
    writeFileSync(join(dirs.home, "release-model"), "");
    await waitFor("import did not finish", async () => (await progress()).job.status === "done");
    await waitFor("sidebar progress failed to collapse", () => browser.ev("!document.querySelector('[data-import-progress]')"));
    await verifyImportedObservation(browser, base, "owner-smoke-project", sessionId, viewport);
    console.log(`onboarding + observe @${viewport.width}: workbench visible in ${entryMs} ms with import running; imported conversation adopted`);
  } catch (err) {
    console.error("fixture", viewport.width, await fetch(base + "/api/onboarding/state?progress").then(r => r.text()).catch(() => ""), await cdp?.ev("({url:location.search, ui:document.body.innerText.slice(0,900), errors:document.querySelector('.nx-toast')?.textContent})"), cdp?.takeExceptions());
    throw err;
  } finally {
    writeFileSync(join(dirs.home, "release-model"), "");
    if (cdp) await cdp.close();
    daemon.kill();
    await daemon.exited;
    rmSync(root, { recursive: true, force: true });
  }
}

export async function smokeOnboarding() {
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) await runViewport(viewport);
}

if (import.meta.main) await smokeOnboarding();
