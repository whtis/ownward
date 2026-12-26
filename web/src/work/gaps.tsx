// fix2 工作区的几块界面：行 / 头部的「…」菜单（破坏性项页内确认，不用 confirm()）、抽屉任务页的补充操作、审批页的 Codex 沙箱开关。
// 动作本身在 task-actions.ts；这里只管画与确认。通用的「…」菜单与页内确认在 ../MoreMenu.tsx（壳也用，随 main.js）。
import { useEffect, useState } from "preact/hooks";
import { isRemoteSession } from "../desktop-bridge.ts";
import { t } from "../i18n.ts";
import { navigate } from "../router.ts";
import { nextRoleTab } from "../role-workspace/store.ts";
import { daemonState } from "../state.ts";
import { safeUrl } from "../safe-url.ts";
import { toastImportError } from "../lazy.tsx";
import type { DirPicker as DirPickerComp } from "../new/DirPicker.tsx";
import type { ApprovalMode, DevMessages, WorkItem } from "../types.ts";
import { MODES, modeAvailability } from "./decision-model.ts";
import { addDir, isPinned, loadListAux, openFlight, setAccess, setApprovalMode, taskFacts, threadLink, togglePin, unsubscribeThread, type DevThreadsView, type Outcome, type PinnedKind } from "./task-actions.ts";
import { afterFirstScreen } from "../first-screen.ts";
import { Entries, MoreMenu, type MenuEntry } from "../MoreMenu.tsx";

/** 飞行记录：头部菜单与抽屉任务页共用一份判断 */
export function taskEntries(id: string): MenuEntry[] {
  const f = taskFacts(id), out: MenuEntry[] = [];
  if (f?.flightState === "written" && !isRemoteSession()) out.push({ key: "flight", label: "飞行记录", run: () => openFlight(id) });
  return out;
}

export const pinEntry = (p: { kind: PinnedKind; ref: string; project?: string; title?: string; cwd?: string }): MenuEntry =>
  ({ key: "pin", label: isPinned(p.kind, p.ref) ? "取消置顶" : "置顶", run: () => togglePin(p) });

/** 1.5px 线性图钉 SVG（替代 emoji，遵循 DESIGN.md §13） */
export function PinIcon({ class: cls, filled = false }: { class?: string; filled?: boolean }) {
  return (
    <svg class={cls} viewBox="0 0 16 16" data-filled={filled ? "true" : undefined} aria-hidden="true">
      <path d="M9.6 2.4 13.6 6.4 12.5 7.5l-.8-.2-2.5 2.5.4 2-1 1-2.4-2.4-3.3 3.3-.6-.6 3.3-3.3-2.4-2.4 1-1 2 .4 2.5-2.5-.2-.8Z" />
    </svg>
  );
}

/** 一件事的头部「…」：置顶 + 角色记忆与配置 + terminal 收尾 / 接管 + 飞行记录 */
export function ItemMenu({ item, sessionId, roleId }: { item: WorkItem; sessionId: string; roleId?: string }) {
  useEffect(() => { afterFirstScreen(() => void loadListAux()); }, [sessionId]);
  if (!sessionId) return null;
  const entries: MenuEntry[] = [
    pinEntry({ kind: "task", ref: sessionId, project: item.who?.project, title: item.title }),
    ...(roleId ? [{ key: "role-profile", label: "角色记忆与配置", run: () => { nextRoleTab.value = "profile"; navigate({ tab: "roles", item: `role-chat:${roleId}` }); } }] : []),
    ...taskEntries(sessionId),
  ];
  return <MoreMenu entries={entries} />;
}

export const PinMark = () => <span class="nx-pin" title={t("已置顶")} aria-label={t("已置顶")}><PinIcon class="nx-pin-ic" filled /></span>;

