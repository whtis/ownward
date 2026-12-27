// 设置与系统合并页：左侧分节导航（地址 ?tab=settings&item=<分节>）+ 右侧内容，一页管完。
// 旧 web 的「系统」tab 与「设置」tab 在这里合成一页；各分节是什么见 sections.ts。整页由 app.tsx 懒加载（chunk），不进 main.js；
// 每个分节再各拆一块（BODY，2026-11-07：整页原来一块 136KB，看「界面」也要先下技能 / 运行这些大分节）。
// 全页共用的留在这一块：控制面草稿（control-store）、底部 ApplyBar 与字段组件、确认框、分节表。导航项悬停 / 聚焦就预取那一节。
// 改配置的字段都走控制面（草稿 → 校验 → 人审 diff → 批准 → 事务化重启），底部 ApplyBar 全页只有一个：跨分节的草稿一起审一起提交。
// 左侧导航顶上一个搜索框（2026-11-09：设置项多到找不着）：有输入时不显示当前分节，改成全部分节里命中的字段，按分节分组、就地可改；
// 搜索结果复用本块已有的 ControlFields，不再拉分节的 chunk。type="search" 让全局 `/` 快捷键直接聚焦它（shortcuts.ts SEARCH_BOX），⌘F 在本页也聚焦它。
// 2026-11-09 按「我想改什么」重排：导航分五组（组头分隔，窄屏横条里不显示组头、顺序不变），最后一组「状态」（运行状态与日志、用量）；
// 只有字段的节（通知、模型、主助手、流水线、排查助手、知识库）直接用本块的 Blocks 照 placement.ts 画，不再各拆一个 chunk；
// 地址带 field=<pointer> 时滚到那一项并短暂高亮（useLocate）。旧节 id（run / engines / ui / worktrees）就地换成新 id。
import type { FunctionComponent } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { t } from "../i18n.ts";
import { SplitHandle } from "../layout/SplitHandle.tsx";
import { loadEnglishDictionary } from "../english-dictionary.ts";
import { navigate, route } from "../router.ts";
import { pendingFork } from "../new/relay-entry.tsx";
import { effectivePaneWidth } from "../state/panes.ts";
import { lazyPage, type LazyComp } from "../lazy.tsx";
import { daemonState } from "../state.ts";
import { desktopBridge, isRemoteDesktopClient } from "../desktop-bridge.ts";
import { ConfirmHost } from "./Confirm.tsx";
import { ApplyBar, Blocks, ControlFields } from "./ControlFields.tsx";
import { fieldLabel } from "./control-model.ts";
import { draft, fields, guardUnload, loadControl, loadErr, schema } from "./control-store.ts";
import { placeOf } from "./placement.ts";
import { searchSettings } from "./search-model.ts";
import { SETTINGS_GROUPS, SETTINGS_SECTIONS, sectionOf, type SettingsSection } from "./sections.ts";
import { statusSubTab } from "./status-tab.ts";

const section = (load: () => Promise<FunctionComponent>) => lazyPage(load, { inline: true });
/** 只有控制面字段的节：Blocks 就在本块里，不必再拆 chunk */
const plain = (sec: SettingsSection) => section(() => Promise.resolve(() => <Blocks sec={sec} />));
const BODY: Record<SettingsSection, LazyComp<object>> = {
  general: section(() => import("./GeneralSection.tsx").then((m) => m.GeneralSection)),
  notify: plain("notify"),
  approvals: section(() => import("./ApprovalsSection.tsx").then((m) => m.ApprovalsSection)),
  models: section(() => import("./ModelsSection.tsx").then((m) => m.ModelsSection)),
  assistant: plain("assistant"),
  dispatch: section(() => import("./DispatchSection.tsx").then((m) => m.DispatchSection)),
  labs: section(() => import("./LabsSection.tsx").then((m) => m.LabsSection)),
  connectors: section(() => import("./ConnectorsSection.tsx").then((m) => m.ConnectorsSection)),
  vault: plain("vault"),
  skills: section(() => import("./SkillsSection.tsx").then((m) => m.SkillsSection)),
  system: section(() => import("./SystemSection.tsx").then((m) => m.SystemSection)),
  status: section(() => import("./StatusSection.tsx").then((m) => m.StatusSection)),
};

/** 地址里的 field：等那一节（chunk、schema）画出来，展开它所在的「高级」，滚过去、聚焦它的控件、短暂高亮。
 *  找元素按 data-field（空格分隔的 pointer 列表，[data-field~=]）；5 秒内没出现就算了（旧链接指向已删的字段）。
 *  prefers-reduced-motion 时不平滑滚动；高亮本身是 CSS（settings.css [data-flash]，减少动效时只描边不闪）。
 *  定位完就把 field 从地址里摘掉（replace，不新增历史）：一个 field 只定位一次——否则清空搜索框时 off 翻回 false，
 *  焦点会被抢回上次定位的字段（评审 M3）；摘掉以后同一个 field 再点一次（⌘K、「在『模型』里改」）又是一次新跳转，能再高亮 */
