import { existsSync, mkdirSync, readFileSync } from "fs";
import { join } from "path";
import type { CcSessionMeta } from "./cc-sessions.ts";
import { writeFileAtomic } from "./fs-durable.ts";
import { DATA } from "./util.ts";

export type ImportedSession = CcSessionMeta & { kind: "claude" | "codex" | "agy"; projectDir: string };

export function readImportedSessions(root = DATA): ImportedSession[] {
  const file = join(root, "onboarding-sessions.json");
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
}

export function indexImportedSessions(root: string, sessions: ImportedSession[]) {
  if (!sessions.length) return;
  const rows = new Map(readImportedSessions(root).map((s) => [s.id, s]));
  for (const session of sessions) rows.set(session.id, session);
  mkdirSync(root, { recursive: true });
  writeFileAtomic(join(root, "onboarding-sessions.json"), JSON.stringify([...rows.values()]), { mode: 0o600 });
}
