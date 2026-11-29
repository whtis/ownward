import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { freePort, isolatedEnv, prepareRoot } from "../test/daemon-fixture.ts";

test("SSE feed catches external appends once when native file watching is silent", async () => {
  const root = mkdtempSync(join(tmpdir(), "ownward-feed-poll-"));
  try {
    const dirs = prepareRoot(root), port = await freePort();
    const script = `
      import { mock } from "bun:test";
      import * as fs from "fs";
      const nativeFs = { ...fs };
      mock.module("fs", () => ({ ...nativeFs, watch: () => ({ close() {} }) }));
      const { cfg } = await import("./util.ts");
      cfg.dashboard.port = ${port};
      const { appendFeed } = await import("./feed.ts");
      appendFeed({ ts: new Date().toISOString(), kind: "log", source: "system", text: "before-sse" });
      const { startServer } = await import("./server.ts");
      const server = startServer(), ctrl = new AbortController(), frames = [];
      const timeout = setTimeout(() => ctrl.abort(), 5_000);
      const res = await fetch("http://127.0.0.1:${port}/api/events", { signal: ctrl.signal });
      const reader = res.body.getReader(), decoder = new TextDecoder();
      let buffer = "", ready;
      const connected = new Promise(resolve => ready = resolve);
      const pump = (async () => {
        try {
          for (;;) {
            const { value, done } = await reader.read(); if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let at;
            while ((at = buffer.indexOf("\\n\\n")) >= 0) {
              const frame = buffer.slice(0, at); buffer = buffer.slice(at + 2);
              const event = frame.match(/^event: (.+)$/m)?.[1], data = frame.match(/^data: (.*)$/m)?.[1];
              if (event === "state") ready();
              if (event === "feed" && data) frames.push(JSON.parse(data).text);
            }
          }
        } catch (e) { if (!ctrl.signal.aborted) throw e; }
      })();
      await connected;
      const external = Bun.spawnSync([process.execPath, "-e", 'import { appendFeed } from "./feed.ts"; appendFeed({ ts: new Date().toISOString(), kind: "log", source: "system", text: "external-feed" });'], { cwd: process.cwd(), env: process.env });
      if (external.exitCode !== 0) throw new Error(external.stderr.toString());
      await Bun.sleep(2_200); ctrl.abort(); await pump;
      clearTimeout(timeout); server.stop(true);
      console.log(JSON.stringify({ frames })); process.exit(0);
    `;
    const proc = Bun.spawn([process.execPath, "-e", script], {
      cwd: import.meta.dir, env: isolatedEnv(dirs, { OWNWARD_SOURCE_ROOT: join(import.meta.dir, "..") }), stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect(code, stderr).toBe(0);
    expect(JSON.parse(stdout.trim().split("\n").at(-1)!)).toEqual({ frames: ["external-feed"] });
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 10_000);
