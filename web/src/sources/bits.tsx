// 来源页共用的小件：发送前的页内确认（不用 confirm()）、预制回复草稿条。
import { useEffect, useRef } from "preact/hooks";
import { t } from "../i18n.ts";
import { FEED_GLYPH, type FeedTone } from "./feed-model.ts";

/** 状态字形（DESIGN §5 的 SVG，只取 ✓ ✕）：失败危险色，上线墨色，成功三级灰；提醒类与认不出的留一格空位，行对得齐 */
const GLYPH_PATHS = {
  check: <path d="m4 10.5 4 4 8-9" />,
  cross: <path d="M5 5l10 10M15 5 5 15" />,
};
export function FeedGlyph({ tone }: { tone: FeedTone | null }) {
  const g = tone ? FEED_GLYPH[tone] : null;
  if (!g) return <span class="nx-glyph" aria-hidden="true" />;
  return <span class="nx-glyph" data-glyph={g} data-tone={tone === "fail" ? "danger" : tone === "ship" ? "primary" : undefined} aria-hidden="true"><svg viewBox="0 0 20 20">{GLYPH_PATHS[g]}</svg></span>;
}


/** 发送确认：把要发的原文和发给谁摆出来，人点「确认发送」才发。发送永远是人点的（规则：发出去收不回） */
export function ConfirmSend({ to, text, busy, onConfirm, onCancel, label }: { to: string; text: string; busy: boolean; onConfirm: () => void; onCancel: () => void; label?: string }) {
  const ok = useRef<HTMLButtonElement>(null);
  useEffect(() => { ok.current?.focus(); }, []);
  return (
    <div class="nx-confirm nx-src-confirm" role="alertdialog" aria-label={t("确认发送")}>
      <div>{t("发给「{0}」：", to)}</div>
      <blockquote class="nx-src-quote">{text}</blockquote>
      <div class="nx-pane-acts">
        <button ref={ok} type="button" class="nx-btn sm primary" data-act="confirm-send" disabled={busy} onClick={onConfirm}>{t(busy ? "发送中…" : label || "确认发送")}</button>
        <button type="button" class="nx-btn sm ghost" disabled={busy} onClick={onCancel}>{t("再改改")}</button>
      </div>
    </div>
  );
}


/** 页面可见时每 ms 跑一次 fn（切走标签页就停，回来立刻补一次） */
export function usePoll(fn: () => void, ms: number, deps: unknown[]) {
  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | undefined;
    const start = () => { clearInterval(timer); timer = setInterval(() => { if (!document.hidden) fn(); }, ms); };
    const vis = () => { if (!document.hidden) fn(); };
    start();
    document.addEventListener("visibilitychange", vis);
    return () => { clearInterval(timer); document.removeEventListener("visibilitychange", vis); };
  }, deps);
}
