// 旁观列表（「全部」里的 CC / Codex 行）的标题与项目名（W8 A4）。cc-sessions.ts / codex-sessions.ts 共用，纯函数、有单测。
//
// 生产里旁观行的标题是 UUID、「(codex 会话)」、「# AGENTS.md instructions for …」，项目是 hashDir 原文——
// 原因都在「首条 user 文本」怎么认：
//   ① CC 的首条 user 常是 <command-name>/effort</command-name>、<local-command-stdout>…，以前以 < 开头就整条丢掉、
//      后面的人话又在 24KB 读窗之外 → 没有 firstUser → 标题退成文件名 UUID；
//   ② Codex 把 AGENTS.md 说明和 <environment_context> 当 user 消息注入，被当成了人话。
// 这里统一：剥掉开头的 <tag>…</tag> 块、[Image #n] 占位，注入说明整条不算；真没有人话才退回「<项目> 的会话」。
import { existsSync } from "fs";
import { posix, win32 } from "path";
import { stripRoleContext } from "./role-context.ts";
import { clipSmart, firstClauseOf } from "./headline-clip.ts";

/** 注入给 agent 的说明（不是人说的）：Codex 的 AGENTS.md / 用户说明、环境上下文 */
const INJECTED = /^(# AGENTS\.md instructions for |<(environment_context|user_instructions|permissions instructions)\b)/;

/** CC / Codex 的脚手架标签：开头是它们、又没闭合（多半是读窗切断的半截）也不当人话 */
const SCAFFOLD = /^<(system-reminder|command-name|command-message|command-args|local-command-[\w-]+|task-notification|environment_context|user_instructions|user-prompt-submit-hook|ownward-[\w-]+)\b/;

/** 开头那个成对的 <name …>…</name> 块有多长：同名嵌套按深度配对（`<foo>outer <foo>inner</foo> tail</foo>` 整块）；自闭合 <name/> 算一块；配不上 → 0 */
function leadingBlock(t: string): number {
  const open = /^<([A-Za-z][\w:-]*)\b[^>]*?(\/?)>/.exec(t);
  if (!open) return 0;
  if (open[2]) return open[0].length;
  const name = open[1]!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), re = new RegExp(`<(/?)${name}\\b[^>]*?(/?)>`, "g");
  re.lastIndex = open[0].length;
  let depth = 1;
  for (let m = re.exec(t); m; m = re.exec(t)) {
    if (m[2]) continue;               // 同名自闭合不改深度
    depth += m[1] ? -1 : 1;
    if (!depth) return m.index + m[0].length;
  }
  return 0;
}

/** 一条 user 文本里人真正说的话：拆角色信封，剥开头完整闭合的 <tag>…</tag> 块（同名嵌套按深度配对）、[Image #n]；
 *  剥不动就原样保留（「<br> 你好」「a < b 怎么比较」是真话，W8 评审 LOW）——只有开头是没闭合的脚手架标签、注入说明、单独一个斜杠命令才算没有人话 */
export function humanText(raw: unknown): string {
  let t = stripRoleContext(String(raw ?? "")).trim();
  if (INJECTED.test(t)) return "";
  for (let i = 0; i < 20; i++) {
    const img = /^\[Image #\d+\]/.exec(t), n = img ? img[0].length : leadingBlock(t);
    if (!n) break;
    t = t.slice(n).trim();
  }
  // 单独一个斜杠命令（/compact、/clear）不是一句话；带参数的（「/tmp 满了怎么办」）照旧算真话（同 session-index isPreviewNoise 的口径）
  return SCAFFOLD.test(t) || INJECTED.test(t) || /^\/[A-Za-z][\w-]*$/.test(t) ? "" : t;
}

/** 列表上的标题：首问的第一子句，按工作页标题同一套规则截（headline-clip）；没有人话 → 「<项目> 的会话」，不再露 UUID */
export function sessionTitle(firstUser: string, project: string): string {
  return clipSmart(firstClauseOf(firstUser), 24).text || `${project || "目录未知"} 的会话`;
}

const HASHLIKE = /^[0-9a-f]{16,}$/i;
/** 发布快照 / 数据目录这些段不是项目名：取它们上面那一段 */
const NOISE = new Set(["data", "releases", "worktrees", ".worktrees", "tmp", "private", "var", "folders"]);

/**
 * 行内没有 cwd 时，从 ~/.claude/projects 的目录名（/ 和 . 都换成了 -，反解有损）推项目名：
 * 先按磁盘贪心还原路径（同名目录存在才认，「core-go-mono」这种带 - 的名字也还原得出），取最后一个有意义的段
 * （跳过哈希、data / releases 这类）；还原不出 → 「目录未知」。不把整串 hashDir 放出去。exists 可注入（单测）。
 */
const projectCache = new Map<string, string>();
export function projectFromHashDir(hashDir: string, exists: (p: string) => boolean = existsSync): string {
  // 只缓存走真磁盘的结果（单测注入 exists 不进缓存）：列表每 15s 重算一次，几十个会话各做一串 existsSync 不值得
  if (exists !== existsSync) return decodeHashDir(hashDir, exists);
  let v = projectCache.get(hashDir);
  if (v === undefined) { v = decodeHashDir(hashDir, exists); if (projectCache.size > 500) projectCache.clear(); projectCache.set(hashDir, v); }
  return v;
}
function decodeHashDir(hashDir: string, exists: (p: string) => boolean): string {
  const segs = String(hashDir || "").split("-");
  let at = "/";
  let startIdx = 1;
  let joinPath: typeof posix.join = posix.join;
  if (segs[0] === "" && segs.length >= 2) {
    at = "/";
    startIdx = 1;
    joinPath = posix.join;
  } else if (/^[A-Za-z]$/.test(segs[0] || "") && segs[1] === "" && segs.length >= 3) {
    at = `${segs[0]}:\\`;
    startIdx = 2;
    joinPath = win32.join;
  } else {
    return "目录未知";
  }
  const parts: string[] = [];
  for (let i = startIdx; i < segs.length;) {
    let hit = 0;
    // 最长优先：「private-ownward」不存在、「private」存在 → 认「private」；名字里带 - / . 的靠更长的组合认
    for (let j = segs.length; j > i && !hit; j--) {
      for (const name of [segs.slice(i, j).join("-"), segs.slice(i, j).join(".")]) {
        if (name && exists(joinPath(at, name))) { parts.push(name); at = joinPath(at, name); hit = j; break; }
      }
      // 隐藏目录：「-.worktrees」编码成 「--worktrees」，空段后面接名字
      if (!hit && segs[i] === "" && j > i + 1) {
        const name = `.${segs.slice(i + 1, j).join("-")}`;
        if (exists(joinPath(at, name))) { parts.push(name); at = joinPath(at, name); hit = j; }
      }
    }
    if (!hit) return "目录未知";
    i = hit;
  }
  const meaningful = parts.filter((p) => !HASHLIKE.test(p) && !NOISE.has(p));
  return meaningful.at(-1) || "目录未知";
}
