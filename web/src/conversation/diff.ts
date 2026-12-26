// 统一 diff 的纯解析（面板「改动」页用；不碰 DOM，diff.test.ts 直接测）。
// 输入是 /api/dev/repo/diff（git diff <base>，前面可能有一行「=== 任务全量改动 … ===」、后面可能有「=== 未跟踪的新文件 ===」段）
// 或 /api/gh/pr/diff 的原文。只认 `diff --git a/x b/x` 起的文件块与 `@@ -a,b +c,d @@` 起的 hunk；认不出的行当上下文，宁可多画不丢。
// 行号按 hunk 头推：新文件侧的行号给「评论这一行」拼 `> 文件:行`。

export type DiffLine = { t: "+" | "-" | " "; text: string; oldNo: number | null; newNo: number | null };
export type DiffHunk = { header: string; oldStart: number; newStart: number; lines: DiffLine[] };
export type DiffFile = { path: string; oldPath: string; add: number; del: number; hunks: DiffHunk[]; binary: boolean; untracked: boolean; truncated?: boolean; status: "modified" | "added" | "deleted" | "renamed" | "untracked" };
export type DiffStat = { files: number; add: number; del: number };

export function parseUnifiedDiff(text: string): DiffFile[] {
  const out: DiffFile[] = [];
  const lines = String(text || "").split("\n");
  let f: DiffFile | null = null, h: DiffHunk | null = null, oldNo = 0, newNo = 0, untrackedMode = false;
  for (const raw of lines) {
    const line = raw.replace(/\r$/, "");
    if (/^=== 未跟踪的新文件 ===/.test(line)) { untrackedMode = true; f = null; h = null; continue; }
    if (untrackedMode) {
      const p = line.trim();
      if (p && !p.startsWith("…")) out.push({ path: p, oldPath: p, add: 0, del: 0, hunks: [], binary: false, untracked: true, status: "untracked" });
      continue;
    }
    if (line.startsWith("=== ")) continue;   // 服务端加的标题行
    const dg = /^diff --git (?:"?a\/[^"]*"?|a\/\S+) (.*)$/.exec(line);
    if (dg) {
      const parts = line.slice("diff --git ".length);
      // Git 默认不为普通空格加引号。「src b/x」不能被最后一个 b/ 截成「x」。
      const same = /^a\/(.+) b\/\1$/.exec(parts);
      const m = /(?:^|\s)(?:"b\/(.*)"|b\/(\S+))\s*$/.exec(parts);
      const path = same?.[1] ?? (m ? (m[1] ?? m[2] ?? "") : parts.split(" b/").pop() || parts);
      f = { path, oldPath: path, add: 0, del: 0, hunks: [], binary: false, untracked: false, status: "modified" };
      out.push(f); h = null;
      continue;
    }
    if (!f) continue;
    if (/^new file mode/.test(line)) { f.status = "added"; continue; }
    if (/^deleted file mode/.test(line)) { f.status = "deleted"; continue; }
    if (/^rename from /.test(line)) { f.oldPath = line.slice("rename from ".length); f.status = "renamed"; continue; }
    if (/^rename to /.test(line)) { f.path = line.slice("rename to ".length); continue; }
    if (/^Binary files /.test(line)) { f.binary = true; continue; }
    if ((!h && (/^--- /.test(line) || /^\+\+\+ /.test(line))) || /^index /.test(line) || /^(old|new) mode/.test(line) || /^similarity index/.test(line)) continue;
    const hh = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(line);
    if (hh) {
      oldNo = Number(hh[1]); newNo = Number(hh[3]);
      h = { header: line, oldStart: oldNo, newStart: newNo, lines: [] };
      f.hunks.push(h);
      continue;
    }
    if (line.startsWith("…(")) { f.truncated = true; continue; }
    if (!h || !line) continue; // 服务端尾注和分隔空行不能成为批注目标
    if (line.startsWith("\\")) continue;   // "\ No newline at end of file"
    const c = line[0];
    if (c === "+") { h.lines.push({ t: "+", text: line.slice(1), oldNo: null, newNo: newNo++ }); f.add++; }
    else if (c === "-") { h.lines.push({ t: "-", text: line.slice(1), oldNo: oldNo++, newNo: null }); f.del++; }
    else h.lines.push({ t: " ", text: line.slice(1), oldNo: oldNo++, newNo: newNo++ });
  }
  return out;
}

export function diffStatOf(files: Pick<DiffFile, "add" | "del">[]): DiffStat {
  return files.reduce<DiffStat>((s, f) => ({ files: s.files + 1, add: s.add + f.add, del: s.del + f.del }), { files: 0, add: 0, del: 0 });
}

/** `git diff --stat` 最后那行「3 files changed, 31 insertions(+), 2 deletions(-)」→ 数字；认不出返回 null（不画，不编） */
export function parseStatLine(stat: string): DiffStat | null {
  const line = String(stat || "").split("\n").map((l) => l.trim()).filter(Boolean).at(-1) || "";
  const m = /(\d+) files? changed(?:, (\d+) insertions?\(\+\))?(?:, (\d+) deletions?\(-\))?/.exec(line);
  if (!m) return null;
  return { files: Number(m[1]), add: Number(m[2] || 0), del: Number(m[3] || 0) };
}

/** 「评论这一行」塞进输入框的引用：`> 文件:行\n`（没有新行号的删除行用旧行号） */
export function quoteLine(path: string, line: DiffLine | null, hunk?: DiffHunk | null): string {
  const no = line ? (line.newNo ?? line.oldNo) : hunk?.newStart ?? null;
  return no === null || no === undefined ? `> ${path}\n` : `> ${path}:${no}\n`;
}

/** PR 地址 → owner/repo（/api/gh/pr/diff 要的 repo 参数）；认不出返回 "" */
export function repoSlugOf(url: string | undefined | null): string {
  const m = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/\d+/.exec(String(url || ""));
  return m ? m[1]! : "";
}
