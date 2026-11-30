// 会话内 ask_question / AskUserQuestion 的结构化解析、摘要与 agy 兜底回显去重（零外部依赖，前后端同构口径）。
// 兼容两类输入：
//   1. Antigravity (agy acp) 内置 ask_question：{ questions: [{ question, options: ["(Recommended) ...", "..."], is_multi_select?: boolean }] }
//   2. Claude Code AskUserQuestion / Ownward ask_user：{ questions: [{ id?, header?, question, multiSelect?: boolean, options: [{ label, description?, recommended? }] }] }

export interface SessionAskOption {
  label: string;
  description: string;
  recommended?: true;
}

export interface SessionAskQuestion {
  id: string;
  question: string;
  header?: string;
  multiSelect?: true;
  options: SessionAskOption[];
}

export interface SessionAskCard {
  id: string;
  questions: SessionAskQuestion[];
}

const RECOMMENDED_PREFIX_RE = /^(?:\(\s*recommended\s*\)|（\s*recommended\s*）)\s*/i;
const MAX_QUESTIONS = 20;
const MAX_OPTIONS = 20;
const MAX_QUESTION_LEN = 500;
const MAX_HEADER_LEN = 40;
const MAX_LABEL_LEN = 500;
const MAX_DESC_LEN = 400;

const plain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** 解析选项文本开头的 `(Recommended)` 前缀，返回去掉冗余前缀后的干净文案与推荐标记 */
export function parseAskOptionLabel(raw: string): { label: string; recommended: boolean } {
  const trimmed = raw.trim();
  if (!trimmed) return { label: "", recommended: false };
  const match = RECOMMENDED_PREFIX_RE.exec(trimmed);
  if (!match) return { label: trimmed.slice(0, MAX_LABEL_LEN), recommended: false };
  const rest = trimmed.slice(match[0].length).trim();
  return { label: (rest || trimmed).slice(0, MAX_LABEL_LEN), recommended: true };
}

/** 归一化 ask_question / AskUserQuestion 的题目列表；无合法题目时返回 null */
export function normalizeAskQuestions(rawInput: unknown): SessionAskQuestion[] | null {
  const list = Array.isArray(rawInput)
    ? rawInput
    : plain(rawInput) && Array.isArray(rawInput.questions)
      ? rawInput.questions
      : null;
  if (!list || !list.length) return null;

  const out: SessionAskQuestion[] = [];
  const usedIds = new Set<string>();

  for (let i = 0; i < Math.min(list.length, MAX_QUESTIONS); i++) {
    const q = list[i];
    if (!plain(q)) continue;
    const question = typeof q.question === "string" ? q.question.trim().slice(0, MAX_QUESTION_LEN) : "";
    if (!question) continue;
    const rawOpts = Array.isArray(q.options) ? q.options : [];
    const options: SessionAskOption[] = [];
    const seenLabels = new Set<string>();

    for (let j = 0; j < Math.min(rawOpts.length, MAX_OPTIONS); j++) {
      const opt = rawOpts[j];
      if (typeof opt === "string") {
        const parsed = parseAskOptionLabel(opt);
        if (!parsed.label || seenLabels.has(parsed.label)) continue;
        seenLabels.add(parsed.label);
        options.push({
          label: parsed.label,
          description: "",
          ...(parsed.recommended ? { recommended: true as const } : {}),
        });
      } else if (plain(opt)) {
        const rawLabel = typeof opt.label === "string" ? opt.label : typeof opt.title === "string" ? opt.title : "";
        const parsed = parseAskOptionLabel(rawLabel);
        if (!parsed.label || seenLabels.has(parsed.label)) continue;
        seenLabels.add(parsed.label);
        const description = typeof opt.description === "string" ? opt.description.trim().slice(0, MAX_DESC_LEN) : "";
        const recommended = opt.recommended === true || parsed.recommended;
        options.push({
          label: parsed.label,
          description,
          ...(recommended ? { recommended: true as const } : {}),
        });
      }
    }
    if (!options.length) continue;

    const multi = q.multiSelect === true || q.is_multi_select === true;
    if (!multi) {
      let seenRec = false;
      for (const o of options) {
        if (!o.recommended) continue;
        if (!seenRec) seenRec = true;
        else delete o.recommended;
      }
    }

    const baseId = typeof q.id === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(q.id.trim()) ? q.id.trim() : `q${out.length + 1}`;
    let id = baseId;
    if (usedIds.has(id)) id = `q${out.length + 1}_${i + 1}`;
    usedIds.add(id);

    const header = typeof q.header === "string" && q.header.trim() ? q.header.trim().slice(0, MAX_HEADER_LEN) : "";
    out.push({
      id,
      question,
      ...(header ? { header } : {}),
      ...(multi ? { multiSelect: true as const } : {}),
      options,
    });
  }

  return out.length ? out : null;
}

/** 校验并还原持久化消息上的 askUser 结构（initial-history / readHistory 反序列化用） */
export function normalizeAskCard(raw: unknown, fallbackId = "ask"): SessionAskCard | null {
  if (!plain(raw)) return null;
  const questions = normalizeAskQuestions(raw.questions);
  if (!questions) return null;
  const id = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim().slice(0, 128) : fallbackId;
  return { id, questions };
}

