// 对话主区的滚动（W8-F2）：一件事 / 主助手 / 旁观 / 随便问 四种对话视图共用。
// 一律从最新消息开始（初次打开、换一件事都贴底）；例外（W18，2026-11-06 用户定）：一件事打开时已经做完，停在最后一条答复的开头
// （replyAnchor：汇报卡和那条答复开头在一屏内就停在汇报卡）——贴底会落在长答复的末尾，结论和动作都在上面要往回翻。在跑 / 等你的照旧贴底。
// 人在底部才跟随——上翻阅读时新内容进来不把人拽回去，回到底部（或点「↓ 最新」/ 按 End）才重新跟。
// 滚离底部超过一屏，主区右下角浮出「↓ 最新」（JumpLatest）。End / Home 快捷键（shortcuts.ts）往带 data-follow 的主区发 nx-jump 事件，这里接。
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { t } from "../i18n.ts";
import { JUMP_EVENT } from "../shortcuts.ts";
import type { ScrollMemory } from "./scroll-memory.ts";

/** 离底部多近算「在底部」（跟随）；离底部超过一屏才出「↓ 最新」 */
const NEAR = 80;
export type Follow = { ref: { current: HTMLDivElement | null }; onScroll: () => void; away: boolean; locate: (target: HTMLElement) => void; toBottom: () => void };

/** dep 变 = 内容长了（人在底部就贴底）；resetKey 变 = 换了一段对话（重新贴底并跟随）。
 *  anchor：有定位目标（主助手里定位某一问、做完的事的最后一条答复）时返回那个元素——换段后第一次找到它就滚到它（block 位置）、不跟随，找不到才贴底。
 *  memory：可选，按 resetKey 记住 / 恢复滚动位置（角色工作区切事项用；不传就是原来的行为）。 */
