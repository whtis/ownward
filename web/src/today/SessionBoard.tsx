// 逐条请求回原会话处理。旧版共享会话无法安全定位时，原地挂载同一个请求坞。
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { useNow } from "../calendar/store.ts";
import { t } from "../i18n.ts";
import { navigate } from "../router.ts";
import { approvalOneAtATime } from "../state.ts";
import { pendingDecisions, refreshPending } from "../state/decisions.ts";
import { roomsLabEnabled } from "../state/labs.ts";
import { pinned } from "../state/pinned.ts";
import { refreshWork, workError, workItems, workStale } from "../state/work.ts";
import { ageText, currentTimeZone, formatTime } from "../time.ts";
import type { DecisionView } from "../types.ts";
import { BoardTools } from "./BoardTools.tsx";
import { Dock } from "../work/Dock.tsx";
import { PrStatus } from "../work/PrStatus.tsx";
import { diffstatOf, whoName } from "../work/list-model.ts";
import { BOARD_VIEWS, boardMatches, sessionBoard, type BoardRow, type BoardView } from "./board-model.ts";
import { itemHeadline } from "./model.ts";
import { alertDelayed } from "./NeedsYou.tsx";

export function currentBoard() {
  return sessionBoard((workItems.value?.items || []).filter((it) => !alertDelayed(it)), pendingDecisions.value, pinned.value, roomsLabEnabled());
}

const labels = {
  active: "跟进中", waiting: "需要你", failed: "异常", review: "新结果", running: "进行中", external: "跟踪 PR", pinned: "置顶", read: "最近看过",
};
const dot = " · ";

function requestText(d: DecisionView) {
  const kind = d.kind === "question" ? t("待答复") : d.kind === "signoff" ? t("待拍板") : t("待批准");
  const brief = (d.kind === "question" ? d.subject.question : "") || d.subject.brief || d.subject.toolName;
  return [kind, brief?.replace(/\s+/g, " ").trim()].filter(Boolean).join(dot);
}

function progress(row: BoardRow) {
  const it = row.item;
  if (!it) return "";
  if (row.state !== "running") return row.state === "waiting" || row.state === "failed" ? t(it.reason) : "";
  const step = it.nodes.find((n) => n.state === "running");
  const diff = diffstatOf(it);
  const label = step?.label || it.reason;
  return [label && t(label) !== t(labels.running) && t(label), step?.n && t("第 {0} 轮", step.n), step?.model,
    diff && `+${diff.add} −${diff.del}`, it.startedAt && t("{0} 发起", formatTime(it.startedAt, "short"))].filter(Boolean).join(dot);
}

// 只写当前浏览历史项，返回时恢复筛选和锚点；查看结果后该行可能已移出筛选，退回原滚动位置。
type BoardPosition = { view: BoardView; id: string; top: number; offset: number };
function openConversation(button: HTMLButtonElement, id: string, view: BoardView, drawer?: "changes") {
  const top = button.closest(".nx-today")?.scrollTop || 0;
  const board: BoardPosition = { view, id, top, offset: button.getBoundingClientRect().top };
  history.replaceState({ ...history.state, board }, "");
  navigate({ tab: "work", item: id, drawer });
}

