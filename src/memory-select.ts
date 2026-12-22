// 记忆按需取（P3，2026-11-03）：首条消息只带和这件事相关的那几条，其余给目录，agent 用 Read 按路径去读原文。
// 以前不管任务问什么都按固定顺序塞：原则、决策、待办、README、近期日志——生产上信封中位数 7128 字，任务原文中位数 247 字。
// 相关性用最朴素的办法：任务原文切成词（英文单词 + 中文二字词），数每条记忆命中了几个。确定性、零依赖、可单测；
// 挑错了的代价只是少带一条，agent 还能按目录去读。
const STOP_ASCII = new Set(["the", "and", "for", "with", "that", "this", "from", "into", "have", "has", "are", "was", "not", "but", "you", "your", "can", "all", "any", "use", "via", "http", "https", "www", "com"]);
// 中文二字词里几乎每段话都有的那些：留着它们，任何记忆都能「命中」
const STOP_CJK = new Set("一下 这个 那个 什么 怎么 可以 需要 我们 你们 他们 是否 已经 现在 然后 因为 所以 如果 还是 没有 一个 进行 问题 看看 帮我 处理 一些 这些 那些 这样 那样 时候 的话 自己 就是 不是 还有 以及 或者 并且 但是 而且 要求 为了 之后 之前 里面 上面 下面 这里 那里 知道 觉得 应该 能够 一起 其他 其它 所有 每个 告诉 看下 一点 东西 地方 时间 今天 明天 昨天".split(" "));

const HIDDEN_MARK_RE = /\s*<!--\s*(?:auto|cand|src):[^\s>]+?\s*-->/g;