let flashTimer: ReturnType<typeof setTimeout> | undefined, flashed: Element | null = null;
function flash(el: Element) {
  clearTimeout(flashTimer); flashed?.removeAttribute("data-flash");
  el.setAttribute("data-flash", "true"); flashed = el;
  flashTimer = setTimeout(() => { el.removeAttribute("data-flash"); flashed = null; }, 2400);
}
function useLocate(sec: SettingsSection, field: string | null | undefined, off: boolean) {
  useEffect(() => {
    if (!field || off || !/^\/[a-zA-Z0-9_~.\/-]+$/.test(field)) return;
    let timer: ReturnType<typeof setTimeout> | undefined, n = 0;
    const tick = () => {
      const el = document.querySelector(`.nx-set-body [data-field~="${field}"]`);
      if (!el) { if (n++ < 100) timer = setTimeout(tick, 50); return; }
      for (let d = el.closest("details"); d; d = d.parentElement?.closest("details") ?? null) d.open = true;
      const reduce = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
      (el as HTMLElement).scrollIntoView?.({ block: "center", behavior: reduce ? "auto" : "smooth" });
      (el.querySelector("input, select, textarea, [role='radio']") as HTMLElement | null)?.focus({ preventScroll: true });
      flash(el);
      navigate({ field: null }, { replace: true });
    };
    tick();
    return () => clearTimeout(timer);
  }, [sec, field, off]);
}

/** 页脚：Ownward v{version} ({build}) + © 年 Tis Wu · Apache-2.0（docs/app-guidelines.md 第 3 节）。
 *  /api/state 目前不带 version / build：没有就只写名字，不编版本号 */
export function Footer() {
  const st = daemonState.value as { version?: unknown; build?: unknown } | null;
  const v = typeof st?.version === "string" && st.version ? st.version : "", b = st?.build !== undefined && st?.build !== null && st?.build !== "" ? String(st.build) : "";
  const desk = isRemoteDesktopClient() ? desktopBridge() : null;
  const deskVer = desk?.version ? `v${desk.version}${desk.build ? ` (${desk.build})` : ""}` : "";
  const hostVer = v ? `v${v}${b ? ` (${b})` : ""}` : "";
  const line = desk
    ? [deskVer ? t("桌面端 {0}", deskVer) : t("桌面端"), hostVer ? t("远端主机 {0}", hostVer) : ""].filter(Boolean).join(" · ")
    : (v ? `Ownward v${v}${b ? ` (${b})` : ""}` : "Ownward");
  return (
    <footer class="nx-set-footer">
      <div>{line}</div>
      <div class="nx-set-footer-c">© {String(new Date().getFullYear())} Tis Wu · Apache-2.0</div>
    </footer>
  );
}

/** 搜索结果：按分节分组，组头点了跳到那一节并定位第一个命中（同时清空搜索）；命中的字段就地可改，草稿与分节里改的是同一份；
 *  分节自己画控件的（审批策略、语言）给一行定位链接 */
function SearchResults({ q, go }: { q: string; go: (id: SettingsSection, field?: string) => void }) {
  const [en, setEn] = useState(() => window.I18N_EN ?? {});
  useEffect(() => { void loadEnglishDictionary().then(setEn); }, []);
  if (loadErr.value) return <ControlFields roots={[]} />;   // 读不到 schema：借 ControlFields 的报错 + 重试
  if (!schema.value) return <div class="nx-state" data-state="loading">{t("正在读取设置…")}</div>;
  const groups = searchSettings(fields.value, q, t, en);
  if (!groups.length) return <div class="nx-state" data-state="empty">{t("没有匹配的设置项")}</div>;
  return <>{groups.map((g) => {
    const n = g.pointers.size + g.jumps.length;
    return (
      <section key={g.id} class="nx-set-panel nx-set-hit" data-section={g.id} data-only-name={n ? undefined : "true"}>
        <header class="nx-set-panel-head"><div>
          <h3><button type="button" class="nx-set-hit-go" onClick={() => go(g.id, [...g.pointers][0] || g.jumps[0])}>{t(g.label)}<span aria-hidden="true"> ›</span></button></h3>
          <p class="nx-dim">{n ? t("{0} 项匹配", n) : t(g.desc)}</p>
        </div></header>
        {n > 0 && <div class="nx-set-panel-body">
          {g.pointers.size > 0 && <ControlFields filter={(f) => g.pointers.has(f.pointer)} />}
          {g.jumps.map((p) => <button key={p} type="button" class="nx-set-hit-jump" data-jump={p} onClick={() => go(g.id, p)}>{fieldLabel(p, t)}<span aria-hidden="true"> ›</span></button>)}
        </div>}
      </section>
    );
  })}</>;
}

