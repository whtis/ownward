// 版本绑定的是用户实际看到的文件补丁（同一 HEAD 上的未提交编辑也会改变它）。
// 版本只用于识别，不代替逐行核对。旧版重复片段不能靠「最近一行」猜位置。
import type { DiffFile, DiffHunk } from "../conversation/diff.ts";
import type { t as translate } from "../i18n.ts";

export type Span = { file: DiffFile; hunk: DiffHunk; start: number; end: number };
export type Anchor = { path: string; version: string; range: string; lines: string[]; repeated?: true };
export type Note = { id: string; anchor: Anchor; comment: string };
export type Match = { state: "exact" | "moved"; span: Span } | { state: "missing" | "ambiguous"; span?: undefined };

const versions = new WeakMap<DiffFile, string>();
export function patchVersion(file: DiffFile): string {
  const cached = versions.get(file);
  if (cached) return cached;
  let a = 2166136261, b = 5381;
  const text = JSON.stringify(file.hunks);
  for (let i = 0; i < text.length; i++) {
    const n = text.charCodeAt(i);
    a = Math.imul(a ^ n, 16777619);
    b = Math.imul(b, 33) ^ n;
  }
  const version = [a, b].map((n) => (n >>> 0).toString(16).padStart(8, "0")).join("");
  versions.set(file, version);
  return version;
}

function* occurrences(file: DiffFile, lines: string[]): Generator<Span> {
  if (!lines.length) return;
  for (const hunk of file.hunks) {
    const last = hunk.lines.length - lines.length;
    for (let start = 0; start <= last; start++) {
      if (lines.every((s, i) => s === hunk.lines[start + i].t + hunk.lines[start + i].text))
        yield { file, hunk, start, end: start + lines.length - 1 };
    }
  }
}

function lineRange({ hunk, start, end }: Span) {
  const lines = hunk.lines.slice(start, end + 1);
  // 同一个选区可以同时包含删行和增行。分别列出旧 / 新两侧的区间，保留补丁顺序。
  const range = (side: "oldNo" | "newNo", sign: string) => {
    const ns = lines.map((l) => l[side]).filter((n): n is number => n != null);
    return ns.length ? sign + ns[0] + (ns.length > 1 ? "–" + ns.at(-1) : "") : "";
  };
  return [range("oldNo", "-"), range("newNo", "+")].filter(Boolean).join(" ");
}

export function anchorOf(span: Span): Anchor {
  const { file, hunk, start, end } = span;
  const lines = hunk.lines.slice(start, end + 1).map((l) => l.t + l.text);
  const hits = occurrences(file, lines);
  hits.next();
  return {
    path: file.path, version: patchVersion(file), range: lineRange(span), lines,
    ...(!hits.next().done || file.truncated ? { repeated: true } : {}),
  };
}

export function locate(anchor: Anchor, files: DiffFile[]): Match {
  let found: Span | undefined;
  for (const file of files) {
    if (file.path !== anchor.path) continue;
    const same = patchVersion(file) === anchor.version;
    for (const span of occurrences(file, anchor.lines)) {
      if (same) {
        if (lineRange(span) === anchor.range) return { state: "exact", span };
        continue;
      }
      if (found || anchor.repeated) return { state: "ambiguous" };
      found = span;
    }
  }
  if (!found) return { state: "missing" };
  // 空白、单个括号等即使只出现一次，移位后也不足以认定为同一处。
  return !found.file.truncated && anchor.lines.some((l) => /[\p{L}\p{N}_]/u.test(l.slice(1)))
    ? { state: "moved", span: found } : { state: "ambiguous" };
}

export function reviewText(sessionId: string, notes: Note[], files: DiffFile[], t: typeof translate): string | null {
  const parts = [t("请在本会话 {0} 一次处理以下 {1} 条批注，逐项说明改动和验证结果。代码片段仅供定位。", sessionId, notes.length)];
  for (const [i, note] of notes.entries()) {
    const { span } = locate(note.anchor, files);
    if (!span) return null;
    const { path, version, range, lines } = anchorOf(span);
    const header = t("{0}. {1} {2} · 补丁 {3}", i + 1, path, range, version);
    parts.push([header, ...lines.map((l) => "> " + l), note.comment].join("\n"));
  }
  return parts.join("\n\n");
}