/** 任务原文 → 关键词集合 */
export function queryTokens(text: string): Set<string> {
  const out = new Set<string>(), s = String(text || "").toLowerCase();
  for (const w of s.match(/[a-z][a-z0-9_.\-/]{2,}/g) ?? []) { const t = w.replace(/[.\-/]+$/, ""); if (t.length >= 3 && !STOP_ASCII.has(t)) out.add(t); }
  for (const run of s.match(/[一-鿿]{2,}/g) ?? []) for (let i = 0; i + 2 <= run.length; i++) { const bi = run.slice(i, i + 2); if (!STOP_CJK.has(bi)) out.add(bi); }
  return out;
}
/** 命中分：英文词（函数名、表名、接口名这类标识符）算 2 分，中文二字词算 1 分。 */
export function relevance(text: string, tokens: ReadonlySet<string>): number {
  if (!tokens.size) return 0;
  const s = String(text || "").toLowerCase();
  let n = 0;
  for (const t of tokens) if (s.includes(t)) n += /^[a-z]/.test(t) ? 2 : 1;
  return n;
}
/** markdown 列表拆成条目（「- 」开头一条，缩进的续行归上一条）。不是列表的按空行分段 */
export function splitEntries(md: string): string[] {
  const body = String(md || "").replace(/^---\n[\s\S]*?\n---\n?/, "").replace(HIDDEN_MARK_RE, "").trim();
  if (!body) return [];
  const lines = body.split("\n"), out: string[] = [];
  if (lines.some((l) => /^[-*]\s/.test(l))) {
    for (const l of lines) {
      if (/^[-*]\s/.test(l)) out.push(l);
      else if (out.length && (/^\s/.test(l) || !l.trim()) && !/^#/.test(l)) out[out.length - 1] += `\n${l}`;
    }
    return out.map((x) => x.trimEnd()).filter(Boolean);
  }
  return body.split(/\n\s*\n/).map((x) => x.trim()).filter((x) => x && !/^#+\s/.test(x));
}

/** 压缩带来源/证据的条目：先保住正文 + 简短来源（去掉冗长的缩进证据行），避免长证据把高相关决策整条挤掉 */
export function compactEntry(entry: string, maxLen: number): string {
  const clean = entry.replace(HIDDEN_MARK_RE, "").trim();
  if (clean.length <= maxLen) return clean;
  const lines = clean.split("\n");
  if (lines.length > 1) {
    const withoutEvidence = lines.filter((l, i) => i === 0 || !/^\s+[-*]\s*证据[：:]/.test(l)).join("\n").trim();
    if (withoutEvidence.length <= maxLen) return withoutEvidence;
    const head = lines[0].trim();
    const srcLine = lines.find((l, i) => i > 0 && /^\s+[-*]\s*来源[：:]/.test(l));
    if (srcLine) {
      const shortSrc = srcLine.trim().replace(/^[-*]\s*来源[：:]\s*/, "").split("·")[0].trim();
      const candidate = shortSrc ? `${head}\n  - 来源：${shortSrc}` : head;
      if (candidate.length <= maxLen) return candidate;
    }
    if (head.length <= maxLen) return head;
    return `${head.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
  }
  return `${clean.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

/** 算「相关」的最低命中数：问题长（关键词多）时只沾一个字不算，不然什么都能挑进来 */
export function minHits(tokens: ReadonlySet<string>): number { return tokens.size >= 6 ? 2 : 1; }

/** 挑最相关的几条装进预算：分数 >= need 才要，同分保持原顺序。
 *  结构化条目先去掉长证据行再装入，仍超剩余预算且剩余预算 >= minClipLen(80) 时裁剪正文而非静默跳过。 */
export function pickRelevant(
  entries: readonly string[],
  tokens: ReadonlySet<string>,
  cap: number,
  max = 5,
  opts?: { minClipLen?: number },
): { picked: string[]; rest: number } {
  const need = minHits(tokens);
  const minClipLen = opts?.minClipLen ?? 80;
  const scored = entries.map((e, i) => ({ e, i, s: relevance(e, tokens) })).filter((x) => x.s >= need).sort((a, b) => b.s - a.s || a.i - b.i);
  const picked: string[] = []; let left = cap;
  for (const x of scored) {
    if (picked.length >= max || left <= 0) break;
    const raw = x.e.replace(HIDDEN_MARK_RE, "").trim();
    const itemCap = Math.min(400, left);
    let t = raw;
    if (t.length > itemCap) {
      const lines = raw.split("\n");
      if (lines.length > 1) {
        const noEv = lines.filter((l, i) => i === 0 || !/^\s+[-*]\s*证据[：:]/.test(l)).join("\n").trim();
        if (noEv.length <= itemCap) t = noEv;
        else if (left >= minClipLen) t = compactEntry(raw, itemCap);
        else continue;
      } else if (left >= minClipLen) {
        t = compactEntry(raw, itemCap);
      } else {
        continue;
      }
    }
    if (!t || t.length > left) continue;
    picked.push(t); left -= t.length + 1;
  }
  return { picked, rest: entries.length - picked.length };
}

export interface ReadmeCoreParts {
  overview: string;
  legacyStatus: string;
  pitfalls: string;
}

/** 仅精确过滤已知的新旧骨架占位行，绝不误删真实括号警告（如「（项目当前状态未确认前禁止部署）」，P2-02） */
const KNOWN_PLACEHOLDER_LINES = new Set([
  "(项目当前状态)",
  "（项目当前状态）",
  "(项目当前状态、入口、未决问题——人和 AI 共同维护，这是项目唯一真相)",
  "（项目当前状态、入口、未决问题——人和 AI 共同维护，这是项目唯一真相）",
  "(项目定位、架构与入口——由人维护；当前进展由 status.md 自动更新，决策记入 decisions.md)",
  "（项目定位、架构与入口——由人维护；当前进展由 status.md 自动更新，决策记入 decisions.md）",
]);
const isSkeletonPlaceholderLine = (line: string) => KNOWN_PLACEHOLDER_LINES.has(line.trim());

function cleanSectionText(lines: string[]): string {
  const kept = lines.filter((l) => !isSkeletonPlaceholderLine(l));
  return kept.join("\n").trim();
}

/** 解析 README.md 的三类核心段落（P2-02）：
 *  - 跳过 frontmatter 与代码围栏；
 *  - 按标题层级维护归属：进入 `## 已知陷阱` 后，其下的 `### 部署` 等子标题与正文继续留在 pitfalls 内，
 *    只有同级或更高级标题（level <= activeLevel）才结束该章节；
 *  - 仅剥离明确的骨架占位文本，不误删普通括号提示。 */
export function extractReadmeCoreParts(readme: string): ReadmeCoreParts {
  const body = String(readme || "").replace(/\r\n/g, "\n").replace(/^---\n[\s\S]*?\n---\n?/, "");
  const lines = body.split("\n");
  let fenceChar = "", fenceLen = 0;
  let currentKind: "lead" | "overview" | "status" | "pitfalls" | "other" = "lead";
  let currentLevel = 1;
  const buckets: Record<"overview" | "status" | "pitfalls", string[]> = { overview: [], status: [], pitfalls: [] };

  for (const line of lines) {
    const trimmed = line.trimStart();
    const fence = trimmed.match(/^(`{3,}|~{3,})/);
    if (fence) {
      const ch = fence[1][0], n = fence[1].length;
      if (!fenceChar) { fenceChar = ch; fenceLen = n; }
      else if (ch === fenceChar && n >= fenceLen && trimmed.slice(n).trim() === "") { fenceChar = ""; fenceLen = 0; }
      if (currentKind === "overview" || currentKind === "status" || currentKind === "pitfalls") buckets[currentKind].push(line);
      continue;
    }
    if (!fenceChar) {
      const h = line.match(/^ {0,3}(#{1,6})\s+(.+?)\s*$/);
      if (h) {
        const level = h[1].length;
        const title = h[2].replace(/\s+#+\s*$/, "").trim();
        if (level === 1) {
          currentKind = "lead";
          currentLevel = 1;
          continue;
        }
        // 已在某核心章节内遇到更深子标题（例如 ## 已知陷阱 下的 ### 部署）：原样保留在该章节里！
        if ((currentKind === "overview" || currentKind === "status" || currentKind === "pitfalls") && level > currentLevel) {
          buckets[currentKind].push(line);
          continue;
        }
        if (/^(现状|当前状态)(?:$|\s|[（(·:：-])/.test(title)) { currentKind = "status"; currentLevel = level; }
        else if (/^(已知陷阱|陷阱|注意事项)(?:$|\s|[（(·:：-])/.test(title)) { currentKind = "pitfalls"; currentLevel = level; }
        else if (/^(定位与架构|定位|架构|概述|简介|入口|项目定位|架构与入口)(?:$|\s|[（(·:：-])/.test(title)) { currentKind = "overview"; currentLevel = level; }
        else { currentKind = "other"; currentLevel = level; }
        continue;
      }
    }
    if (currentKind === "lead") {
      if (line.trim() && !line.trim().startsWith(">")) buckets.overview.push(line);
    } else if (currentKind === "overview" || currentKind === "status" || currentKind === "pitfalls") {
      buckets[currentKind].push(line);
    }
  }
  return {
    overview: cleanSectionText(buckets.overview),
    legacyStatus: cleanSectionText(buckets.status),
    pitfalls: cleanSectionText(buckets.pitfalls),
  };
}

const clipSection = (s: string, cap: number) => (cap <= 0 ? "" : s.length > cap ? `${s.slice(0, Math.max(1, cap - 1)).trimEnd()}…` : s);

/** README 里「现状」「已知陷阱」这两节：独立分配预算，避免超长现状把已知陷阱挤没（保底 40% 给已知陷阱） */
export function coreSections(readme: string, cap: number): string {
  const { legacyStatus, pitfalls } = extractReadmeCoreParts(readme);
  if (!legacyStatus && !pitfalls) return "";
  if (legacyStatus && !pitfalls) return clipSection(`**现状**\n${legacyStatus}`, cap);
  if (!legacyStatus && pitfalls) return clipSection(`**已知陷阱**\n${pitfalls}`, cap);

  const sep = "\n\n";
  const usable = Math.max(0, cap - sep.length);
  const fullStatus = `**现状**\n${legacyStatus}`;
  const fullPitfalls = `**已知陷阱**\n${pitfalls}`;
  if (fullStatus.length + fullPitfalls.length <= usable) return `${fullStatus}${sep}${fullPitfalls}`;

  const pitfallFloor = Math.min(fullPitfalls.length, Math.max(Math.floor(usable * 0.4), Math.min(180, usable)));
  const statusCap = Math.max(0, usable - pitfallFloor);
  const statusOut = clipSection(fullStatus, statusCap);
  const pitfallCap = Math.max(0, usable - statusOut.length);
  const pitfallOut = clipSection(fullPitfalls, pitfallCap);
  return [statusOut, pitfallOut].filter(Boolean).join(sep);
}
