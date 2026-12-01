import { closeSync, existsSync, openSync, readSync, statSync } from "fs";
import { join } from "path";
import { formatAskToolBrief, normalizeAskQuestions, unquoteTranscriptToolArgs } from "../../ask-questions.ts";
import { userHome } from "../../host-homes.ts";
import type { RunnerHistoryMessage } from "../../runner/server.ts";
import { stripRoleContext } from "../../role-context.ts";

const MAX_READ_BYTES = 8 * 1024 * 1024, MAX_MESSAGES = 100, MAX_TEXT = 32_000, MAX_HISTORY_BYTES = 768 * 1024;
const marker = (text: string): RunnerHistoryMessage[] => [{ role: "system", name: "history", text }];

function trimHistoryByBytes(messages: RunnerHistoryMessage[]): RunnerHistoryMessage[] {
  const recent = messages.slice(-MAX_MESSAGES);
  const kept: RunnerHistoryMessage[] = [];
  let used = 2;
  for (let i = recent.length - 1; i >= 0; i--) {
    const item = recent[i]!;
    const bytes = Buffer.byteLength(JSON.stringify(item)) + 2;
    if (kept.length > 0 && used + bytes > MAX_HISTORY_BYTES) break;
    kept.push(item);
    used += bytes;
  }
  return kept.reverse();
}

function chunk(path: string, from: number, length: number): string {
  const fd = openSync(path, "r");
  try {
    const out = Buffer.alloc(length), read = readSync(fd, out, 0, length, from);
    return out.subarray(0, read).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

function boundedLines(path: string, maxBytes = MAX_READ_BYTES): string[] {
  const size = statSync(path).size, from = Math.max(0, size - maxBytes);
  let value = chunk(path, from, size - from);
  if (from) value = value.slice(value.indexOf("\n") + 1);
  return value.split("\n").filter(Boolean);
}

/** agy 的 transcript.jsonl 把用户原话包在 <USER_REQUEST>...</USER_REQUEST> 并在后面附带 <ADDITIONAL_METADATA> 等系统块；
 *  必须先取出 <USER_REQUEST> 内部正文，再调 stripRoleContext 拆角色记忆信封 */
export function unwrapAgyUserContent(raw: string): string {
  const m = raw.match(/<USER_REQUEST>\r?\n?([\s\S]*?)\r?\n?<\/USER_REQUEST>/);
  const body = m ? m[1]! : raw;
  return stripRoleContext(body).trim();
}

export function loadAgyFullContentByStep(fullPath: string, maxBytes = MAX_READ_BYTES): Map<number, string> {
  const map = new Map<number, string>();
  if (!existsSync(fullPath)) return map;
  try {
    for (const line of boundedLines(fullPath, maxBytes)) {
      try {
        const e = JSON.parse(line);
        if (Number.isInteger(e?.step_index) && typeof e?.content === "string") map.set(e.step_index, e.content);
      } catch { /* ignore malformed lines in full transcript */ }
    }
  } catch { /* fallback to compact transcript */ }
  return map;
}

export function readAgyTranscript(nativeRef: string, home = userHome()): RunnerHistoryMessage[] {
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(nativeRef) || nativeRef.includes("..")) throw new Error("Antigravity nativeRef 非法");
  try {
    const logDir = join(home, ".gemini", "antigravity-cli", "brain", nativeRef, ".system_generated", "logs");
    const path = join(logDir, "transcript.jsonl");
    if (!existsSync(path)) throw new Error("原生 transcript 不存在");
    const out: RunnerHistoryMessage[] = [];
    let fullByStep: Map<number, string> | null = null;
    const resolveContent = (e: any): string => {
      if (Array.isArray(e?.truncated_fields) && e.truncated_fields.includes("content") && Number.isInteger(e?.step_index)) {
        fullByStep ??= loadAgyFullContentByStep(join(logDir, "transcript_full.jsonl"));
        const full = fullByStep.get(e.step_index);
        if (typeof full === "string" && full) return full;
      }
      return typeof e?.content === "string" ? e.content : "";
    };
    let invalid = 0;
    for (const line of boundedLines(path)) {
      let e: any;
      try { e = JSON.parse(line); } catch { invalid++; continue; }
      const ts = typeof e?.created_at === "string" ? e.created_at : undefined;
      if (e?.type === "USER_INPUT" && typeof e.content === "string") {
        const value = unwrapAgyUserContent(resolveContent(e));
        if (value) out.push({ role: "user", text: value.slice(0, MAX_TEXT), ...(ts ? { ts } : {}) });
      } else if (e?.type === "PLANNER_RESPONSE") {
        const content = resolveContent(e);
        if (content.trim()) {
          out.push({ role: "assistant", text: content.trim().slice(0, MAX_TEXT), ...(ts ? { ts } : {}) });
        }
        if (Array.isArray(e.tool_calls)) {
          for (let idx = 0; idx < e.tool_calls.length; idx++) {
            const call = e.tool_calls[idx];
            if (!call || typeof call !== "object" || call.name !== "ask_question") continue;
            const args = unquoteTranscriptToolArgs(call.args);
            const questions = normalizeAskQuestions(args);
            if (!questions) continue;
            const id = typeof call.id === "string" && call.id.trim() ? call.id.trim().slice(0, 128) : `tx-ask-${e.step_index ?? out.length}-${idx}`;
            out.push({
              role: "tool",
              name: "AskUserQuestion",
              text: formatAskToolBrief(questions),
              askUser: { id, questions },
              ...(ts ? { ts } : {}),
            });
          }
        }
      }
    }
    if (!out.length) return marker(invalid ? "⚠️ Antigravity 历史记录损坏，未能恢复可显示消息" : "Antigravity 历史记录中没有可显示消息");
    return trimHistoryByBytes(out);
  } catch (error) {
    return marker(`⚠️ Antigravity 历史读取失败：${error instanceof Error ? error.message : "未知错误"}`);
  }
}
