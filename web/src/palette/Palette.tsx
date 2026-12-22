// ⌘K 面板：一个输入框 + 混排结果（页面 / 设置分节 / 单个设置项 / 扩展页 / 动作 / 一件事 / 会话全文 / 笔记）。
// 设置项索引（settings-index.ts）打开面板后才 import() 并拉 schema：标签表不进 main.js（verify 第 6 步包体预算）。↑↓ 选，Enter 去，Esc 关；查询词高亮。
// 跳转一律走现有路由（navigate），动作走和别处同一个接口。由 app.tsx 在第一次打开时 import()（单独一个 chunk）。
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { getJSON, postResult } from "../api.ts";
import { safeUrl } from "../conversation/md.ts";
import { t } from "../i18n.ts";
import { bareLibraryEntry, defaultLibraryRoute } from "../library/tab-order.ts";
import { navigate } from "../router.ts";
import { SETTINGS_SECTIONS } from "../settings/sections.ts";
import { daemonState } from "../state.ts";
import { roomsLabEnabled, visibleWorkItems } from "../state/labs.ts";
import { toast } from "../state/toast.ts";
import { workItems } from "../state/work.ts";
import type { SearchHit } from "../types.ts";
import { paletteHooks, paletteOpen } from "./hotkey.ts";
import { shortcutsOpen } from "../shortcuts.ts";
import { fieldLabels, sourceLabels, highlight, localItems, results, type Category, type Source, moveSel, noteItems, sessionItems, shareItems, type PalItem } from "./model.ts";

import { searchFocus } from "./focus.ts";
import { formatTime } from "../time.ts";

const GROUP: Record<PalItem["group"], string> = { page: "页面", setting: "设置项", action: "动作", item: "一件事", session: "会话", note: "笔记", share: "分享" };

async function runAction(a: string) {
  if (a === "new") { paletteHooks.openNew(); return; }
  if (a === "dispatch") { navigate({ tab: "work", item: "new:dir" }); return; }
  if (a === "skin") { navigate({ tab: "settings", item: "general", field: null }); return; }
  if (a === "keys") { shortcutsOpen.value = true; return; }
  const r = await postResult("/api/action", { action: a });
  toast(r.ok ? (r as { msg?: string }).msg || t("已触发") : r.msg, r.ok ? "info" : "bad");
}

export function go(item: PalItem, query = "") {
  paletteOpen.value = false;
  const tg = item.target;
  if ("route" in tg) {
    if (item.key === "page:notes") {
      bareLibraryEntry.value = true;
      navigate(defaultLibraryRoute());
    } else {
      const body = item.hit?.field === "message";
      navigate(body ? { ...tg.route, drawer: "off", turn: null } : tg.route);
      searchFocus.value = item.hit ? { hit: item.hit, query: query.trim() } : null;
    }
  }
  else if ("action" in tg) void runAction(tg.action);
  else { const u = safeUrl(tg.href); if (u) location.assign(u); }
}

const categories: [Category, string][] = [["all", "全部"], ["messages", "消息"], ["items", "事项"], ["library", "资料库"], ["commands", "命令"]];
const ranges: [number, string][] = [[0, "不限时间"], [7, "近 7 天"], [30, "近 30 天"], [90, "近 90 天"]];
type ResponsePage = { key: string; items: PalItem[]; error?: boolean };

