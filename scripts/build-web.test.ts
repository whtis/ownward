import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { commitStageDir } from "./build-web.ts";

const dirs: string[] = [];
const makeTemp = () => {
  const d = mkdtempSync(join(tmpdir(), "ownward-build-web-test-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("commitStageDir", () => {
  test("保留近期旧 chunk-*.js 供未刷新页面懒加载，同时清理非 chunk 残留并只返回本轮产物", () => {
    const root = makeTemp();
    const outdir = join(root, "dist");
    const stage1 = join(root, "stage1");
    const stage2 = join(root, "stage2");

    commitStageDir(
      (() => {
        const d = mkdtempSync(join(root, "s1-"));
        writeFileSync(join(d, "index.html"), "v1");
        writeFileSync(join(d, "main.js"), "m1");
        writeFileSync(join(d, "chunk-oldshare1.js"), "share1");
        writeFileSync(join(d, "chunk-shared00.js"), "shared");
        return d;
      })(),
      outdir,
    );
    // 混入非 chunk 杂项（如 chunk-bad.css / legacy.map），下一轮应被清理
    writeFileSync(join(outdir, "chunk-bad.css"), "bad");
    writeFileSync(join(outdir, "stray.txt"), "stray");

    const s2 = mkdtempSync(join(root, "s2-"));
    writeFileSync(join(s2, "index.html"), "v2");
    writeFileSync(join(s2, "main.js"), "m2");
    writeFileSync(join(s2, "chunk-newshare2.js"), "share2");
    writeFileSync(join(s2, "chunk-shared00.js"), "shared");

    const current = commitStageDir(s2, outdir);
    expect(current).toEqual(["chunk-newshare2.js", "chunk-shared00.js", "index.html", "main.js"]);
    expect(readdirSync(outdir).sort()).toEqual([
      "chunk-newshare2.js",
      "chunk-oldshare1.js",
      "chunk-shared00.js",
      "index.html",
      "main.js",
    ]);
    expect(readFileSync(join(outdir, "main.js"), "utf8")).toBe("m2");
    expect(readFileSync(join(outdir, "chunk-oldshare1.js"), "utf8")).toBe("share1");
    void stage1; void stage2;
  });

  test("超过保留时长或超过上限的旧 chunk-*.js 自动淘汰", () => {
    const root = makeTemp();
    const outdir = mkdtempSync(join(root, "dist-"));
    const nowMs = 1_800_000_000_000;
    const setFile = (name: string, ageMs: number) => {
      const f = join(outdir, name);
      writeFileSync(f, name);
      const t = new Date(nowMs - ageMs);
      utimesSync(f, t, t);
    };
    setFile("chunk-recent1.js", 60_000);
    setFile("chunk-recent2.js", 120_000);
    setFile("chunk-recent3.js", 180_000);
    setFile("chunk-expired.js", 8 * 86_400_000);

    const stage = mkdtempSync(join(root, "stage-"));
    writeFileSync(join(stage, "index.html"), "ok");
    writeFileSync(join(stage, "main.js"), "ok");
    writeFileSync(join(stage, "chunk-current.js"), "cur");

    commitStageDir(stage, outdir, { nowMs, retainChunkMs: 7 * 86_400_000, maxStaleChunks: 2 });
    expect(readdirSync(outdir).sort()).toEqual([
      "chunk-current.js",
      "chunk-recent1.js",
      "chunk-recent2.js",
      "index.html",
      "main.js",
    ]);
  });
});
