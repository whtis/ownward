import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

test("/api/state 的 version 取根 package.json、build 取 OWNWARD_BUILD_IDENTITY 短 hash，源码直跑为 dev", async () => {
  const { releaseIdentity } = await import("./server.ts");
  const pkg = JSON.parse(await Bun.file(join(import.meta.dir, "..", "package.json")).text()) as { version: string };
  expect(releaseIdentity({})).toEqual({ version: pkg.version, build: "dev" });
  expect(releaseIdentity({ OWNWARD_BUILD_IDENTITY: "  " })).toEqual({ version: pkg.version, build: "dev" });
  const id = "0123456789abcdef".repeat(4);
  expect(releaseIdentity({ OWNWARD_BUILD_IDENTITY: id })).toEqual({ version: pkg.version, build: "0123456789ab" });
  // package.json 坏掉不让 /api/state 跟着挂，如实回 unknown
  const root = mkdtempSync(join(tmpdir(), "ownward-state-"));
  try {
    writeFileSync(join(root, "package.json"), "{\"version\":\"not-semver\"}");
    expect(releaseIdentity({}, root).version).toBe("unknown");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