export function SettingsPage() {
  const item = route.value.item, field = route.value.field;
  const sec = (field && placeOf(field)?.[0]) || sectionOf(item), meta = SETTINGS_SECTIONS.find((s) => s.id === sec)!;
  const Body = BODY[sec];
  const [q, setQ] = useState(""), box = useRef<HTMLInputElement>(null), nav = useRef<HTMLElement>(null), wrapRef = useRef<HTMLDivElement>(null), searching = q.trim() !== "";
  useEffect(() => {
    void loadControl(!draft.value.size);
    guardUnload();
    return () => { pendingFork.value = null; };
  }, []);
  // 旧节 id（应用里别处还写着 item=run / usage 之类；首屏的旧地址 legacy-route.ts 已经换过）/ 认不得的 id：地址就地换成实际显示的那一节，不新增历史
  useEffect(() => {
    if (item === "usage") statusSubTab.value = "usage";
    else if (item === "run") statusSubTab.value = "runtime";
    if ((item || field) && item !== sec) navigate({ item: sec, field }, { replace: true });
  }, [item, sec, field]);
  // 带着 field 进来（⌘K、「在『模型』里改」）：搜索框里有字也先清掉，不然正文被搜索结果挡着
  useEffect(() => { if (field) setQ(""); }, [field]);
  useLocate(sec, field, searching);
  // 窄屏横条：选中的节滚进视野（从别处跳进来、旧地址转过来时它可能在横条右边看不见）
  useEffect(() => {
    if (typeof matchMedia === "function" && !matchMedia("(max-width: 760px)").matches) return;
    nav.current?.querySelector('[data-on="true"]')?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [sec]);
  // ⌘F / Ctrl+F 在设置页里聚焦搜索框（页面就这一个能搜的东西，浏览器查找只搜得到当前分节）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey || e.isComposing || e.key.toLowerCase() !== "f") return;
      if (document.querySelector("dialog[open]")) return;   // 审阅弹窗 / ⌘K 面板开着：焦点别跳到背后去
      e.preventDefault(); box.current?.focus(); box.current?.select();
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, []);
  const go = (id: SettingsSection, f?: string) => { setQ(""); navigate({ item: id, field: f ?? null }); };
  const n = draft.value.size;
  const setW = effectivePaneWidth("settingsNav");
  return (
    <div ref={wrapRef} class="nx-set" style={`--nx-set-nav-w:${setW}px`}>
      <nav ref={nav} class="nx-set-nav" aria-label={t("设置分节")}>
        <div class="nx-set-search" role="search">
          <input ref={box} class="nx-set-search-in" type="search" value={q} placeholder={t("搜索设置")} aria-label={t("搜索设置项")} aria-keyshortcuts="/ Meta+F"
            spellcheck={false} autocomplete="off" enterkeyhint="search"
            onInput={(e) => setQ((e.currentTarget as HTMLInputElement).value)}
            onKeyDown={(e) => { if (e.key === "Escape" && !e.isComposing) { e.preventDefault(); setQ(""); } }} />
        </div>
        {SETTINGS_GROUPS.map((g) => (
          <div key={g.id} class="nx-set-nav-group" role="group" aria-labelledby={`nx-set-g-${g.id}`}>
            <div class="nx-set-nav-gh" id={`nx-set-g-${g.id}`}>{t(g.label)}</div>
            {SETTINGS_SECTIONS.filter((s) => s.group === g.id).map((s) => (
              <button key={s.id} type="button" class="nx-set-nav-item" data-section={s.id} data-on={!searching && s.id === sec ? "true" : undefined} aria-current={!searching && s.id === sec ? "page" : undefined} onClick={() => go(s.id)}
                onPointerEnter={() => BODY[s.id].preload()} onFocus={() => BODY[s.id].preload()}>
                <b>{t(s.label)}</b><span>{t(s.desc)}</span>
              </button>
            ))}
          </div>
        ))}
      </nav>
      <SplitHandle
        pane="settingsNav"
        side="left"
        label={t("调整设置目录宽度")}
        value={setW}
        cssVar="--nx-set-nav-w"
        targetRef={wrapRef}
        className="nx-split-hide-760"
      />
      <main class="nx-set-main" aria-labelledby="nx-set-title">
        <header class="nx-set-head">
          {searching ? <><h1 id="nx-set-title">{t("搜索结果")}</h1><p class="nx-dim">{t("在全部分节里找「{0}」；Esc 清空回到「{1}」", q.trim(), t(meta.label))}</p></>
            : <><h1 id="nx-set-title">{t(meta.label)}</h1><p class="nx-dim">{t(meta.desc)}</p></>}
          {n > 0 && <span class="nx-tag" data-tone="ask">{t("{0} 项待应用", n)}</span>}
        </header>
        {searching ? <div class="nx-set-body nx-set-results" key="search"><SearchResults q={q} go={go} /></div>
          : <div class="nx-set-body" key={sec}><Body /></div>}
        <Footer />
        <ApplyBar />
      </main>
      <ConfirmHost />
    </div>
  );
}