/** 抽屉任务页的补充：追加可写目录、PR 订阅（退订）、terminal 收尾 / 接管、飞行记录 */
export function TaskExtras({ dev, sessionId }: { dev: DevMessages & { threads?: DevThreadsView }; sessionId: string }) {
  const [picking, setPicking] = useState(false), [Picker, setPicker] = useState<typeof DirPickerComp | null>(null), [res, setRes] = useState<Outcome | null>(null), [unsub, setUnsub] = useState("");
  useEffect(() => { setRes(null); setUnsub(""); setPicking(false); }, [sessionId]);
  useEffect(() => {
    if (!picking || Picker) return;
    let alive = true;
    void import("../new/DirPicker.tsx").then((m) => {
      if (alive) setPicker(() => m.DirPicker);
    }, (e) => {
      if (alive) { setPicking(false); toastImportError("没载进来：{0}", e); }
    });
    return () => { alive = false; };
  }, [picking, Picker]);
  const entries = taskEntries(sessionId), th = dev.threads;
  return (
    <div class="nx-gaps">
      <div class="nx-pane-acts">
        {(dev.extraDirs || []).map((d) => <span key={d} class="nx-tag mono" title={t("追加的可写目录")}>+ {d}</span>)}
        <button type="button" class="nx-btn sm ghost" data-act="add-dir" title={t("给会话追加可写目录（codex 下一轮生效，claude 立即生效）")} onClick={() => setPicking(true)}>{t("追加目录…")}</button>
      </div>
      {picking && Picker && <Picker start={dev.cwd || null} onClose={() => setPicking(false)} onPick={async (dir) => { setPicking(false); setRes(await addDir(sessionId, dir)); }} />}
      {res && <div class={res.ok ? "nx-dim" : "nx-decision-err"} role="status">{res.msg}</div>}
      {th && (th.keys.length > 0 || th.inbox > 0) && <>
        <div class="nx-pane-sec">{t("跟着的 PR")}</div>
        <ul class="nx-rule-list nx-threads">
          {th.keys.map((k) => {
            const l = threadLink(k), url = safeUrl(l.url);
            return (
              <li key={k}>
                {url ? <a class="mono" href={safeUrl(l.url)} target="_blank" rel="noopener">{l.label}</a> : <span class="mono">{l.label}</span>}
                {unsub === k ? <span class="nx-pane-acts">
                    <button type="button" class="nx-btn sm danger" data-act="unsub-confirm" onClick={async () => { setUnsub(""); setRes(await unsubscribeThread(sessionId, k)); }}>{t("确认退订")}</button>
                    <button type="button" class="nx-btn sm ghost" onClick={() => setUnsub("")}>{t("取消")}</button></span>
                  : <button type="button" class="nx-btn sm ghost" data-act="unsub" title={t("这个 PR 的评论和 CI 不再进这个任务")} onClick={() => setUnsub(k)}>{t("退订")}</button>}
              </li>
            );
          })}
        </ul>
        {th.inbox > 0 && <div class="nx-dim">{t("攒了 {0} 条 PR 动静，你下次说话时一起带给它", th.inbox)}</div>}
      </>}
      {entries.length > 0 && <div class="nx-pane-acts"><Entries entries={entries} /></div>}
    </div>
  );
}

