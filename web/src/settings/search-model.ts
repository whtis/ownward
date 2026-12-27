// 设置页搜索的纯逻辑：关键词 → 按分节分组的命中字段。设置项多到翻分节找不着（2026-11-09「编码流水线我没找到设置的地方」），
// 所以不只认中文标签：pointer（/pipeline/coding/skip）、分组名（编码流水线）、块名、多选项的选项名（「跳过评审」）、英文译文都算，空格分开的几个词要都命中。
// 字段归哪一节、哪一块只看 placement.ts（和分节页面同一张表）；custom 块（审批策略、界面语言）的字段不经 ControlFields，就地编辑不了，
// 给定位链接（jumps：点了去那一节并高亮那一项）。
import { fieldLabel, groupKeyOf, groupLabel, leafLabel, MULTI_OPTIONS, type Field } from "./control-model.ts";
import { BLOCKS, placeOf } from "./placement.ts";
import { SETTINGS_SECTIONS, type SettingsSection } from "./sections.ts";

export interface SearchGroup {
  id: SettingsSection; label: string; desc: string;
  /** 命中、能在搜索结果里就地改的字段 pointer */
  pointers: Set<string>;
  /** 命中、但由分节自己画控件的字段（custom 块）：只给定位链接 */
  jumps: string[];
}
type Tr = (s: string) => string;

/** 小写后切词；全是空白返回空数组（= 不在搜索） */
export const queryTerms = (q: string) => q.trim().toLowerCase().split(/\s+/).filter(Boolean);
const hits = (terms: string[], texts: (string | undefined)[]) => {
  const hay = texts.filter(Boolean).join("\n").toLowerCase();
  return terms.every((x) => hay.includes(x));
};
/** 一段中文的几种写法：原文、当前界面语言的译文、英文词典里的译文（中文界面下也能搜英文名） */
export const forms = (zh: string, tr: Tr, en: Record<string, string>) => [zh, tr(zh), en[zh]];

/** 一个字段能被哪些字搜到：pointer、标签、分组名、所在块名、多选项的选项名（各带译文）。⌘K 设置项索引用同一份 */
export function fieldTexts(f: Pick<Field, "pointer">, tr: Tr, en: Record<string, string> = {}): (string | undefined)[] {
  const at = placeOf(f.pointer), block = at ? BLOCKS[at[0]]?.[at[1]]?.title : undefined;
  const opts = (MULTI_OPTIONS[f.pointer] || []).flatMap(([, l]) => forms(l, tr, en));
  // 扩展开关这类按 pointer 拼出来的标签（「启用扩展 dev」）查不到整串译文：用带占位的词条各拼一份中 / 英
  const fill = (k: string, ...a: Array<string | number>) => a.reduce<string>((s, v, i) => s.replace(`{${i}}`, String(v)), k);
  const dyn = [fieldLabel(f.pointer, (k, ...a) => fill(tr(k), ...a)), fieldLabel(f.pointer, (k, ...a) => fill(en[k] ?? k, ...a))];
  const alias: Record<string, string> = {
    "/providers/codex/fork": "分叉续聊 会话分叉 会话分支 fork branch",
    "/providers/codex/serviceTier": "GPT Fast 服务档位 快速模式 加速模式 priority service_tier",
    "/providers/agy/mcpServers": "AGY 工具服务 MCP servers",
    "/llm/fallbackEngine": "备用 兜底 降级 failover",
    "/connectors/github/repositories": "GitHub 白名单 范围",
  };
  return [f.pointer, f.pointer.slice(1).replaceAll("/", "."), alias[f.pointer], ...dyn, ...forms(leafLabel(f.pointer), tr, en), ...forms(groupLabel(groupKeyOf(f.pointer)), tr, en), ...(block ? forms(block, tr, en) : []), ...opts];
}

export function searchSettings(fields: readonly Field[], q: string, tr: Tr, en: Record<string, string> = {}): SearchGroup[] {
  const terms = queryTerms(q);
  if (!terms.length) return [];
  const bySec = new Map<SettingsSection, { pointers: Set<string>; jumps: string[] }>();
  for (const f of fields) {
    const at = placeOf(f.pointer);
    if (!f.metadata?.editable || !at || !hits(terms, fieldTexts(f, tr, en))) continue;
    if (!bySec.has(at[0])) bySec.set(at[0], { pointers: new Set(), jumps: [] });
    const g = bySec.get(at[0])!;
    if (BLOCKS[at[0]]?.[at[1]]?.custom) g.jumps.push(f.pointer); else g.pointers.add(f.pointer);
  }
  const out: SearchGroup[] = [];
  for (const s of SETTINGS_SECTIONS) {
    const g = bySec.get(s.id) || { pointers: new Set<string>(), jumps: [] };
    if (!g.pointers.size && !g.jumps.length && !hits(terms, [s.id, ...forms(s.label, tr, en), ...forms(s.desc, tr, en)])) continue;
    out.push({ id: s.id, label: s.label, desc: s.desc, ...g });
  }
  return out;
}