export function SessionBoard() {
  const [saved] = useState<BoardPosition | undefined>(() => history.state?.board);
  const [view, setView] = useState<BoardView>(saved && BOARD_VIEWS.includes(saved.view) ? saved.view : "active");
  const panel = useRef<HTMLElement>(null), ready = !!workItems.value;
  useLayoutEffect(() => {
    const main = panel.current?.closest(".nx-today");
    if (!main || !ready) return;
    const target = saved && [...main.querySelectorAll<HTMLButtonElement>("[data-board-item]")].find((b) => b.dataset.boardItem === saved.id);
    const rect = target?.getBoundingClientRect();
    main.scrollTop = saved && rect?.height ? main.scrollTop + rect.top - saved.offset : saved?.top || 0;
    target?.focus({ preventScroll: true });
  }, [ready]);
  useEffect(() => { void refreshPending(); }, []);

  const now = useNow();
  const date = new Intl.DateTimeFormat("en-CA", { timeZone: currentTimeZone() }), today = date.format(now);
  const { groups, counts, waiting } = currentBoard();
  const visible = groups.map((g) => ({ ...g, rows: g.rows.filter((row) => boardMatches(row, view)) })).filter((g) => g.rows.length);
  const shown = visible.flatMap((g) => g.rows);
  const projects = new Set(shown.map((r) => r.item?.who.project).filter(Boolean));
  const sessions = new Set(shown.map((r) => r.item?.links?.sessionId || r.id));
  const summary = [projects.size && t("{0} 个项目", projects.size), t("{0} 件事", visible.length), t("{0} 个会话", sessions.size)].filter(Boolean);
  const error = workError.value || (workStale.value && t("数据可能已过期，正在重试：{0}", workStale.value));
  return (
    <section class="nx-td-sec nx-td-board" ref={panel} id="nx-td-board" aria-label={t("会话看板")}>
      <div class="nx-td-board-filter" role="group" aria-label={t("按状态筛选")}>
        {BOARD_VIEWS.map((v) => (
          <button key={v} type="button" class="nx-btn sm ghost" aria-pressed={v === view} data-filter={v} onClick={() => setView(v)}>
            {t(labels[v])} <span>{counts[v]}</span>
          </button>
        ))}
        <button type="button" class="nx-btn sm ghost" onClick={() => { void refreshWork(); void refreshPending(); }}>{t("刷新")}</button>
      </div>
      <BoardTools openTask={(button, id, drawer) => openConversation(button, id, view, drawer)} />
      {error && <div class="nx-td-err" role="alert">{error}</div>}
      {!ready && !error && <div role="status">{t("正在载入…")}</div>}
      {(ready || visible.length > 0) && <div class="nx-td-board-summary">
        <strong>{summary.join(dot)}</strong>
        {!!waiting && (view === "active" || view === "waiting") && <span>{t("{0} 项等你处理", waiting)}</span>}
        <span>{view === "read" ? t("看过只表示已读，置顶可持续跟进") : t("打开原会话看详情、处理请求或继续聊")}</span>
      </div>}
      {visible.map(({ id, parent, rows }) => (
        <div class="nx-td-board-group" key={id} data-matter={id}>
          {parent && !rows.some((r) => r.id === id) && (
            <button type="button" class="nx-td-board-parent" data-board-item={id} onClick={(e) => openConversation(e.currentTarget, id, view)}>
              <strong>{itemHeadline(parent)}</strong><span>{t("回到话题")} →</span>
            </button>
          )}
          {rows.map((r) => {
            if (r.requests[0]?.workItemId === null) return (
              <div key={r.id} class="nx-td-board-unmapped">
                <p class="nx-dim">{t("无法定位原会话，请在这里核对请求")}</p>
                <Dock decisions={r.requests} />
              </div>
            );
            const it = r.item, role = it && whoName(it), project = it?.who.project;
            const started = Date.parse(it?.startedAt || "") || r.at;
            const carry = r.state !== "read" && started > 0 && started < now && date.format(started) !== today;
            const detail = !r.requests.length && progress(r);
            const button = (
              <button key={r.id} type="button" class="nx-td-board-row" data-state={r.state} data-board-item={r.id}
                onClick={(e) => openConversation(e.currentTarget, r.id, view)}>
                <span class="nx-td-board-state">{t(labels[r.state])}{r.waiting > 1 && ` ×${r.waiting}`}</span>
                <span class="nx-td-board-body">
                  <strong>{(it && itemHeadline(it)) || r.id}</strong>
                  {r.requests.map((d, i) => <span key={d.id} data-request={d.id}>{i > 0 && approvalOneAtATime() && t("排队中") + dot}{requestText(d)}</span>)}
                  {detail && <span>{detail}</span>}
                </span>
                <span class="nx-td-board-owner">{[project, role !== project && role].filter(Boolean).join(dot)}</span>
                <span class="nx-td-board-at" title={r.at ? formatTime(r.at) : undefined}>
                  {[carry && t("跨日"), r.pinned && r.state !== "pinned" && t("置顶"), r.at && ageText(r.at, now, t)].filter(Boolean).join(dot)}
                </span>
                <span aria-hidden="true" class="nx-td-board-go">→</span>
              </button>
            );
            return it?.prTracking?.length || it?.links?.prUrl
              ? <div key={r.id}>{button}<PrStatus rows={it.prTracking} prUrl={it.links.prUrl} busy={!!r.waiting || r.state === "running"} /></div>
              : button;
          })}
        </div>
      ))}
      {!visible.length && ready && !error && <div class="nx-td-ev-note" role="status">{t("当前筛选下没有会话")}</div>}
    </section>
  );
}