export function useFollow(dep: unknown, resetKey: string, anchor?: (el: HTMLElement) => HTMLElement | null, block: ScrollLogicalPosition = "center", memory?: ScrollMemory): Follow {
  const ref = useRef<HTMLDivElement>(null), atBottom = useRef(true), seen = useRef<string | null>(null), anchored = useRef(false);
  const key = useRef(resetKey); key.current = resetKey;
  /** 程序自己滚到的位置：浏览器随后补发的 scroll 事件不算「人选的位置」，不写 memory */
  const programmatic = useRef<number | null>(null);
  /** 手指触摸 / 指针拖拽中绝不程序抢滚底（移动端流式输出期间防跟手对抗） */
  const interacting = useRef(false);
  /** 记录上一次视口高度：软键盘或请求坞收起导致 clientHeight 变大时，不能把原本上翻阅读的状态误判回「在底部」 */
  const lastClientH = useRef(0);
  const recentResize = useRef(0);
  const place = (el: HTMLDivElement, top: number) => { el.scrollTop = top; programmatic.current = el.scrollTop; };
  const [away, setAway] = useState(false);
  const measure = (allowRearm = true) => {
    const el = ref.current; if (!el) return;
    const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
    const near = gap < NEAR;
    if (allowRearm || !near) atBottom.current = near;
    const far = gap > Math.max(el.clientHeight, NEAR);
    setAway((a) => (a === far ? a : far));
  };
  const toBottom = () => { const el = ref.current; anchored.current = true; atBottom.current = true; setAway(false); if (el) { el.scrollTop = el.scrollHeight; programmatic.current = null; lastClientH.current = el.clientHeight; memory?.set(key.current, el.scrollTop); } };
  const toTop = () => { const el = ref.current; anchored.current = true; if (el) { el.scrollTop = 0; programmatic.current = null; lastClientH.current = el.clientHeight; memory?.set(key.current, 0); measure(); } };
  useLayoutEffect(() => {
    const el = ref.current;
    if (seen.current !== resetKey) {
      seen.current = resetKey; anchored.current = false;
      const saved = memory?.get(resetKey);
      if (saved !== null && saved !== undefined && el) {
        // 回到人上次读到的地方：这是明确位置，不再被首开 anchor（最后一条答复 / 汇报卡）盖掉
        place(el, saved); anchored.current = true; lastClientH.current = el.clientHeight; measure();
      } else if (el) {
        // 首开（没有记住的位置）直接贴底；不写 memory——那不是人选的阅读位置，别让下次误当成它
        atBottom.current = true;
        place(el, el.scrollHeight);
        lastClientH.current = el.clientHeight;
      }
    }
    if (!el) return;
    if (anchor && !anchored.current) {
      const target = anchor(el);
      if (target) {
        anchored.current = true;
        target.scrollIntoView?.({ block });
        programmatic.current = el.scrollTop;
        lastClientH.current = el.clientHeight;
        measure();
        return;
      }
    }
    if (atBottom.current && !interacting.current) place(el, el.scrollHeight);
    lastClientH.current = el.clientHeight;
  }, [dep, resetKey]);
  // 触摸 / 指针拖拽跟踪：手指按住上滑期间绝不触发自动滚底
  useEffect(() => {
    const el = ref.current; if (!el) return;
    const start = () => { interacting.current = true; recentResize.current = 0; };
    const clearGuard = () => { recentResize.current = 0; };
    const end = () => { if (!interacting.current) return; interacting.current = false; measure(); };
    el.addEventListener("touchstart", start, { passive: true });
    el.addEventListener("pointerdown", start, { passive: true });
    el.addEventListener("wheel", clearGuard, { passive: true });
    addEventListener("touchend", end, { passive: true });
    addEventListener("touchcancel", end, { passive: true });
    addEventListener("pointerup", end, { passive: true });
    addEventListener("pointercancel", end, { passive: true });
    return () => {
      el.removeEventListener("touchstart", start);
      el.removeEventListener("pointerdown", start);
      el.removeEventListener("wheel", clearGuard);
      removeEventListener("touchend", end);
      removeEventListener("touchcancel", end);
      removeEventListener("pointerup", end);
      removeEventListener("pointercancel", end);
    };
  }, []);
  // 内容在渲染之后还会长（汇报卡的仓库行、图片载入）：人在底部且未按住拖动时跟着贴底，不然最后一行被输入框挡住
  useEffect(() => {
    const el = ref.current, col = el?.firstElementChild;
    if (!el || !col || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      const resized = lastClientH.current > 0 && Math.abs(el.clientHeight - lastClientH.current) > 1;
      if (resized) {
        lastClientH.current = el.clientHeight;
        if (!atBottom.current && !interacting.current) recentResize.current = Date.now() + 300;
      }
      if (atBottom.current && !interacting.current) place(el, el.scrollHeight);
    });
    ro.observe(col);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  // End / Home（shortcuts.ts）
  useEffect(() => {
    const el = ref.current; if (!el) return;
    const on = (e: Event) => { if ((e as CustomEvent).detail === "top") toTop(); else toBottom(); };
    el.addEventListener(JUMP_EVENT, on);
    return () => el.removeEventListener(JUMP_EVENT, on);
  }, []);
  const onScroll = () => {
    const el = ref.current; if (!el) return;
    const at = programmatic.current;
    programmatic.current = null;
    if (at !== null && Math.abs(el.scrollTop - at) < 1) {
      // 这是上面 place() 自己滚出来的，不是人选的
      lastClientH.current = el.clientHeight;
      measure(false);
      return;
    }
    // 软键盘/请求坞开合引发容器高度变化且非用户手势：不把原本上翻阅读态误重设为贴底
    const resized = (lastClientH.current > 0 && Math.abs(el.clientHeight - lastClientH.current) > 1)
      || Date.now() < recentResize.current;
    lastClientH.current = el.clientHeight;
    if (resized && !interacting.current && !atBottom.current) {
      measure(false);
      return;
    }
    measure();
    memory?.set(key.current, el.scrollTop);
  };
  const locate = (target: HTMLElement) => {
    const el = ref.current;
    if (!el) return;
    anchored.current = true;
    atBottom.current = false;
    target.scrollIntoView?.({ block: "center", inline: "nearest" });
    programmatic.current = el.scrollTop;
    lastClientH.current = el.clientHeight;
    measure(false);
  };
  return { ref, onScroll, away, toBottom, locate };
}

/** 做完的事打开时停哪：最后一条答复；汇报卡和它的开头相距不到半屏（单轮的事）就停在汇报卡，结论、动作、答复开头一屏看全 */
export function replyAnchor(el: HTMLElement): HTMLElement | null {
  const replies = el.querySelectorAll<HTMLElement>('.nx-msg[data-role="assistant"], .nx-msg[data-role="ask"]:not([data-cont])'), last = replies[replies.length - 1];
  if (!last) return null;
  const card = el.querySelector<HTMLElement>(".nx-report");
  return card && last.getBoundingClientRect().top - card.getBoundingClientRect().top < el.clientHeight / 2 ? card : last;
}

/** 浮动「↓ 最新」：放在滚动区里的最后，sticky 贴住可视区底边（不占位、不挡输入框——输入框在滚动区外） */
export function JumpLatest({ f }: { f: Follow }) {
  if (!f.away) return null;
  return (
    <div class="nx-jump-wrap">
      <button type="button" class="nx-btn sm nx-jump" title={t("跳到最新消息")} onClick={f.toBottom}><span aria-hidden="true">↓</span>{t("最新")}<span class="nx-kbd">End</span></button>
    </div>
  );
}
