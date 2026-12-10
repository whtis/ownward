// 前端用到的接口形状。真身在 src/contract（服务端类型推导出来的），这里是它的手抄子集——
// 为什么不直接 import：src/contract 一路引到服务端源码（bun / fs 类型），web/ 的 tsconfig 只有 DOM lib，引进来就红。
// 抄错了怎么发现：test/contract/web-mirror.ts 在根 tsc 里把两边对一遍（契约类型必须能赋给这里的类型），
// 服务端改了字段而这里没跟，verify 第 2 步就红。只抄界面真用到的字段，多余的不抄。
import type { Msg } from "./conversation/fold.ts";

export type WorkColumn = "needs-you" | "running" | "done";
export type WorkNodeState = "pending" | "running" | "done" | "failed" | "waiting" | "skipped";
export interface WorkNode { stage?: string; label: string; state: WorkNodeState; model?: string; n?: number }
export type WorkAct = "open" | "prLink" | "assistant" | "choose" | "seen";
/** 家族（同一项目、同一句原话、24h 内重复派发的 task 卡）：ids 按 lastAt 倒序，latest=true 只标代表条——列表只画代表条（×count），其余折在它下面 */
export interface WorkFamily { key: string; count: number; ids: string[]; latest: boolean }
export interface WorkItem {
  collaboration?: { rootTaskId: string; total: number; running: number; needsAttention: number; reported: number; ownColumn?: WorkColumn; ownFailed?: boolean; ownSeen?: boolean };
  id: string;
  kind: "task" | "thread" | "ask" | "pr";
  title: string;
  /** 标题行（服务端 workHeadline，≤ 24 字）：当标题，title（原话）当副标题。服务端必给；这里可选只是因为「全部」模式本地补的行（recentAsItem）没有，没有就退回原话前 24 字 */
  headline?: string;
  family?: WorkFamily;
  who: { roleId?: string; roleName: string; project: string; color?: string };
  column: WorkColumn;
  reason: string;
  pending: number;
  decisionIds?: string[];
  nodes: WorkNode[];
  conclusion: string;
  lastAt: number;
  startedAt?: string;
  links: { sessionId: string; threadIndex?: number; prUrl?: string; url?: string };
  seen: boolean;
  fresh: boolean;
  /** 用户主动「标为未读」标记（后端持久同步） */
  manualUnread?: true;
  /** 真实可验证的新增未读轮次/条数（缺省时渲染轻量未读点，绝不伪造计数） */
  unreadCount?: number;
  acts: WorkAct[];
  /** 失败 / 状态待确认 / 主助手没办成，且没看过（服务端 failed）：画 ✕ + 危险色原因（W8 评审 H1，不再拿 reason 文案猜） */
  failed?: true;
  /** 从「需要你」降下来的（服务端 aged）：failure = 失败超过 24h 没看，留在待看但画 ✕；pr = 7 天没动静的 PR，折进「PR」组 */
  aged?: "failure" | "pr";
  /** 前端自己补的行（「全部」模式里 /api/dev/recent 的会话，没上看板）：服务端没给判列，column 只是占位，不拿来说状态（评审 L3） */
  unjudged?: true;
  /** 后台定时职责 / V4 Shift 自动触发的任务 */
  automated?: true;
  /** 来自 TIS.ME（主助手事卡）的事项 */
  fromAssistant?: true;
  /** 站内多角色协作室元信息（id = "room:<roomId>"） */
  room?: {
    id: string;
    stage: string;
    status: string;
    activeSeat: string | null;
    participantCount: number;
    autoHops: number;
    maxAutoHops: number;
    devTaskId?: string;
  };
}
export interface WorkItemsPayload { items: WorkItem[]; columns: { "needs-you": number; running: number; done: number }; generatedAt: string; pinned?: import("./work/task-types.ts").PinnedView[]; archivedCount?: number }

/** /api/dev/recent 的一行（「全部」模式补上没上看板的会话） */
export interface DevRecentItem {
  id: string; project: string; title: string; askTitle: string; roleName?: string; roleId?: string; kind?: "role-main" | "room";
  automated?: true;
  fromAssistant?: true;
  providerId: string; status: string; exitCode?: number; uncertain: boolean;
  runnerState: { pending: { toolName?: string; brief?: string }[]; turn: string };
  startedAt: string; lastAt: number; msgs: number; last: string;
}

