// 工作列表底下的三个区（和主列表的任务分开，不插在任务中间）：
//   对话 = 主助手一行 + 随便问（可折叠）；已归档 = 能就地恢复（默认折起）；旁观 = 本机其它 Claude Code / Codex 会话（默认折起，最新 20 条）。
// 行 = observe/all-model.ts 的 AllRow。筛选（项目 / 角色 / 搜索）与主列表同一份；折叠状态存 localStorage。
import { useEffect, useState } from "preact/hooks";
import { t } from "../i18n.ts";
import type { WorkItem } from "../types.ts";
import { route } from "../router.ts";
import { tasks } from "../state.ts";
import { listFilter } from "../state/work.ts";
import { assistant, pollAssistant } from "../assistant/store.ts";
import { allRows, capObserved, filterRows, OBSERVE_CAP, type AllRow } from "./all-model.ts";
import { archived, ccSessions, refreshAllExtras } from "./store.ts";
import { ConversationRow } from "./ConversationRow.tsx";

/** 折叠区的开合（跟人走）：没记过的按默认——对话开、已归档 / 旁观折 */
const SEC_KEY = "ownward-next-sections-open";
const readSec = (): Record<string, boolean> => { try { const v = JSON.parse(localStorage.getItem(SEC_KEY) || "{}"); return v && typeof v === "object" ? v : {}; } catch { return {}; } };

export function ExtraSections({ items, where }: { items: WorkItem[]; where: "top" | "bottom" }) {
  const f = listFilter.value, sel = route.value.item;
  const [sec, setSec] = useState<Record<string, boolean>>(readSec);
  useEffect(() => { void refreshAllExtras(); if (!assistant.value) void pollAssistant(); }, []);
  const isOpen = (k: string, dflt: boolean) => sec[k] ?? dflt;
  const toggle = (k: string, dflt: boolean) => { const next = { ...sec, [k]: !isOpen(k, dflt) }; setSec(next); try { localStorage.setItem(SEC_KEY, JSON.stringify(next)); } catch { /* 存不住 */ } };
  // allRows 里 items 只给主助手的 ask 卡（折进主助手那一行的状态）；任务卡由主列表画
  const rows = filterRows(allRows({
    items: items.filter((x) => x.kind === "ask"), recent: [], archived: archived.value, cc: ccSessions.value || [],
    tasks: tasks.value as { task?: unknown; ccSessionId?: unknown }[], assistant: assistant.value,
  }), f);
  const searching = !!f.query.trim(), filtered = !!(f.role || f.project);
  const conv = rows.filter((r) => r.kind === "assistant"), arch = rows.filter((r) => r.kind === "archived");
  const cap = capObserved(rows.filter((r) => r.kind === "cc"), (r) => r.key === sel), obs = searching ? rows.filter((r) => r.kind === "cc") : cap.rows;
  const dropped = searching ? 0 : cap.dropped;
  const section = (key: string, label: string, list: AllRow[], dflt: boolean, extra?: string) => {
    if (!list.length) return null;
    // 选中的行在里面时强制展开（旁观 / 已归档：否则选中的那行看不见）；对话区不强制——想折就能折
    const open = isOpen(key, dflt) || (key !== "conv" && list.some((r) => r.key === sel)) || searching;
    return (
      <section class="nx-grp" data-key={`sec:${key}`}>
        <header class="nx-grp-head">
          <button type="button" class="nx-grp-toggle" aria-expanded={open} onClick={() => toggle(key, dflt)}>
            <span class="nx-grp-bar" aria-hidden="true" /><span class="nx-grp-name">{t(label)}</span><span class="nx-grp-count mono">{list.length}</span>
            {extra && <span class="nx-dim">{extra}</span>}<span class="nx-spacer" /><span class="nx-grp-chev">{open ? t("收起") : t("展开 ›")}</span>
          </button>
        </header>
        {open && <div class="nx-grp-body" role="listbox" aria-label={t(label)}>{list.map((r) => <ConversationRow key={r.key} r={r} on={r.key === sel || (r.kind === "assistant" && !!sel && sel.startsWith("as:"))} />)}</div>}
      </section>
    );
  };
  // 对话区：主助手 / 随便问没有项目与角色，按项目或角色筛选时不显示
  return (<>
    {where === "top" && !filtered && section("conv", "对话", conv, true)}
    {where === "bottom" && section("archived", "已归档", arch, false)}
    {where === "bottom" && !filtered && section("observe", "旁观的外部会话", obs, false, dropped > 0 ? t("只显示最近 {0} 条", OBSERVE_CAP) : "")}
  </>);
}
