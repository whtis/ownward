// 全局数据：state / tasks / feed / work 几个 signal + 连接状态。首屏先拉一次 REST，之后靠 SSE 推。
import { signal } from "@preact/signals";
import { ApiError, connectEvents, getJSON, postJSON, type LiveStatus } from "./api.ts";
import { lang, locale } from "./i18n.ts";
import { configureTime } from "./time.ts";
import { reconnectWork, refreshWork, setWorkItems } from "./state/work.ts";
import { onDecisionEvent, reconnectDecisions, refreshPending } from "./state/decision-sync.ts";
import { mergeFeed } from "./sources/feed-merge.ts";
import type { FeedEntry } from "./sources/types.ts";
import type { OnboardingJob } from "./onboarding/OnboardingCard.tsx";
import { approvalPolicy, type ApprovalPolicyState } from "./state/approval-policy.ts";
import { setAssistantName } from "./state/assistant-name.ts";

/** /api/state 的子集：壳只用到这些，其余字段原样保留 */
export type DaemonState = {
  now: string;
  pid: number;
  queue: number;
  timezone?: string;
  /** 界面语言设置（config.lang：zh | en | auto）。首屏已经按壳 HTML 的 <html lang> 定了语言（i18n.ts），这里只给设置页展示 */
  lang?: string;
  staging?: boolean;
  /** 审批策略四开关（config.approval，设置 · 审批 → 策略）。老 daemon 没这个字段：各处按默认读（高危 session、预审关、一键放行开、一次一件开） */
  approval?: ApprovalPolicyState;
  /** 主助手的显示名（config assistant.name）。老 daemon 没有 → Ownward */
  assistantName?: string;
  assistantEngine?: { provider: string; model?: string; effort?: string };
  activeEngine?: { provider: string; model: string; effort: string };
  /** 实验室功能开关（config.labs，默认关闭）。老 daemon 没有 → 全关 */
  labs?: Record<string, boolean>;
  /** 可选公网工作台源（由 config.notify.workbenchUrl 派生，用于识别本实例的 /share/ 预览链接） */
  workbenchOrigin?: string;
  [k: string]: unknown;
};
export type Task = { id: string; status?: string; title?: string; task?: string; ccSessionId?: string; [k: string]: unknown };
export type FeedItem = FeedEntry;

const FEED_CAP = 200;

/** SSE 推来的每一条新 feed（不含首屏 REST 那一批）：通知卡（notify/）只认推来的，刷新页面不该把旧通知再弹一遍 */
const feedListeners = new Set<(f: FeedItem) => void>();
export function onFeedEntry(fn: (f: FeedItem) => void): () => void { feedListeners.add(fn); return () => feedListeners.delete(fn); }

export const daemonState = signal<DaemonState | null>(null);
/** /api/state.approval.oneAtATime（缺省 true）：true = 同一件事一次只问一件、其余排队；false = 坞把这件事所有 pending 叠着画。
 *  老 daemon 没有这个字段 → 按 true */
export function approvalOneAtATime(): boolean {
  const a = daemonState.value?.approval as { oneAtATime?: unknown } | undefined;
  return a?.oneAtATime !== false;
}
export const tasks = signal<Task[]>([]);
export const feed = signal<FeedItem[]>([]);
export const inboxRev = signal(0);
export const live = signal<LiveStatus>({ ok: false, retries: 0, retryInMs: 0 });
/** 首屏拉取失败的原因（分类后的），给界面说人话 */
export const loadError = signal<ApiError | null>(null);

configureTime({ locale });

function setState(s: DaemonState) {
  const prevLabs = JSON.stringify(daemonState.value?.labs ?? null);
  const nextLabs = JSON.stringify(s.labs ?? null);
  const hadPrev = daemonState.value !== null;
  daemonState.value = s;
  configureTime({ timeZone: s.timezone ?? null });
  approvalPolicy.value = s.approval ?? null;
  setAssistantName(s.assistantName);
  if (hadPrev && prevLabs !== nextLabs) {
    void refreshWork();
    void refreshPending();
  }
}

let started = false;

export function startLive() {
  if (started) return;
  started = true;
  getJSON<DaemonState>("/api/state").then(
    (s) => { if (!daemonState.peek()) setState(s); },
    (e) => { if (!daemonState.peek()) loadError.value = e as ApiError; },
  );
  // 界面语言每次加载都报给 daemon（同旧 web/public/i18n.js）：飞书卡片、通知这些服务端文案跟着人用的语言走
  postJSON("/api/ui/lang", { lang }).catch(() => { /* 报不上不影响界面；下次加载再报 */ });
  void refreshWork();

  // /api/events 首帧只有 state / inbox / work 和可选的 onboarding。断线期间的任务和通知需要主动补拉。
  let pulls: AbortController | undefined, received = 0;
  function loadHistory() {
    pulls?.abort();
    pulls = new AbortController();
    const { signal } = pulls;
    const failed = (e: ApiError) => { if (!signal.aborted) loadError.value = e; };
    const before = tasks.peek(), start = received;
    getJSON<Task[]>("/api/tasks", { signal }).then((t) => {
      if (!signal.aborted && tasks.peek() === before && Array.isArray(t)) tasks.value = t;
    }, failed);
    getJSON<FeedItem[]>("/api/feed?limit=50", { signal }).then((f) => {
      if (signal.aborted || !Array.isArray(f)) return;
      // 拉取期间的推送排在最前。补回的历史只进列表，不触发弹窗和系统通知。
      const pushed = feed.peek().slice(0, received - start);
      feed.value = mergeFeed(feed.peek(), [...pushed, ...f.reverse()], FEED_CAP);
    }, failed);
  }
  loadHistory();

  connectEvents({
    status: (s) => {
      const recovered = s.ok && live.peek().retries > 0;
      live.value = s;
      if (s.ok) loadError.value = null;
      if (recovered) { reconnectWork(); reconnectDecisions(); loadHistory(); }
    },
    state: (d) => setState(d as DaemonState),
    tasks: (d) => { if (Array.isArray(d)) tasks.value = d as Task[]; },
    feed: (d) => {
      ++received;
      feed.value = mergeFeed(feed.peek(), [d as FeedItem], FEED_CAP);
      for (const fn of feedListeners) fn(d as FeedItem);
    },
    // 工作看板整份推送（连上时一帧，之后有变化就推，节流 1s）：列表只靠它，不轮询；当前会话由 WorkPage 监听 workItems 同步唤醒
    work: (d) => { setWorkItems(d); },
    // 一条审批变了（要问人 / 答了 / 过期）：看着的会话立刻刷新，列表的 pending 跟上
    onboarding: (d) => { void import("./onboarding/progress.ts").then((m) => m.receiveOnboardingJob(d as OnboardingJob)); },
    decision: (d) => onDecisionEvent(d),
    inbox: (d) => { const rev = (d as { rev?: number })?.rev; if (typeof rev === "number") inboxRev.value = rev; },
  });
}