/** 待你处理的一项（runner-consumer pendingView + ApprovalService.overlayPending，src/contract/decisions.ts SessionPendingApproval）。
 *  decisionId=null：判定链还没过（超过 90s 宽限才露出来），这一项新界面不能答，只能等或去旧工作台 */
export interface PendingItem {
  requestId?: string; toolName?: string; brief?: string; at?: string; input?: unknown;
  /** 判过的是 Decision 的 tool / bash / question；没判过的是 Runner 原样的 tool / question */
  kind?: string;
  decisionId?: string | null;
  policy?: DecisionPolicy | null;
  rememberLimit?: "none" | "session" | "any";
  remember?: { kind: "bash" | "tool"; pattern: string; risky: boolean };
  question?: string; options?: { label: string; description?: string }[]; multiSelect?: boolean;
  /** 已通知手机 / Codex 预审（Decision 上的同名字段，overlayPending 带过来）；老 daemon 没有 */
  notified?: DecisionNotifiedView;
  precheck?: DecisionPrecheckView;
  /** 拍板是哪道门（Decision.gate，pendingFromDecision 带过来）：evolve 的「上线」在坞里要再点一次确认 */
  gate?: "evolve" | "routine" | "memory" | "vet" | "other";
}

/* ---- 审批（src/contract/decisions.ts） ---- */
export type ApprovalMode = "ask" | "never" | "all-access";
/** signoff = 拍板（带选项的决策卡桥进坞，src/kernel/approval/signoff.ts） */
export type DecisionKind = "tool" | "bash" | "question" | "signoff";
export interface DecisionNotifiedView { phone: string; via: "lark"; reminder?: true }
/** Codex 预审：只是参考，不参与放行 */
export type DecisionPrecheckView =
  | { by: "codex"; model?: string; risk: "low" | "medium" | "high"; summary: string; concerns?: string[]; at: string }
  | { by: "codex"; error: string; at: string };
export type DecisionChoice = "allow" | "deny" | "answer";
export interface DecisionPolicy { verdict: "allow" | "ask" | "deny"; why: string }
export interface DecisionView {
  id: string; taskId: string; sessionId: string; requestId: string; kind: DecisionKind;
  subject: { toolName: string; command?: string; brief: string; question?: string; options?: { label: string; description?: string }[]; multiSelect?: boolean };
  policy: DecisionPolicy | null;
  state: "pending" | "decided" | "expired";
  requestedAt: string;
  /** 「记住」能放到多宽（服务端派生字段，三端同一条规则）；老 daemon 没有 */
  rememberLimit?: "none" | "session" | "any";
  /** 派生：高危（服务端一处算）。胶囊条一键批准与坞的高危芯片读它；老 daemon 不带 */
  risky?: boolean;
  outcome?: { by: "policy" | "rule" | "human" | "timeout" | "all-access"; choice: DecisionChoice; answer?: string; remember?: string; at: string; via?: string; note?: string };
  /** runner = Runner 审批；action = 拍板（带选项的决策卡）。老 daemon 没有 */
  origin?: "runner" | "action";
  /** 拍板：背后的 Action id、哪道门 */
  actionId?: string;
  gate?: "evolve" | "routine" | "memory" | "vet" | "other";
  notified?: DecisionNotifiedView;
  precheck?: DecisionPrecheckView;
}
/** GET /api/approvals 的一行（src/contract/approvals.ts ApprovalsResponse[number]）。taskId / origin：批于哪件事（W6 起记的才有；没有的算「旧规则」） */
export interface ApprovalRuleView {
  id: string; scope: string; sessionId?: string; kind: string; pattern: string; createdAt: string; expiresAt?: string; hits?: number;
  taskId?: string; decisionId?: string;
  origin?: { taskId: string; title?: string; roleName?: string; project?: string };
}
/** POST /api/approvals/revoke-many 的回包 */
export interface ApprovalRevokeManyResult { msg?: string; revoked: number; backup: string | null }
export interface QueuedView { id?: string; text?: string; btw?: boolean; images?: number }
/** GET /api/work/items/:id 的 item（src/work-item.ts workItemView） */
export interface WorkItemDetail {
  id: string; title: string; task: string; roleName: string; roleId: string; project: string; projectDir: string; branch: string; kind: string;
  status: string; exitCode?: number; startedAt: string; endedAt: string; pending: number; turn: string; final: string;
}
export interface WorkThreadSlice { index: number; fromOrd: number; toOrd?: number; ask: string; startedAt: string; messages: { role: string; text: string; ts: string }[] }
export interface CollaborationView {
  rootTaskId: string; truncated: boolean; running: number; needsAttention: number; reported: number; lastAt: number;
  nodes: { id: string; taskId: string | null; parentTaskId: string | null; depth: number; title: string; roleName: string; purpose: "work" | "review" | "research"; state: "running" | "waiting" | "reported" | "ended" | "failed" | "unknown" | "missing"; summary: string; prUrl: string }[];
}
export interface WorkItemDetailResponse { ok: boolean; msg?: string; item?: WorkItemDetail | null; card?: WorkItem | null; ask?: string; report?: string; thread?: WorkThreadSlice | null; collaboration?: CollaborationView | null; roleSkill?: import("./settings/types.ts").RoleSkillTask }

