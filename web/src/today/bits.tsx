// 今日页的小件（DESIGN §5 / §6）：状态字形、分区头（2px 竖条 + 11.5/600 + 计数）、卡片壳（字形 · 一句标题 · 一句理由 · 动作行）。
// 颜色只表示状态与谁需要行动：字形默认暖色 = 需要你，叉 = 危险，其余中性；卡上不放彩色芯片。
import type { ComponentChildren } from "preact";
import type { Glyph as GlyphKind } from "./model.ts";

const PATHS: Record<GlyphKind, ComponentChildren> = {
  lock: <><rect x="4" y="9" width="12" height="8" rx="2" /><path d="M7 9V6.5a3 3 0 0 1 6 0V9" /></>,
  diamond: <path d="M10 3 17 10l-7 7-7-7z" />,
  fork: <><circle cx="5" cy="5" r="2" /><circle cx="5" cy="15" r="2" /><circle cx="15" cy="7" r="2" /><path d="M5 7v6M15 9c0 3-10 2-10 6" /></>,
  check: <path d="m4 10.5 4 4 8-9" />,
  half: <><circle cx="10" cy="10" r="6.5" /><path d="M10 3.5a6.5 6.5 0 0 1 0 13z" fill="currentColor" stroke="none" /></>,
  cross: <path d="M5 5l10 10M15 5 5 15" />,
  open: <circle cx="10" cy="10" r="6.5" />,
  info: <><circle cx="10" cy="10" r="6.5" /><path d="M10 7v4M10 13.5v.5" /></>,
  doc: <><path d="M5 2.8h7l3.2 3.2v11.2H5z" /><path d="M7.6 10h4.8M7.6 13h4.8" /></>,
};
export type GlyphTone = "attention" | "danger" | "ink" | "quiet";
const DEFAULT_TONE: Record<GlyphKind, GlyphTone> = { lock: "attention", diamond: "attention", fork: "attention", check: "attention", half: "attention", cross: "danger", open: "ink", info: "quiet", doc: "quiet" };

export function Glyph({ kind, tone }: { kind: GlyphKind; tone?: GlyphTone }) {
  return <span class="nx-td-g" data-tone={tone || DEFAULT_TONE[kind]} data-glyph={kind}><svg viewBox="0 0 20 20" aria-hidden="true">{PATHS[kind]}</svg></span>;
}

/** 分区头：竖条（需要你 attention，其余 border-strong）· 名字 · 计数（需要你的计数 attention-ink 600）· 右侧说明 / 幽灵按钮 */
export function SectionHead({ id, label, count, attention, children }: { id: string; label: string; count?: number | string; attention?: boolean; children?: ComponentChildren }) {
  return (
    <h2 class="nx-td-h2" id={id} data-attention={attention ? "true" : undefined}>
      <span class="nx-td-bar" aria-hidden="true" />
      <span class="nx-td-h2-name">{label}</span>
      {count !== undefined && count !== "" && <span class="nx-td-h2-n">{count}</span>}
      {children}
    </h2>
  );
}

/** 卡片壳：面 2 底、1px border-subtle、圆角 10；左字形，右正文（标题 / 理由 / 其它 / 动作行）。多选时最左多一个勾选框 */
export function Card({ glyph, tone, title, why, acts, children, picked, onPick, pickLabel, dataKind }: {
  glyph: GlyphKind; tone?: GlyphTone; title: ComponentChildren; why?: ComponentChildren; acts?: ComponentChildren; children?: ComponentChildren;
  picked?: boolean; onPick?: (on: boolean) => void; pickLabel?: string; dataKind?: string;
}) {
  return (
    <article class="nx-td-card" data-kind={dataKind} data-picked={picked ? "true" : undefined}>
      {onPick && <input type="checkbox" class="nx-td-pick" aria-label={pickLabel} checked={!!picked} onChange={(e) => onPick((e.currentTarget as HTMLInputElement).checked)} />}
      <Glyph kind={glyph} tone={tone} />
      <div class="nx-td-body">
        <div class="nx-td-ti">{title}</div>
        {why && <div class="nx-td-why">{why}</div>}
        {children}
        {acts && <div class="nx-td-acts">{acts}</div>}
      </div>
    </article>
  );
}

/** 等宽小芯片（命令原文 / 标识符）与 ×n 家族芯片：面 3 底，不上色 */
export const Mono = ({ children }: { children: ComponentChildren }) => <code class="nx-td-mono">{children}</code>;
export const Times = ({ n }: { n: number }) => <span class="nx-td-times">×{n}</span>;
