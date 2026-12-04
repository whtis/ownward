// 「今日」页的数据：一次并发拉齐行动项 / 货架 / Routine / 项目管家，日程单独走（lark-cli 未配置时要等 30s 超时，绝不能拖住主栏）；
// 「需要你」「项目」「今天已收口」直接读工作页那份看板（state/work.ts workItems，SSE work 整份推送）与 pending Decision（state/decisions.ts），
// 这里只顺手各拉一次保证首屏不空。页面开着时每 60s 自刷，SSE inbox 一推（行动项变了）也刷。
// 加载失败要和「空」分开：没拿到数据不等于没有事——行动项失败就不说「今天没有需要你的事」（同旧 today.js）。
import { signal } from "@preact/signals";
import { getJSON, postResult } from "../api.ts";
import { toast } from "../state/toast.ts";
import { t } from "../i18n.ts";
import { refreshPending } from "../state/decisions.ts";
import { refreshWork } from "../state/work.ts";
import type { ActionView, MeetingView, ProactiveOverview, ReportDraftSummaryView, RoutineCard, ShelfItemView, StewardView, TodayShiftView } from "../types.ts";
import { actionStateBody, type BatchState } from "./model.ts";

export type TodayData = {
  loading: boolean;
  actions: ActionView[]; shelf: ShelfItemView[]; routines: RoutineCard[]; stewards: StewardView[];
  shifts: TodayShiftView[]; reportDrafts: ReportDraftSummaryView[];
  errors: { actions?: boolean; routines?: boolean };
};
export const today = signal<TodayData>({ loading: true, actions: [], shelf: [], routines: [], stewards: [], shifts: [], reportDrafts: [], errors: {} });
export const meetings = signal<{ loading: boolean; items: MeetingView[]; error: string }>({ loading: true, items: [], error: "" });
export const proactive = signal<ProactiveOverview | null>(null);

const orNull = <T,>(p: Promise<T>) => p.catch(() => null);
let seq = 0;

export async function loadToday(opts: { quiet?: boolean } = {}) {
  const my = ++seq;
  if (!opts.quiet) today.value = { ...today.value, loading: today.value.loading && !today.value.actions.length };
  getJSON<MeetingView[] | { ok: false; msg?: string }>("/api/calendar/today").then(
    (m) => { if (my === seq) meetings.value = Array.isArray(m) ? { loading: false, items: m, error: "" } : { loading: false, items: [], error: (m as { msg?: string })?.msg || "日历暂时不可用" }; },
    (e) => { if (my === seq) meetings.value = { loading: false, items: [], error: String((e as Error)?.message || e) }; },
  );
  void refreshWork();
  void refreshPending();
  const [actions, stewards, shiftsRes, draftsRes] = await Promise.all([
    orNull(getJSON<ActionView[]>("/api/actions")),
    orNull(getJSON<{ stewards?: StewardView[] }>("/api/roles/stewards")),
    orNull(getJSON<{ shifts?: TodayShiftView[] }>("/api/shifts")),
    orNull(getJSON<{ drafts?: ReportDraftSummaryView[] }>("/api/report-drafts")),
  ]);
  if (my !== seq) return;
  today.value = {
    loading: false,
    actions: Array.isArray(actions) ? actions : [],
    shelf: [],
    routines: [],
    stewards: Array.isArray(stewards?.stewards) ? stewards!.stewards! : [],
    shifts: Array.isArray(shiftsRes?.shifts) ? shiftsRes!.shifts! : [],
    reportDrafts: Array.isArray(draftsRes?.drafts) ? draftsRes!.drafts! : [],
    errors: { actions: !Array.isArray(actions) },
  };
}

export async function loadProactive() {
  proactive.value = null;
}

/** 完成 / 推迟 / 忽略：单卡传 id，多选传 ids；推迟要带到几分钟后（「推迟到明天」由调用方算）。以服务端回的 msg 为准（批处理会说「另 N 条已不在待办中」） */
export async function setActionState(ids: string | string[], state: BatchState, snoozeMin?: number): Promise<boolean> {
  const r = await postResult<{ msg?: string; changed?: number }>("/api/actions/state", actionStateBody(ids, state, snoozeMin));
  toast(r.ok ? (r.msg || t("已处理")) : r.msg, r.ok ? "info" : "bad");
  await loadToday({ quiet: true });
  return r.ok;
}

export function dropShelf(id: string) {
  today.value = { ...today.value, shelf: today.value.shelf.filter((x) => x.id !== id) };
}