export interface BreakerIncident {
  status: "paused" | "wait"; incidentId: string; reason: string; retryAt: string | null;
  sessionId?: string; commandId?: string;
}
export type AssistantControlRequest =
  | { action: "stop" | "withdraw"; target: string }
  | { action: "resolve"; target: string; confirm: "MARK_UNKNOWN_OUTCOME" };
export type AssistantTurnPhase = "starting" | "thinking" | "tool" | "responding" | "waiting";
export interface AssistantTurnStep {
  tool: string;
  detail?: string;
  at: string;
  error?: boolean;
}
export interface AssistantActiveTurn {
  commandId: string;
  messageId?: string;
  sessionId?: string;
  waiting: boolean;
  startedAt?: string;
  lastEventAt?: string;
  phase?: AssistantTurnPhase;
  currentTool?: { tool: string; detail?: string };
  stepCount?: number;
  errorCount?: number;
  recentSteps?: AssistantTurnStep[];
  partial?: string;
  model?: string;
  effort?: string;
  contextTokens?: number;
}
export interface AssistantTurnControl {
  active?: AssistantActiveTurn;
  queued: { queueId: string; messageId: string }[];
  stalled?: { commandId: string; messageId?: string };
}

/** GET /api/dev/messages（KernelSessionState + workbench 拼的几项） */
export interface DevMessages {
  messages: Msg[]; turnEnds?: { type: string; at: string; commandId?: string; reason?: string }[]; turn: string; alive?: boolean; partial?: string; pending?: PendingItem[]; queued?: QueuedView[];
  backend?: string; providerId?: string; control?: string; resume?: { id: string; tool: string; cmd: string } | null;
  plan?: { text: string; status: string }[]; tokens?: { total?: number; input?: number; output?: number }; model?: string; effort?: string; commands?: string[];
  ctxTokens?: number; ctxWindow?: number; fullAccess?: boolean; operability?: string; cwd?: string; extraDirs?: string[];
  omitted?: number; lineage?: unknown[];
  /** 会话审批档位（KernelSessionService.withDecisions）；老 daemon 没有 */
  approvalMode?: ApprovalMode;
  breaker?: BreakerIncident;
}
export interface RepoStatus {
  branch: string; dirty: number; ahead: number; behind: number; statusShort: string; diffStat: string; recentLog: string; isWorktree: boolean;
  gitOk?: boolean; upstream?: boolean; pr?: { number: number; url?: string; state?: string; isDraft?: boolean } | null;
}
export interface UsageWindow { label: string; percent: number; resetsAt?: string }
export interface UsageResponse { ok?: boolean; claude?: { windows: UsageWindow[]; plan?: string } | null; codex?: { windows: UsageWindow[]; plan?: string } | null }
/** /api/providers/catalog 的一家：claude 的 models 是字符串，codex 的是带 efforts 的对象 */
export interface ProviderCatalogEntry { label?: string; models?: (string | { slug: string; displayName?: string; efforts?: string[] })[]; efforts?: string[] }
export type ProviderCatalog = Record<string, ProviderCatalogEntry | Record<string, boolean>>;
/** 失败信封（src/contract/common.ts ApiError） */
export interface ApiFail { ok: false; msg?: string; errorCode?: string; code?: string }