/** 审批页：Codex 会话的沙箱开关（Codex 没有审批档位）。切无沙箱先页内确认；结果照实摆（测试模式没 Runner 会 409 / 503） */
export function SandboxSwitch({ dev, sessionId }: { dev: DevMessages; sessionId: string }) {
  const on = !!dev.fullAccess;
  const [ask, setAsk] = useState(false), [busy, setBusy] = useState(false), [res, setRes] = useState<Outcome | null>(null);
  useEffect(() => { setAsk(false); setRes(null); }, [sessionId]);
  const flip = async (full: boolean) => {
    if (full === on || busy) return;
    if (full && !ask) { setAsk(true); return; }
    setBusy(true); setAsk(false);
    setRes(await setAccess(sessionId, full));
    setBusy(false);
  };
  return (
    <div class="nx-sandbox">
      <div class="nx-pane-sec">{t("沙箱")}</div>
      <div class="nx-segctl" role="radiogroup" aria-label={t("沙箱")}>
        <button type="button" role="radio" data-act="sandbox" aria-checked={!on} data-on={!on ? "true" : undefined} disabled={busy} onClick={() => void flip(false)}>{t("沙箱")}</button>
        <button type="button" role="radio" data-act="no-sandbox" aria-checked={on} data-on={on ? "true" : undefined} disabled={busy} onClick={() => void flip(true)}>{t("无沙箱")}</button>
      </div>
      <div class="nx-dim">{t(on ? "已解除沙箱：codex 可写整个磁盘。下一轮对话生效" : "codex 只能写工作目录与追加的目录")}</div>
      {ask && (
        <div class="nx-confirm" role="alertdialog" aria-label={t("确认解除沙箱")}>
          <div>{t("解除沙箱后 codex 可写整个磁盘（含系统路径），下一轮对话生效。")}</div>
          <div class="nx-pane-acts">
            <button type="button" class="nx-btn sm danger" data-act="confirm-no-sandbox" disabled={busy} onClick={() => void flip(true)}>{t("确认解除沙箱")}</button>
            <button type="button" class="nx-btn sm ghost" onClick={() => setAsk(false)}>{t("取消")}</button>
          </div>
        </div>
      )}
      {res && <div class={res.ok ? "nx-dim" : "nx-decision-err"} role="status">{res.ok ? res.msg : t("没切成：{0}", res.msg)}</div>}
    </div>
  );
}

const ORDERED_MODES: readonly (typeof MODES)[number][] = [
  MODES.find((m) => m.mode === "all-access")!,
  MODES.find((m) => m.mode === "ask")!,
  MODES.find((m) => m.mode === "never")!,
];

/** 当前会话的审批档位就地切换（全部放行 / 策略自动 / 全部问我）：输入框气泡与右侧任务面板共用。 */
export function ApprovalModeSwitch({ dev, sessionId, compact = false, onChanged }: { dev: DevMessages; sessionId: string; compact?: boolean; onChanged?: () => void }) {
  const current: ApprovalMode = dev.approvalMode || (dev.fullAccess ? "all-access" : "ask");
  const av = modeAvailability(dev, daemonState.value?.allowFullAccess !== false);
  const [busy, setBusy] = useState(false), [res, setRes] = useState<Outcome | null>(null);
  useEffect(() => { setRes(null); }, [sessionId, current]);
  const pick = async (mode: ApprovalMode) => {
    if (mode === current || busy || !av.can) return;
    if (mode === "all-access" && !av.allAccess) return;
    setBusy(true);
    const r = await setApprovalMode(sessionId, mode);
    setRes(r);
    setBusy(false);
    if (r.ok) onChanged?.();
  };
  const activeMeta = ORDERED_MODES.find((m) => m.mode === current) || ORDERED_MODES[0]!;
  return (
    <div class="nx-approval-mode">
      {!compact && <div class="nx-pane-sec">{t("当前会话审批")}</div>}
      <div class="nx-segctl nx-mode-seg" role="radiogroup" aria-label={t("当前会话审批档位")}>
        {ORDERED_MODES.map((m) => {
          const disabled = busy || !av.can || (m.mode === "all-access" && !av.allAccess);
          const why = !av.can ? av.why : m.mode === "all-access" && !av.allAccess ? av.allWhy : m.explain;
          return (
            <button key={m.mode} type="button" role="radio" data-mode={m.mode} aria-checked={current === m.mode}
              data-on={current === m.mode ? "true" : undefined} disabled={disabled} title={t(why)}
              onClick={() => void pick(m.mode)}>{t(m.label)}</button>
          );
        })}
      </div>
      <div class="nx-mode-explain" data-mode={current}>{t(!av.can ? av.why : activeMeta.explain)}</div>
      {!av.allAccess && av.can && av.allWhy && <div class="nx-dim">{t(av.allWhy)}</div>}
      {res && !res.ok && <div class="nx-decision-err" role="status">{t("没切成：{0}", res.msg)}</div>}
      <a class="nx-link nx-mode-settings" href="/?tab=settings&item=approvals"
        onClick={(e) => { e.preventDefault(); onChanged?.(); navigate({ tab: "settings", item: "approvals" }); }}>
        {t("全局默认与已记住规则 →")}
      </a>
    </div>
  );
}
