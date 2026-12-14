import { mkdirSync, writeFileSync } from "fs";
import { delimiter, dirname, join } from "path";

export const PAYLOAD_NOW = Date.parse("2026-11-04T09:00:00.000Z");
const PR_AGE_MS = 9 * 3_600_000;

function stub(binDir: string, name: string, script: string) {
  const file = join(binDir, name);
  writeFileSync(file, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  if (process.platform === "win32" && script.trim() === "exit 1") {
    writeFileSync(join(binDir, `${name}.cmd`), "@echo off\r\nexit /b 1\r\n");
  }
}

export function prepareRoot(root: string, now = Date.now()) {
  const dirs = {
    data: join(root, "data"),
    config: join(root, "config"),
    home: join(root, "home"),
    bin: join(root, "bin"),
    ws: join(root, "workspace"),
    tmp: join(root, "tmp"),
  };
  for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true });
  writeFileSync(join(root, "seed-now.json"), JSON.stringify({ now }));
  writeFileSync(
    join(dirs.config, "config.json"),
    JSON.stringify({
      architecture: { allowedRoots: [dirs.ws] },
      notify: { workbenchUrl: "https://workbench.example.invalid" },
      quietHours: { start: "", end: "" },
    }, null, 2),
  );
  stub(dirs.bin, "gh", `case "$*" in
  *"search prs"*"--review-requested=@me"*) echo '[{"repository":{"nameWithOwner":"owner/repo"},"number":1,"title":"fixture","author":{"login":"someone"},"updatedAt":"${new Date(now - PR_AGE_MS).toISOString()}"}]';;
  *"search prs"*) echo '[]';;
  *"pr view 1 -R owner/repo --json title,body"*) echo '{"title":"fixture","body":"fixture body","author":{"login":"someone"},"headRefName":"feat/x","baseRefName":"main","additions":3,"deletions":1,"mergeable":"MERGEABLE","reviewDecision":"REVIEW_REQUIRED","statusCheckRollup":[{"name":"ci","conclusion":"SUCCESS"}],"files":[{"path":"src/a.ts","additions":3,"deletions":1}],"comments":[{"author":{"login":"rev"},"body":"lgtm","createdAt":"2026-11-04T01:00:00Z"}],"url":"https://github.com/owner/repo/pull/1"}';;
  *"pr diff 1 -R owner/repo"*) printf 'diff --git a/src/a.ts b/src/a.ts\\n--- a/src/a.ts\\n+++ b/src/a.ts\\n@@ -1 +1,3 @@\\n-old\\n+new\\n+more\\n+lines\\n';;
  *) exit 1;;
esac`);
  stub(dirs.bin, "lark-cli", `case "$*" in
  *"im +chat-list"*"--types p2p"*) echo '{"data":{"chats":[{"chat_id":"oc_p2p1","name":"张三","chat_mode":"p2p","p2p_target_type":"user"}]}}';;
  *"im +chat-list"*) echo '{"data":{"chats":[{"chat_id":"oc_grp1","name":"voice-bot 研发","chat_mode":"group"}]}}';;
  *"im +chat-messages-list"*) echo '{"data":{"messages":[{"message_id":"om_2","sender":{"id":"ou_zs"},"create_time":"1762246800000","msg_type":"text","content":"{\\"text\\":\\"评审改到下午两点\\"}"},{"message_id":"om_1","sender":{"id":"ou_zs"},"create_time":"1762243200000","msg_type":"text","content":"{\\"text\\":\\"明天评审几点？\\"}"}]}}';;
  *"calendar +agenda"*) echo '{"data":[{"event_id":"e1","summary":"fixture","start_time":{"datetime":"2026-11-04T10:00:00+08:00"},"end_time":{"datetime":"2026-11-04T11:00:00+08:00"},"event_organizer":{"display_name":"someone"},"vchat":{"meeting_url":"https://example.invalid/m"},"app_link":"https://example.invalid/e"}]}';;
  *) exit 1;;
esac`);
  for (const name of ["claude", "codex", "codebuddy", "agy", "security", "osascript", "terminal-notifier", "open"]) {
    stub(dirs.bin, name, "exit 1");
  }
  return dirs;
}

export function isolatedEnv(dirs: ReturnType<typeof prepareRoot>, extra: Record<string, string> = {}): Record<string, string> {
  if (process.platform === "win32") {
    const sysRoot = process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
    const realGit = Bun.which("git");
    const winPaths = [
      dirs.bin,
      dirname(process.execPath),
      ...(realGit ? [dirname(realGit)] : []),
      join(sysRoot, "System32"),
      sysRoot,
      join(sysRoot, "System32", "Wbem"),
      join(sysRoot, "System32", "WindowsPowerShell", "v1.0"),
    ];
    return {
      PATH: winPaths.join(delimiter),
      HOME: dirs.home,
      USERPROFILE: dirs.home,
      TMPDIR: dirs.tmp,
      TEMP: dirs.tmp,
      TMP: dirs.tmp,
      SystemRoot: sysRoot,
      WINDIR: sysRoot,
      ...(process.env.COMSPEC ? { COMSPEC: process.env.COMSPEC } : {}),
      ...(process.env.PATHEXT ? { PATHEXT: process.env.PATHEXT } : {}),
      LANG: "en_US.UTF-8",
      TZ: "Asia/Shanghai",
      OWNWARD_DATA_ROOT: dirs.data,
      OWNWARD_CONFIG_ROOT: dirs.config,
      ...extra,
    };
  }
  return {
    PATH: [dirs.bin, dirname(process.execPath), "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":"),
    HOME: dirs.home,
    TMPDIR: dirs.tmp,
    LANG: "en_US.UTF-8",
    TZ: "Asia/Shanghai",
    OWNWARD_DATA_ROOT: dirs.data,
    OWNWARD_CONFIG_ROOT: dirs.config,
    ...extra,
  };
}

export async function freePort(): Promise<number> {
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
  const port = s.port;
  s.stop(true);
  return port;
}