/* ============ W2：发起这一侧（＋ 新建 / 派发 / 主助手 / 随便问 / 旁观）用到的形状 ============ */
/** GET /api/roles 的一个角色（src/roles.ts Role 的子集） */
export interface RoleView {
  id: string; name: string; description?: string; color?: string; type?: string; origin?: string; status?: string;
  primaryProject?: string; projects?: string[]; dirs?: string[]; conflict?: boolean; mainSession?: boolean; mainTaskId?: string; mainCanDiscard?: boolean;
}
/** POST /api/roles/resolve（src/role-auto.ts RolePreview） */
export interface RolePreview {
  ok?: boolean; msg?: string;
  auto: { roleId: string; name: string; willCreate: boolean; reason: string; by?: "task"; needsTask?: boolean; candidates?: { id: string; name: string }[]; why?: string; pending?: boolean };
  cross: null | { possible: boolean; reason: string; name: string; labels: string[]; slugs: string[]; dirs: string[] };
}
/** GET /api/assistant（src/assistant.ts threadState） */
export interface AssistantMsg {
  id: string; role: "user" | "assistant"; text: string; ts: string; replyTo?: string; threadId?: string; error?: boolean; reportFor?: string; resolves?: string;
  delivery?: "withdrawn" | "breaker-rejected" | "engine-rejected";
  resendOf?: string;
  /** 「新对话」分隔线（POST /api/assistant/new）：主会话在这里丢了上下文重开 */
  divider?: true;
  origin?: { kind: "lark"; chatId: string; messageId: string };   // 这句从飞书私聊来的（回话也发回那里）；没有 = 工作台 / App
  dispatch?: { taskId: string; roleId?: string; roleName?: string; project?: string; mode: "new" | "follow" };
  ask?: { options: { roleId: string; name: string; why?: string }[]; instruction: string };
  report?: { taskId: string; roleName?: string; project?: string; outcome: string; truncated?: boolean };
  /** 你那句附的图（只有文件名；缩略图走 /api/assistant/image?msg=&i=） */
  images?: { file: string; mediaType: string }[];
  /** 你那句附的文件（落盘在 data/uploads/<uploadScope>/） */
  uploadScope?: string;
  uploads?: { name: string; bytes: number }[];
  /** 这条回话是降级路径（一次性分派）答的；长期会话答的不带 */
  mode?: "simple";
  /** 主会话 ask_user 的卡（src/ask-ledger.ts）：text 是纯文本兜底；answer = 卡上提交过（服务端投影时补） */
  askUser?: AssistantAskUser;
  roleProposal?: AssistantRoleProposal;
  /** 你这句是在回答哪张 ask_user 卡 */
  answers?: { askId: string; picks: AskPick[] };
  /** 由 Shift 定时任务主动冒泡到主助手的元数据（仅异常/告警/自动暂停或显式 main 模式写入） */
  shift?: { jobId: string; jobName?: string; taskId?: string; status?: "error" | "alert" | "auto_paused" | "ok" };
}
export interface AssistantRoleProposal {
  id: string; kind: "domain" | "owner"; name: string; description: string;
  scope?: "" | "work" | "private"; scopes: ("" | "work" | "private")[];
  project?: string; directory?: string; dispatch: boolean;
  status: "pending" | "preparing" | "retry" | "unknown" | "created" | "dispatched" | "dismissed";
  roleId?: string; taskId?: string; msg?: string;
}
/** ask_user 卡的一题 / 一个选项 / 一题选了什么（src/ask-ledger.ts 的手抄，web-mirror 对拍） */
export interface AskOption { label: string; description: string; recommended?: true }
export interface AskQuestion { id: string; question: string; header?: string; multiSelect?: true; options: AskOption[] }
export interface AskPick { id: string; labels: string[] }
export interface AssistantAskUser { id: string; questions: AskQuestion[]; modelInput?: true; answer?: { msgId?: string; ts: string; picks: AskPick[]; freeform?: boolean } }
/** 主助手回答前「了解情况」的一条：问了哪个角色、问的什么、答了什么（src/consult-ledger.ts AssistantActivity 的手抄，web-mirror 对拍） */
export interface AssistantActivity {
  id: string; kind: "consult";
  roleId: string; roleName: string;
  /** ≤ 200 字（服务端已截） */
  question: string;
  state: "running" | "answered" | "timeout" | "failed";
  startedAt: string; endedAt?: string;
  /** 触发这次的那句 user（AssistantMsg.id）；解不出来是 "" */
  replyTo: string;
  /** answered：答复（≤ 2000 字已截）；timeout / failed：一句原因 */
  answer?: string;
  /** 答复是超时之后才到、以新消息送回主会话的 */
  late?: true;
  /** 迟到答复到达的时间（late 时才有）；endedAt 仍是超时那一刻。「其他了解情况」的时间窗按 lateAt || endedAt || startedAt 算 */
  lateAt?: string;
  /** 那次命令的结论（done / failed / interrupted / unknown / cancelled）：timeout + late 时分「超时后已答」/「没等到」 */
  outcome?: string;
}
/** 老 daemon 没有 mode / activity：前端一律按「没有」处理（长期会话、没问过谁） */
export interface AssistantState {
  messages: AssistantMsg[]; name?: string; busy?: string[]; orphans?: string[]; resolvedAsks?: string[];
  /** 已手动收口的卡片：threadKey → archivedAt ISO；若卡片之后有更新的回复/结论则自动复活 */
  archivedThreads?: Record<string, string>;
  /** session = 长期会话；simple = 降级到一次性分派 */
  mode?: "session" | "simple";
  /** 「了解情况」记录，最近 50 条，新的在前 */
  activity?: AssistantActivity[];
  control?: AssistantTurnControl;
  controls?: AssistantTurnControl[];
  breaker?: BreakerIncident;
}
/** /api/cc/sessions 的一行（CC 与 codex 合并） */
export interface CcSessionMeta { id: string; roleId?: string; roleName?: string; cwd: string; project: string; title: string; firstUser?: string; mtime: number; active: boolean; kind?: string }
export interface CcRead { messages: { role: string; text: string; name?: string; ts?: string; images?: string[]; askUser?: AssistantAskUser }[]; offset: number; truncated: boolean; before?: number; revision?: string }
/** /api/fs/dirs */
export interface FsDirs { ok: boolean; msg?: string; path: string | null; parent: string | null; entries: { name: string; path: string; git?: boolean }[]; truncated?: boolean }

