import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { loadConfigFiles } from "./util.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture(local: unknown) {
  const root = mkdtempSync(join(tmpdir(), "ownward-config-load-")); roots.push(root);
  const defaults = join(root, "default.json"), file = join(root, "config.json");
  writeFileSync(defaults, JSON.stringify({ connectors: {
    lark: { enabled: false, pollMin: 3 }, github: { enabled: false, pollMin: 5 },
  } }));
  writeFileSync(file, typeof local === "string" ? local : JSON.stringify(local));
  return { defaults, file };
}

describe("config loading provenance", () => {
  test("canonical connectors override defaults cleanly without legacy sources mapping", () => {
    const { defaults, file } = fixture({ connectors: {
      lark: { enabled: true }, github: { enabled: true, pollMin: 8 },
    } });
    const loaded = loadConfigFiles(defaults, file);
    expect(loaded.config.connectors).toEqual({
      lark: { enabled: true, pollMin: 3 },
      github: { enabled: true, pollMin: 8 },
    });
  });

  test("malformed local config fails closed instead of falling back to defaults", () => {
    const { defaults, file } = fixture("{ bad json");
    expect(() => loadConfigFiles(defaults, file)).toThrow("config.json 解析失败");
  });
});
