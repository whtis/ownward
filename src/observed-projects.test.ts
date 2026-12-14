import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { observedProjectMatcher } from "./observed-projects.ts";
import type { Role } from "./roles.ts";
import { readCcMessages } from "./cc-sessions.ts";
import { readCodexMessages } from "./codex-sessions.ts";

test("project ownership respects canonical directory boundaries, nested repositories, and conflicting roles", () => {
  const root = mkdtempSync(join(tmpdir(), "observed-project-"));
  try {
    const repo = join(root, "project"), link = join(root, "linked");
    mkdirSync(join(repo, "sub"), { recursive: true }); symlinkSync(repo, link, process.platform === "win32" ? "junction" : "dir");
    const role = (id: string, dir: string): Role => ({ id, dirs: [dir], type: "project", status: "active" }) as Role;
    const outer = role("outer", repo), inner = role("inner", join(repo, "sub"));
    const match = observedProjectMatcher([outer, inner, { ...outer, id: "old", status: "archived" }]);
    expect(match(link)?.id).toBe("outer");
    expect(match(join(link, "sub"))?.id).toBe("inner");
    expect(match(repo + "-other")).toBeNull();
    expect(match(join(root, "removed-worktree"), repo)?.id).toBe("outer");
    mkdirSync(join(root, "unrelated"));
    expect(match(join(root, "unrelated"), repo)).toBeNull();
    expect(match("")).toBeNull();
    expect(observedProjectMatcher([outer, { ...outer, id: "other" }])(repo)).toBeNull();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("previous transcript pages use complete byte boundaries for multibyte messages", () => {
  const root = mkdtempSync(join(tmpdir(), "observed-pages-"));
  try {
    for (const provider of ["claude", "codex"]) {
      const file = join(root, provider + ".jsonl"), count = provider === "codex" ? 4020 : 180;
      const messages = Array.from({length: count}, (_, i) => i + " 中文".repeat(provider === "codex" ? 1 : 420));
      const lines = messages.map((text) => JSON.stringify(provider === "codex"
        ? { type: "event_msg", payload: { type: "agent_message", message: text } }
        : { type: "assistant", message: { content: text } }));
      writeFileSync(file, lines.join("\n") + "\n");
      const read = provider === "codex" ? readCodexMessages : readCcMessages;
      const page = read(file);
      expect(page.before).toBeGreaterThan(0);
      let all = page.messages, cursor = page.before;
      while (cursor) {
        const earlier = read(file, 0, cursor);
        expect(earlier.offset).toBe(cursor);
        expect(earlier.before ?? 0).toBeLessThan(cursor);
        all = [...earlier.messages, ...all];
        cursor = earlier.before;
      }
      expect(all.map((m) => m.text)).toEqual(messages);
      expect(read(file, page.offset).messages).toEqual([]);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