/** 生成给旁观视图 / 移动端折叠行 / 纯文本回退看的可读摘要 */
export function formatAskToolBrief(questions: readonly SessionAskQuestion[], singleLine = false): string {
  if (!questions.length) return "";
  if (singleLine) {
    const first = questions[0]!;
    const opts = first.options.slice(0, 4).map((o) => o.label).join(" / ");
    const tail = questions.length > 1 ? ` 等 ${questions.length} 题` : "";
    return `${first.question}${opts ? `（${opts}）` : ""}${tail}`.replace(/\s+/g, " ").slice(0, 160);
  }
  return questions.map((q, idx) => {
    const prefix = questions.length > 1 ? `${idx + 1}. ` : "";
    const multi = q.multiSelect ? "（可多选）" : "";
    const opts = q.options.map((o) => `  - ${o.label}${o.recommended ? "（推荐）" : ""}${o.description ? `：${o.description}` : ""}`).join("\n");
    return `${prefix}${q.header ? `[${q.header}] ` : ""}${q.question}${multi}\n${opts}`;
  }).join("\n\n").slice(0, 2000);
}

/** agy transcript.jsonl 中 tool_calls[].args 的字段值可能是二次序列化的 JSON 字符串，统一解包 */
export function unquoteTranscriptToolArgs(rawArgs: unknown): Record<string, unknown> {
  if (!plain(rawArgs)) return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rawArgs)) {
    if (typeof v === "string") {
      const trimmed = v.trim();
      if ((trimmed.startsWith("\"") && trimmed.endsWith("\"")) || (trimmed.startsWith("[") && trimmed.endsWith("]")) || (trimmed.startsWith("{") && trimmed.endsWith("}"))) {
        try { out[k] = JSON.parse(trimmed); continue; } catch { /* 保留原字符串 */ }
      }
    }
    out[k] = v;
  }
  return out;
}

const normWs = (s: string) => s.replace(/\s+/g, " ").trim();

/** 精准判定紧跟在 AskUserQuestion 后面的 assistant 文本是否为 `agy acp` 自动拼出的 `- [1] ...` 兜底纯文本列表：
 *  1) 必须包含 `- [1] ` 编号项；
 *  2) 覆盖刚刚提问的题目，且除题目行与 `- [n] <选项>` 行（允许 `(Select all that apply)` 等轻量多选后缀）外不含任何额外模型正文，
 *     绝不误吞模型自己写的正常段落。 */
export function isAgyAskFallbackText(text: string, rawInput: unknown): boolean {
  const trimmed = text.trim();
  if (!trimmed || !/^\s*-\s*\[1\]\s+\S/m.test(trimmed)) return false;
  const rawList = Array.isArray(rawInput)
    ? rawInput
    : plain(rawInput) && Array.isArray(rawInput.questions)
      ? rawInput.questions
      : null;
  if (!rawList || !rawList.length) return false;

  const rawQuestions: string[] = [];
  const rawOptions: string[] = [];
  for (const item of rawList) {
    if (!plain(item) || typeof item.question !== "string" || !item.question.trim()) continue;
    rawQuestions.push(item.question.trim());
    if (Array.isArray(item.options)) {
      for (const o of item.options) {
        const s = typeof o === "string" ? o.trim() : plain(o) && typeof o.label === "string" ? o.label.trim() : "";
        if (s) {
          rawOptions.push(s);
          const stripped = parseAskOptionLabel(s).label;
          if (stripped && stripped !== s) rawOptions.push(stripped);
        }
      }
    }
  }
  if (!rawQuestions.length || !rawOptions.length) return false;

  const normFull = normWs(trimmed);
  if (!rawQuestions.every((q) => normFull.includes(normWs(q)))) return false;

  // 路径 A：按原文块精确扣除（兼容含换行的题目或选项文案）
  let rest = trimmed;
  for (const chunk of [...rawQuestions, ...rawOptions].sort((a, b) => b.length - a.length)) {
    if (!chunk) continue;
    rest = rest.split(chunk).join("");
  }
  rest = rest
    .replace(/(?:\(\s*(?:recommended|select all that apply|multiple choice)\s*\)|（\s*(?:推荐|可多选|多选)\s*）)/gi, "")
    .replace(/^\s*-\s*\[\d+\]\s*$/gm, "");
  if (!rest.trim()) return true;

  // 路径 B：按单行空白归一化逐行核对（兼容 CLI 对空白微调）
  const qNormSet = new Set(rawQuestions.map(normWs));
  const optNormSet = new Set(rawOptions.map(normWs));
  const lines = trimmed.split(/\r?\n/).map(normWs).filter(Boolean);
  if (lines.length < 2) return false;
  return lines.every((line) => {
    const m = /^-\s*\[\d+\]\s+(.+)$/.exec(line);
    if (m) {
      const body = normWs(m[1]!);
      return optNormSet.has(body) || optNormSet.has(parseAskOptionLabel(body).label);
    }
    const cleanQ = normWs(line.replace(/(?:\(\s*(?:select all that apply|multiple choice)\s*\)|（\s*(?:可多选|多选)\s*）)\s*$/i, ""));
    return qNormSet.has(cleanQ);
  });
}
