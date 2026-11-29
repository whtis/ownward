// 输入框的草稿与历史。
// 草稿按「一件事」的 id 存 localStorage：切走再回来、刷新、关了标签页都还在（旧 web 存 sessionStorage，关页就没了）。
// 历史与旧 web 共用同一个键 ownward-input-history、同样按会话分桶（task:<会话 id> / assistant）——两个前端里按 ↑ 翻到的是同一串。
// localStorage 坏了 / 满了 / 隐私模式：降级成内存，绝不挡住输入。

const DRAFT_KEY = "ownward-next-drafts-v1", MAX_DRAFTS = 80, MAX_TEXT = 20_000;
type Draft = { text: string; touched: number };
let drafts: Record<string, Draft> = {};
try {
  const saved = JSON.parse(localStorage.getItem(DRAFT_KEY) || "null");
  if (saved && typeof saved === "object") for (const [k, v] of Object.entries(saved)) if (typeof (v as Draft)?.text === "string") drafts[k] = { text: (v as Draft).text.slice(0, MAX_TEXT), touched: Number((v as Draft).touched) || 0 };
} catch { drafts = {}; }
const persist = () => { try { localStorage.setItem(DRAFT_KEY, JSON.stringify(drafts)); } catch { /* 内存草稿仍可用 */ } };

export function getDraft(key: string): string { return drafts[key]?.text || ""; }
export function setDraft(key: string, text: string) {
  if (!key) return;
  const v = String(text ?? "").slice(0, MAX_TEXT);
  if (v) drafts[key] = { text: v, touched: Date.now() }; else delete drafts[key];
  const keys = Object.keys(drafts);
  if (keys.length > MAX_DRAFTS) keys.sort((a, b) => drafts[a].touched - drafts[b].touched).slice(0, keys.length - MAX_DRAFTS).forEach((k) => delete drafts[k]);
  persist();
}
/** 发出去了才清：只清「发送时的那份」，发送途中又写的新字不能被清掉 */
export function clearDraft(key: string, expected?: string) {
  if (key && drafts[key] && (expected === undefined || drafts[key].text === expected)) { delete drafts[key]; persist(); }
}

const HIST_KEY = "ownward-input-history", HIST_PER = 50, HIST_BUCKETS = 40;
let memHist: Record<string, string[]> | null = null;   // localStorage 用不了时的内存副本（本页有效）
function histAll(): Record<string, string[]> { try { return JSON.parse(localStorage.getItem(HIST_KEY) || "{}") || {}; } catch { return memHist ? structuredClone(memHist) : {}; } }
export function historyList(key: string): string[] { const l = histAll()[key]; return Array.isArray(l) ? l : []; }
export function historyPush(key: string, text: string) {
  const t = String(text || "").trim();
  if (!key || !t) return;
  const all = histAll();
  const list = (all[key] || []).filter((x) => x !== t);   // 重复输入只留最新那次
  delete all[key];                                        // 删了再插：键的插入序 = LRU 序
  for (const k of Object.keys(all).slice(0, Math.max(0, Object.keys(all).length - HIST_BUCKETS + 1))) delete all[k];
  all[key] = [t, ...list].slice(0, HIST_PER);
  try { localStorage.setItem(HIST_KEY, JSON.stringify(all)); } catch { memHist = all; /* 写不进不影响发送 */ }
}

/** Ownward 自己解释的命令；其余 / 开头一律原样透传给 agent（CC 自己认，不认识的回说明） */
export const LOCAL_CMDS = [
  { name: "new", desc: "同任务丢上下文重开" },
  { name: "clear", desc: "同 /new" },
  { name: "btw", desc: "忙时补一句背景，不打断本轮" },
  { name: "model", desc: "同引擎就地换模型（不接力）：/model opus" },
  { name: "effort", desc: "同引擎就地换思考深度：/effort high" },
];
/** 斜杠补全：只在「整条输入就是一个 / 开头的词」时提示，打出空格 = 命令选定、开始写参数了（同旧 web bindComposer） */
export function slashMatches(value: string, commands: string[] | null): { name: string; desc: string }[] {
  if (!commands) return [];
  const m = value.match(/^\/(\S*)$/);
  if (!m) return [];
  const q = m[1].toLowerCase();
  const all = [...LOCAL_CMDS, ...commands.filter((n) => !LOCAL_CMDS.some((l) => l.name === n)).map((name) => ({ name, desc: "" }))];
  return all.filter((c) => c.name.toLowerCase().includes(q))
    .sort((a, b) => Number(b.name.toLowerCase().startsWith(q)) - Number(a.name.toLowerCase().startsWith(q)) || a.name.localeCompare(b.name))
    .slice(0, 40);
}
