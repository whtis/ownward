// 记忆按需取（P3，2026-11-03）：首条消息只带和这件事相关的那几条，其余给目录，agent 用 Read 按路径去读原文。
// 以前不管任务问什么都按固定顺序塞：原则、决策、待办、README、近期日志——生产上信封中位数 7128 字，任务原文中位数 247 字。
// 相关性用最朴素的办法：任务原文切成词（英文单词 + 中文二字词），数每条记忆命中了几个。确定性、零依赖、可单测；
// 挑错了的代价只是少带一条，agent 还能按目录去读。
const STOP_ASCII = new Set(["the", "and", "for", "with", "that", "this", "from", "into", "have", "has", "are", "was", "not", "but", "you", "your", "can", "all", "any", "use", "via", "http", "https", "www", "com"]);
// 中文二字词里几乎每段话都有的那些：留着它们，任何记忆都能「命中」
const STOP_CJK = new Set("一下 这个 那个 什么 怎么 可以 需要 我们 你们 他们 是否 已经 现在 然后 因为 所以 如果 还是 没有 一个 进行 问题 看看 帮我 处理 一些 这些 那些 这样 那样 时候 的话 自己 就是 不是 还有 以及 或者 并且 但是 而且 要求 为了 之后 之前 里面 上面 下面 这里 那里 知道 觉得 应该 能够 一起 其他 其它 所有 每个 告诉 看下 一点 东西 地方 时间 今天 明天 昨天".split(" "));

/** 任务原文 → 关键词集合 */
export function queryTokens(text: string): Set<string> {
  const out = new Set<string>(), s = String(text || "").toLowerCase();
  for (const w of s.match(/[a-z][a-z0-9_.\-/]{2,}/g) ?? []) { const t = w.replace(/[.\-/]+$/, ""); if (t.length >= 3 && !STOP_ASCII.has(t)) out.add(t); }
  for (const run of s.match(/[一-鿿]{2,}/g) ?? []) for (let i = 0; i + 2 <= run.length; i++) { const bi = run.slice(i, i + 2); if (!STOP_CJK.has(bi)) out.add(bi); }
  return out;
}
/** 命中分：英文词（函数名、表名、接口名这类标识符）算 2 分，中文二字词算 1 分。
 *  中文二字词是滑窗切的，问题一长就一大串，单个命中是弱信号；一个具体的标识符命中就够格 */
export function relevance(text: string, tokens: ReadonlySet<string>): number {
  if (!tokens.size) return 0;
  const s = String(text || "").toLowerCase();
  let n = 0;
  for (const t of tokens) if (s.includes(t)) n += /^[a-z]/.test(t) ? 2 : 1;
  return n;
}
/** markdown 列表拆成条目（「- 」开头一条，缩进的续行归上一条）。不是列表的按空行分段 */
export function splitEntries(md: string): string[] {
  const body = String(md || "").replace(/^---\n[\s\S]*?\n---\n/, "").replace(/<!-- auto:[a-z0-9-]+ -->/g, "").trim();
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
/** 挑最相关的几条装进预算：分数 > 0 才要，同分的保持原顺序（新写的通常在前或在后，人写的顺序就是重要性）。返回挑中的和没挑的条数 */
/** 算「相关」的最低命中数：问题长（关键词多）时只沾一个字不算，不然什么都能挑进来 */
export function minHits(tokens: ReadonlySet<string>): number { return tokens.size >= 6 ? 2 : 1; }
export function pickRelevant(entries: readonly string[], tokens: ReadonlySet<string>, cap: number, max = 5): { picked: string[]; rest: number } {
  const need = minHits(tokens);
  const scored = entries.map((e, i) => ({ e, i, s: relevance(e, tokens) })).filter((x) => x.s >= need).sort((a, b) => b.s - a.s || a.i - b.i);
  const picked: string[] = []; let left = cap;
  for (const x of scored) {
    if (picked.length >= max) break;
    const t = x.e.length > 400 ? `${x.e.slice(0, 400)}…` : x.e;
    if (t.length > left) continue;
    picked.push(t); left -= t.length + 1;
  }
  return { picked, rest: entries.length - picked.length };
}
/** README 里「现状」「已知陷阱」这两节：项目的当前事实和别再踩的坑，不管问什么都该带 */
export function coreSections(readme: string, cap: number): string {
  const body = String(readme || "").replace(/^---\n[\s\S]*?\n---\n/, "");
  const parts: string[] = [];
  for (const m of body.matchAll(/^(#{2,3})\s*(现状|当前状态|已知陷阱|陷阱|注意事项)[^\n]*\n([\s\S]*?)(?=^#{1,3}\s|(?![\s\S]))/gm)) {
    const text = m[3].trim();
    if (text && !/^[（(].*[)）]$/.test(text)) parts.push(`**${m[2]}**\n${text}`);
  }
  const out = parts.join("\n\n");
  return out.length > cap ? `${out.slice(0, cap)}…` : out;
}
