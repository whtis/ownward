// History discovery reads native transcript indexes and resolves several Git paths.
// Keep synchronous filesystem and Git subprocess work off the HTTP/SSE event loop.
import { listCcSessions } from "./cc-sessions.ts";
import { listCodexSessions } from "./codex-sessions.ts";
import { listAgySessions } from "./agy-sessions.ts";
import { projectIdentity } from "./project-identity.ts";

import type { ScanRequest } from "./onboarding.ts";

declare const self: Worker;
self.onmessage = async ({ data }: MessageEvent<ScanRequest>) => {
  try {
    if (data.kind === "roots") {
      self.postMessage({ result: data.dirs.map((dir) => projectIdentity(dir)) });
      return;
    }
    if (data.kind === "texts") {
      const { extractObservedConversation } = await import("./harvest.ts");
      const texts = [];
      for (const id of data.ids) texts.push((await extractObservedConversation(id, data.maxChars)).text);
      self.postMessage({ result: texts });
      return;
    }
    const byCwd = new Map<string, ReturnType<typeof projectIdentity>>();
    const sessions = [
      ...listCcSessions(80).map((s) => ({ ...s, provider: "claude" })),
      ...listCodexSessions(60).map((s) => ({ ...s, provider: "codex" })),
      ...listAgySessions(60).map((s) => ({ ...s, provider: "agy" })),
    ].filter((s) => s.cwd).map((s) => {
      if (!byCwd.has(s.cwd)) byCwd.set(s.cwd, projectIdentity(s.cwd));
      return { ...s, title: s.title || s.firstUser || "", identity: byCwd.get(s.cwd) ?? null };
    }).sort((a, b) => b.mtime - a.mtime);
    self.postMessage({ result: sessions });
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : String(error) });
  }
};