export function Palette() {
  const [q, setQ] = useState(""), [selected, setSelected] = useState("");
  const [category, setCategory] = useState<Category>("all"), [source, setSource] = useState<Source>("all"), [days, setDays] = useState(0);
  const [work, setWork] = useState<ResponsePage | null>(null), [library, setLibrary] = useState<ResponsePage | null>(null);
  const [settings, setSettings] = useState<PalItem[]>([]);
  useEffect(() => { void import("./settings-index.ts").then((m) => m.loadSettingItems(t)).then(setSettings, () => {}); }, []);
  const input = useRef<HTMLInputElement>(null), list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    input.current?.focus();
    return () => prev?.focus?.({ preventScroll: true });
  }, []);

  const roomsOn = roomsLabEnabled();
  const local = useMemo(() => localItems({ sections: SETTINGS_SECTIONS, work: visibleWorkItems(workItems.value?.items), settings }, t), [workItems.value, settings, roomsOn]);
  const s = q.trim().toLowerCase(), full = [...s].length >= 2;
  const filters = category !== "library" && category !== "commands";
  const workKey = filters && full ? `${source}:${s}` : "";
  const libraryKey = full && (category === "library" || (category === "all" && source === "all" && !days)) ? s : "";

  // 会话与资料库分别回显。打字、切来源或关闭面板时同时撤销防抖和在途请求。
  useEffect(() => {
    if (!workKey || (work?.key === workKey && !work.error)) return;
    const ctrl = new AbortController();
    const timer = setTimeout(async () => {
      const data = await getJSON<{ hits: SearchHit[] }>(`/api/search?palette=1&q=${encodeURIComponent(s)}&source=${source}&limit=60`, { signal: ctrl.signal }).catch(() => null);
      if (!ctrl.signal.aborted) setWork({ key: workKey, items: sessionItems(data?.hits || [], t), error: !data });
    }, 200);
    return () => { clearTimeout(timer); ctrl.abort(); };
  }, [workKey]);
  useEffect(() => {
    if (!libraryKey || (library?.key === libraryKey && !library.error)) return;
    const ctrl = new AbortController(), options = { signal: ctrl.signal };
    const timer = setTimeout(async () => {
      const [notes, shares] = await Promise.all([
        getJSON<{ hits: Parameters<typeof noteItems>[0] }>(`/api/vault/search?q=${encodeURIComponent(s)}&limit=20`, options).catch(() => null),
        getJSON<{ shares: Parameters<typeof shareItems>[0] }>(`/api/shares?q=${encodeURIComponent(s)}&includeExpired=1`, options).catch(() => null),
      ]);
      const root = String(daemonState.value?.vaultRoot || "");
      if (!ctrl.signal.aborted) setLibrary({ key: libraryKey, items: [...noteItems(notes?.hits || [], root), ...shareItems(shares?.shares || [], t)], error: !notes || !shares });
    }, 200);
    return () => { clearTimeout(timer); ctrl.abort(); };
  }, [libraryKey]);
  const a = work?.key === workKey ? work : null, b = library?.key === libraryKey ? library : null;
  const shown = useMemo(() => results(local, [...a?.items || [], ...b?.items || []], q, category, source, days, Date.now(), t), [local, a, b, q, category, source, days]);
  const cur = Math.max(0, shown.findIndex((x) => x.key === selected));
  useEffect(() => { list.current?.querySelector('[data-on="true"]')?.scrollIntoView?.({ block: "nearest" }); }, [cur, shown]);
  const reset = () => { setSelected(""); input.current?.focus(); if (list.current) list.current.scrollTop = 0; };
  const onKey = (e: KeyboardEvent) => {
    if (e.isComposing) return;
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); paletteOpen.value = false; return; }
    if (e.target !== input.current) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault(); setSelected(shown[moveSel(cur, e.key === "ArrowDown" ? 1 : -1, shown.length)]?.key || "");
    } else if (e.key === "Enter") { e.preventDefault(); if (shown[cur]) go(shown[cur], q); }
  };
  const searching = (workKey && !a) || (libraryKey && !b);
  const narrow = !full && (category === "messages" || category === "library");
  const paint = (text: string) => highlight(text, q).map(([part, hit], i) => hit ? <mark key={i}>{part}</mark> : part);
  return (
    <div class="nx-pal-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) paletteOpen.value = false; }}>
      <div class="nx-pal" role="dialog" aria-modal="true" aria-label={t("搜索与命令")} onKeyDown={onKey}>
        <input ref={input} class="nx-pal-input" role="combobox" aria-expanded="true" aria-controls="nx-pal-list" aria-activedescendant={shown[cur] ? `nx-pal-${cur}` : undefined}
          placeholder={t("搜页面、一件事、会话、笔记、分享，或输入动作…")} value={q} spellcheck={false}
          onInput={(e) => { setQ(e.currentTarget.value); setSelected(""); }} />
        <div class="nx-pal-options">
          <div class="nx-pal-types">
            {categories.map(([key, label]) => <button type="button" aria-pressed={key === category} onClick={() => {
              setCategory(key); reset();
            }}>{t(label)}</button>)}
          </div>
          {filters && <div class="nx-pal-filters">
            <select aria-label={t("来源")} value={source} onChange={(e) => { setSource(e.currentTarget.value as Source); reset(); }}>
              {(Object.keys(sourceLabels) as Source[]).filter((k) => roomsOn || k !== "room").map((key) => <option value={key}>{t(sourceLabels[key])}</option>)}
            </select>
            <select aria-label={t("时间")} value={days} onChange={(e) => { setDays(Number(e.currentTarget.value)); reset(); }}>
              {ranges.map(([n, label]) => <option value={n}>{t(label)}</option>)}
            </select>
          </div>}
        </div>
        <div class="nx-pal-list" id="nx-pal-list" role="listbox" ref={list}>
          {shown.map((x, i) => {
            const h = x.hit, body = h?.field === "message";
            const heading = h && shown[i - 1]?.group !== x.group;
            // 只清理预览中的成对加粗符号，定位时仍用原文核对消息。
            const label = body && !q.includes("*") ? x.label.replace(/\*\*([^*\n]+)\*\*/g, "$1") : x.label;
            return <div key={x.key} role="presentation">
              {heading && <div class="nx-pal-section">{t(body ? "消息 · 按发送时间从新到旧" : "事项 · 按最近活动从新到旧")}
                {body && (source === "all" || source === "task") && <span>{t("任务正文仅限已索引消息")}</span>}
              </div>}
              <button type="button" id={`nx-pal-${i}`} role="option" aria-selected={i === cur} tabIndex={-1} class="nx-pal-item" data-on={i === cur ? "true" : undefined} data-group={x.group} data-field={h?.field}
                onMouseMove={() => { if (i !== cur) setSelected(x.key); }} onMouseDown={(e) => e.preventDefault()} onClick={() => go(x, q)}>
                <span class="nx-pal-group">{t(h ? fieldLabels[h.field] : GROUP[x.group])}</span>
                <span class="nx-pal-label">{paint(label)}</span>
                {h && <time title={h.at ? formatTime(h.at) : ""}>{h.at ? formatTime(h.at, "short") : t("时间未知")}</time>}
                {x.hint && <span class="nx-pal-hint">{body && (h.role === "user" ? t("我") : t("回复"))}{body && " · "}{paint(x.hint)}</span>}
              </button>
            </div>;
          })}
          {searching ? <div class="nx-pal-empty">{t("正在搜索…")}</div>
            : (a?.error || b?.error) ? <div class="nx-pal-empty" role="alert">{t("部分结果加载失败，请重试")}</div>
            : !shown.length && <div class="nx-pal-empty">{t(narrow ? "输入至少两个字符开始搜索" : "没有匹配项")}</div>}
        </div>
        <div class="nx-pal-foot nx-dim">↑↓ {t("选择")} · Enter {t("打开")} · Esc {t("关闭")}
          {filters && full && <span>{t(category === "all" ? "切换分类查看更多" : "最多显示最近 60 条")}</span>}
        </div>
      </div>
    </div>
  );
}
