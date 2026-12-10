// 「来源」页（飞书 / 外部会话 / 通知流三个 tab）：外部终端 Claude/Codex 会话统一归入「来源 → 外部会话」，可只读追踪或接管进引擎。
import { useRef, useState } from "preact/hooks";
import { t } from "../i18n.ts";
import { SplitHandle } from "../layout/SplitHandle.tsx";
import { effectivePaneWidth } from "../state/panes.ts";
import { ObserveSidebar } from "../observe/ObserveSidebar.tsx";
import { ObserveView } from "../observe/ObserveView.tsx";
import { refreshCcSessions } from "../observe/store.ts";
import { daemonState } from "../state.ts";
import { FeedTab } from "./FeedTab.tsx";
import { LarkTab } from "./LarkTab.tsx";
import { pickTab, SOURCE_TABS, visibleTabs, type SourceTab } from "./tabs-model.ts";

const KEY = "ownward-next-sources-tab";

function readSaved(): string | null { try { return localStorage.getItem(KEY); } catch { return null; } }
function save(v: SourceTab) { try { localStorage.setItem(KEY, v); } catch { /* 隐私模式：只管本次 */ } }

function ExternalSessionsTab() {
  const [selected, setSelected] = useState<string | null>(null);
  const splitRef = useRef<HTMLDivElement>(null);
  const srcW = effectivePaneWidth("sources");
  return (
    <div ref={splitRef} class="nx-src-split" style={`--nx-src-list-w:${srcW}px`}>
      <aside class="nx-src-list" aria-label={t("外部会话")}>
        <div class="nx-src-tools">
          <span class="nx-dim">{t("本机 Claude / Codex / AGY 终端会话")}</span>
          <span class="nx-spacer" />
          <button type="button" class="nx-btn sm ghost" onClick={() => void refreshCcSessions(true)}>{t("刷新")}</button>
        </div>
        <div class="nx-src-rows">
          <ObserveSidebar selected={selected} visible onOpen={(id) => setSelected(id)} />
        </div>
      </aside>
      <SplitHandle
        pane="sources"
        side="left"
        label={t("调整会话列表宽度")}
        value={srcW}
        cssVar="--nx-src-list-w"
        targetRef={splitRef}
        className="nx-split-hide-760"
      />
      <div class="nx-src-obs-detail">
        {selected
          ? <ObserveView key={selected} itemId={selected} />
          : <div class="nx-src-obs-empty">{t("选择左侧外部终端会话只读追踪，或接管到 Ownward 继续推进")}</div>}
      </div>
    </div>
  );
}

export function SourcesPage({ embedded = false }: { embedded?: boolean } = {}) {
  const sources = (daemonState.value?.sources || null) as Record<string, unknown> | null;
  const [want, setWant] = useState<string | null>(readSaved);
  const tab = pickTab(want, sources), vis = visibleTabs(sources);
  const go = (k: SourceTab) => { setWant(k); save(k); };
  const Tag = embedded ? "div" : "main";
  return (
    <Tag class={embedded ? "nx-src nx-src-embedded" : "nx-src"} aria-labelledby="nx-src-title">
      <header class="nx-src-head">
        <h1 id="nx-src-title">{t("来源")}</h1>
        <nav class="nx-segctl" role="tablist" aria-label={t("来源")}>
          {SOURCE_TABS.filter((x) => vis.includes(x.key)).map((x) => (
            <button key={x.key} type="button" role="tab" aria-selected={tab === x.key} data-on={tab === x.key ? "true" : undefined} data-tab={x.key} onClick={() => go(x.key)}>{t(x.label)}</button>
          ))}
        </nav>
      </header>
      <div class="nx-src-body" data-tab={tab}>
        {tab === "lark" ? <LarkTab /> : tab === "observe" ? <ExternalSessionsTab /> : <FeedTab />}
      </div>
    </Tag>
  );
}
