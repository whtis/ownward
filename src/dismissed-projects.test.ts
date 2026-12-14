import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

test("项目隐藏和恢复只更新指定项目的时间戳，空名称不能假报成功", async () => {
  const root = mkdtempSync(join(tmpdir(), "ownward-dismissed-"));
  try {
    // 工作台按进程缓存数据目录，子进程只读写本用例的文件。
    const script = `
      import { handleWorkbench } from ${JSON.stringify(join(import.meta.dir, "workbench.ts"))};
      async function call(body) {
        const url = new URL("http://localhost/api/projects/" + (body ? "dismiss" : "dismissed"));
        const req = new Request(url, body ? { method: "POST", body: JSON.stringify(body) } : {});
        const res = await handleWorkbench(req, url);
        return { status: res.status, ...await res.json() };
      }
      const invalid = await call({ project: "" });
      const first = await call({ project: "alpha" });
      await call({ project: "constructor" });
      const before = await call();
      const restored = await call({ project: "alpha", restore: true });
      console.log(JSON.stringify({ invalid, first, before, restored, after: await call() }));
    `;
    const child = Bun.spawn([process.execPath, "-e", script], {
      env: { ...process.env, OWNWARD_DATA_ROOT: root }, stdout: "pipe", stderr: "inherit",
    });
    const output = await new Response(child.stdout).text();
    expect(await child.exited).toBe(0);
    const { invalid, first, before, restored, after } = JSON.parse(output.trim().split("\n").at(-1)!);
    expect(invalid).toMatchObject({ status: 400, ok: false });
    expect(first).toMatchObject({ ok: true, msg: "已隐藏项目" });
    expect(before.dismissed.alpha).toBeGreaterThan(0);
    expect(before.dismissed.constructor).toBeGreaterThan(0);
    expect(restored).toMatchObject({ ok: true, msg: "已恢复项目" });
    expect(after.dismissed).toEqual({ constructor: before.dismissed.constructor });
    expect(JSON.parse(readFileSync(join(root, "dismissed-projects.json"), "utf8"))).toEqual(after.dismissed);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
