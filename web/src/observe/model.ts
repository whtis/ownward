import type { CcSessionMeta } from "../types.ts";

export interface ObserveRow {
  key: string;
  title: string;
  who: string;
  project: string;
  lastAt: number;
  tone: "run" | "";
  status: string;
  tag: string;
  cwd?: string;
}

const norm = (s: unknown) => String(s || "").trim().replace(/\s+/g, " ").slice(0, 60);
/** 去掉「其实就是 Ownward 任务」的外部会话（旧 web externalSessions）：terminal 已认领的 + 首条 user 消息与任务原文同头的 */
function externalSessions(list: CcSessionMeta[], tasks: { task?: unknown; ccSessionId?: unknown }[]): CcSessionMeta[] {
  const claimed = new Set(tasks.map((x) => String(x.ccSessionId || "")).filter(Boolean));
  const heads = new Set(tasks.map((x) => norm(x.task)).filter(Boolean));
  const seen = new Set<string>();
  return list.filter((s) => {
    const last = s.id.startsWith("agy:") ? (s.id.split(":").at(-1) || s.id) : (s.id.split("/").pop() || s.id);
    if (claimed.has(last) || claimed.has(s.id) || (s.firstUser && heads.has(norm(s.firstUser))) || seen.has(s.id)) return false;
    seen.add(s.id);
    return true;
  });
}

export function observeRows(list: CcSessionMeta[], tasks: Parameters<typeof externalSessions>[1]): ObserveRow[] {
  return externalSessions(list, tasks).map((s): ObserveRow => {
    const isAgyApp = (s.kind === "agy" || s.id.startsWith("agy:")) && (s.source === "app" || s.id.startsWith("agy:app:"));
    const readOnly = Boolean(s.readOnly || isAgyApp);
    return {
      key: `cc:${s.id}`, title: s.title || s.project || s.id, who: isAgyApp && !s.cwd ? "Antigravity App" : (s.project || "?"), project: s.project, lastAt: s.mtime || 0,
      tone: s.active ? "run" : "", status: s.active ? "正在写入" : readOnly ? "桌面端会话，仅支持只读旁观" : "外部会话，只读旁观",
      tag: s.kind === "codex" ? "旁观 · codex" : isAgyApp ? "旁观 · Antigravity App" : s.kind === "agy" ? "旁观 · agy" : "旁观 · Claude Code", cwd: s.cwd,
    };
  });
}