/* ============ W3：今日（src/contract/today.ts） ============ */
export type ActionKind = "reply" | "review" | "approve" | "follow_up" | "decide";
export interface ActionStageView {
  status: "queued" | "running" | "ready" | "failed" | "stale"; kind: "reply_draft" | "review_brief";
  attempt: number; updatedAt: string; error?: string; preview?: string; outcome?: string;
}
/** GET /api/actions 的一条（src/actions.ts Action） */
export interface ActionView {
  id: string; kind: ActionKind; source: string; title: string; reason: string;
  state: "open" | "snoozed" | "processing" | "resolved" | "dismissed";
  createdAt: string; updatedAt: string; snoozedUntil?: string; expiresAt?: string;
  ref: { chat_id?: string; task_id?: string; url?: string; mail_id?: string; note?: string; investigated_at?: string; vet_id?: string; role_id?: string };
  stage?: ActionStageView; options?: string[];
}
/** GET /api/actions/stage?id= 的草稿正文（src/actions.ts StageArtifact） */
export interface StageArtifactView { actionId: string; kind: string; createdAt: string; body: string; caveats: string[]; basis: { label: string; at?: string }[] }
export interface ShelfItemView {
  id: string; category: "suggestion" | "risk" | "pattern"; title: string; detail: string; createdAt: string; expiresAt: string;
  actionSuggestion?: { kind: "task" | "action"; label: string; dir?: string; prompt?: string; role?: string };
}
export interface ProactiveRuleView { id: string; role: string; source: string; mode: "off" | "observe" | "auto"; configured?: string; stats: { declined: number; would: number; adopted: number; dismissed: number; auto: number } }
export interface ProactiveOverview { enabled: boolean; rules: ProactiveRuleView[] }
export interface GoalView { id: string; text: string; done: boolean; project?: string }
export interface GoalsView { week: string; updatedAt?: string; goals: GoalView[] }
export interface StewardView {
  id: string; name: string; icon: string; type: "lead" | "project"; presence: string; summary: string;
  runningTaskCount: number; openActionCount: number; gitDirty?: boolean; changes?: number; daysSinceLog?: number; staleLog?: boolean;
}
export interface AttentionView { taskId: string; project: string; kind: string; title: string; detail: string; age: number; since: number }
export interface MeetingView { id: string; title: string; start: string; end: string; organizer: string; meetingUrl: string; appLink: string }
/** GET /api/routines 的一张卡（src/routines.ts todayRoutines） */
export interface RoutineCard {
  id: string; name: string; docUrl?: string; time: string; date: string; period?: string;
  isToday: boolean; overdue: boolean; nextLabel: string; daysUntil: number; status: string;
  hasDraft: boolean; error?: string; taskId?: string; stale: boolean;
}
/** GET /api/routines/draft?id=&date= */
export interface RoutineDraftView { ok?: boolean; draft?: string; stale?: boolean; materialDays?: string[]; materialPeople?: string[]; sources?: { url?: string; hash?: string; fetchedAt?: string }[]; warnings?: string[] }
/** GET /api/system/verticals 的 navigation（src/verticals.ts ExternalVerticalNavigationItem） */
export interface VerticalNavItem { verticalId: string; id: string; label: string; href: string; state: "ready" | "degraded" }
/** GET /api/search 的一条命中 */
export interface SearchHit { taskId: string; snippet?: string; project: string; title: string; archived?: boolean }
/** GET /api/shifts 的单次运行记录与 Shift 任务项（今日页与日历共用） */
export interface TodayShiftRunView {
  runAt: string;
  scheduledFor: string;
  endedAt?: string;
  manual?: boolean;
  taskId?: string;
  status: "running" | "ok" | "error" | "skipped";
  summary?: string;
  error?: string;
}
export interface ShiftLatestDraftView {
  jobId: string;
  date: string;
  title: string;
  status: ReportDraftSummaryView["status"];
  docUrl?: string;
}
export interface TodayShiftView {
  id: string;
  name: string;
  enabled: boolean;
  schedule:
    | { kind: "at"; at: string }
    | { kind: "every"; everyMs: number; anchorMs?: number }
    | { kind: "cron"; expr: string; tz?: string }
    | { kind: "dates"; dates: string[]; tz?: string };
  prompt: string;
  roleId?: string;
  roleName?: string;
  sessionTarget: "isolated" | "persistent";
  delivery: "silent" | "announce" | "main";
  state: {
    nextRunAtMs: number | null;
    runningAtMs?: number | null;
    runningTaskId?: string | null;
    lastRunAtMs?: number | null;
    lastStatus?: "ok" | "error" | "skipped";
    lastError?: string;
    consecutiveErrors: number;
  };
  recentRuns?: TodayShiftRunView[];
  latestDraft?: ShiftLatestDraftView;
}
/** GET /api/report-drafts 的待审报告草稿摘要与详情 */
export interface ReportDraftSummaryView {
  id: string;
  jobId: string;
  date: string;
  title: string;
  roleId?: string;
  roleName?: string;
  status: "pending" | "writing" | "written" | "skipped";
  diffSummary: string;
  preview: string;
  docUrl?: string;
  sourceTaskId?: string;
  writeTaskId?: string;
  lastError?: string;
  updatedAt: string;
}
export interface ReportDraftDetailView extends ReportDraftSummaryView {
  content: string;
  filePath: string;
}
