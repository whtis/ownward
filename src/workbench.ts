// 工作台 API：客户端六个 tab 的数据与操作。
// 飞书读写走 lark-cli 的 user 身份（你的账号）；vault 只允许读 vault 目录内的 md。
import { isStrictlyWithin, isWithin } from "./path-within.ts";
import { existsSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "fs";
import { basename, isAbsolute, join, normalize, relative, resolve, sep } from "path";
import { lookup } from "dns/promises";
import { listActions, resolveAction, setActionState } from "./actions.ts";
import { loadTasks } from "./dispatch.ts";
import { noticeService, noticeSource, noticeTime, type Notice } from "./kernel/approval/notices.ts";
import { chatMeta, markRead, touchChat } from "./lark-state.ts";
import { RESEARCH_DIR, VAULT_ROOT } from "./paths.ts";
import { CONFIG_ROOT, DATA, ROOT, SOURCE_ROOT, cfg, expandHome, log, run, tailRead } from "./util.ts";
import {
  VAULT_LIST_CAP, applyNotePref, buildLinkIndex, findBacklinks, intMtimeMs, notePrefsView, readNotePrefs, resolveVaultAsset,
  saveVaultNote, scanVault, searchVault, writeNotePrefs, type LinkIndex, type VaultIndex,
  compactVaultList,
} from "./vault-notes.ts";
import { parseSessionMigrationMode, validateSessionRunnerTaskIds } from "./kernel/sessions/contracts.ts";
import { createNewSessionService, createSessionService, effectiveSessionMode } from "./session-service.ts";
import { connectorConfig } from "./connector-config.ts";

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
/** Accept-Encoding 里 gzip 的 q 值 > 0 才算收（`gzip;q=0` 是明确拒绝；`*` 同理）。导出给测试 */
export function acceptsGzip(header: string | null): boolean {
  let star: boolean | null = null;
  for (const part of String(header || "").toLowerCase().split(",")) {
    const [name, ...params] = part.trim().split(";").map((x) => x.trim());
    const qp = params.find((x) => x.startsWith("q=")), q = qp ? Number(qp.slice(2)) : 1;
    if (name === "gzip") return Number.isFinite(q) && q > 0;
    if (name === "*") star = Number.isFinite(q) && q > 0;
  }
  return star === true;
}
/** 大列表用：请求声明收 gzip 且正文 ≥ 8KB（按 UTF-8 字节数）才压；curl 不带就原样回，verify 第 5 步与契约快照照旧能读 */
function jsonMaybeGzip(req: Request, data: unknown): Response {
  const body = Buffer.from(JSON.stringify(data));
  if (body.byteLength < 8_192 || !acceptsGzip(req.headers.get("accept-encoding"))) return new Response(body, { headers: { "Content-Type": "application/json" } });
  return new Response(Bun.gzipSync(body), { headers: { "Content-Type": "application/json", "Content-Encoding": "gzip", Vary: "Accept-Encoding" } });
}
const stripWeakEtag = (t: string) => t.trim().replace(/^W\//i, "");
/** If-None-Match 弱比较（RFC 9110 §13.1.2）。导出给测试 */
export function etagMatches(header: string | null, etag: string): boolean {
  if (!header) return false;
  const target = stripWeakEtag(etag);
  return header.split(",").some((part) => {
    const trimmed = part.trim();
    return trimmed === "*" || (trimmed.length > 0 && stripWeakEtag(trimmed) === target);
  });
}
/** 轮询热路径（/api/dev/messages）：带弱 ETag；命中 If-None-Match 回 304 免传输与端侧解码；≥8KB 按需 gzip */
export function jsonWithEtag(req: Request, data: unknown): Response {
  const body = Buffer.from(JSON.stringify(data));
  const etag = `W/"${Bun.hash(body).toString(36)}-${body.byteLength}"`;
  const baseHeaders: Record<string, string> = {
    ETag: etag,
    "Cache-Control": "no-cache",
    Vary: "Accept-Encoding",
  };
  if (etagMatches(req.headers.get("if-none-match"), etag)) {
    return new Response(null, { status: 304, headers: baseHeaders });
  }
  if (body.byteLength >= 8_192 && acceptsGzip(req.headers.get("accept-encoding"))) {
    return new Response(Bun.gzipSync(body), {
      headers: { ...baseHeaders, "Content-Type": "application/json", "Content-Encoding": "gzip" },
    });
  }
  return new Response(body, { headers: { ...baseHeaders, "Content-Type": "application/json" } });
}

const DOWNLOADS_ROOT = resolve(expandHome("~/Downloads"));
export function isDownloadsPath(dir: string): boolean {
  const absolute = resolve(expandHome(dir));
  return absolute === DOWNLOADS_ROOT || absolute.startsWith(`${DOWNLOADS_ROOT}${sep}`);
}

export function createAsyncSnapshotCache<T>(ttlMs:number,now:()=>number=Date.now){
  let cached:{at:number;value:T}|undefined,inflight:Promise<T>|undefined;
  return async(load:()=>Promise<T>):Promise<T>=>{
    if(cached&&now()-cached.at<ttlMs)return cached.value;
    if(inflight)return inflight;
    inflight=load().then(value=>{cached={at:now(),value};return value;}).finally(()=>{inflight=undefined;});
    return inflight;
  };
}

/** 最近会话的全部行（未切归档、未截 100）：/api/dev/recent 与工作看板投影（work-items.ts）共用，3s 快照合并多端轮询。
 *  ik = 会话索引里那一行的 key（读消息切线程用），task / modelInput 是标题规则要的——这三个只给服务端，/api/dev/recent 不下发 */
export async function recentSessionRows(options: { includeEmpty?: boolean } = {}) {
  const snapshot = await recentSessionsSnapshot(async()=>{
    // 读数全部来自派生索引：扫描只重投影签名变了的会话（没事发生时就是几十次 stat），不再把 100 个会话各重放一遍
    const { normalizeLegacySessionState, sessionIndex, sweepSessionIndex } = await import("./session-index.ts");
    await sweepSessionIndex({ maxAgeMs: 2_000, roots: cfg.architecture?.allowedRoots ?? [] });
    const { SessionRepository } = await import("./sessions/repository.ts");
    // Ownward 主会话（org-main）不是一件事：它的对话就是主助手那条线（/api/assistant），不进最近会话与看板
    const allTasks = loadTasks();
    const orgTaskIds = new Set(allTasks.filter((t) => t.kind === "org-main").map((t) => t.id));
    const tasks = allTasks.filter((t) => t.engine && t.kind !== "routine" && t.kind !== "evolve" && t.kind !== "org-main");
    const sessionByTask = new Map<string, string>();
    const sessionRecByTask = new Map<string, import("./sessions/repository.ts").SessionRecord>();
    try {
      for (const session of new SessionRepository(DATA).list()) {
        for (const taskId of session.taskIds) {
          sessionByTask.set(taskId, session.id);
          sessionRecByTask.set(taskId, session);
        }
      }
    } catch (e) { log(`recent sessions repository read failed, fallback legacy: ${e}`); }
    const rows = new Map(sessionIndex().list().map((r) => [r.key, r]));
    // 会话列表的标题和看板同名（workItemTitle）：人的原话优先，模型起的 title 垫底
    const { assistantState } = await import("./assistant.ts");
    const { assistantIndex, buildAssistantOriginContext, classifyTaskAssistantOrigin, workItemTitle } = await import("./work-items.ts");
    const asState = assistantState() as any;
    const asks = assistantIndex(asState);
    let ledger: import("./agent-mcp.ts").MainRequest[] = [];
    try { ledger = (await import("./agent-mcp.ts")).readLedger(); } catch {}
    const topicMasterTaskIds = new Set<string>();
    try {
      const { loadTopics } = await import("./orchestrator/topics.ts");
      for (const tp of loadTopics()) if (tp.masterTaskId) topicMasterTaskIds.add(tp.masterTaskId);
    } catch {}
    const originCtx = buildAssistantOriginContext({ assistant: asState, ledger, orgTaskIds, topicMasterTaskIds });
    const shiftTaskIds = new Set<string>();
    try {
      const { loadShifts } = await import("./shift/store.ts");
      for (const j of loadShifts()) {
        if (j.state.runningTaskId) shiftTaskIds.add(j.state.runningTaskId);
        if (j.state.persistentTaskId) shiftTaskIds.add(j.state.persistentTaskId);
        for (const r of j.recentRuns) if (r.taskId) shiftTaskIds.add(r.taskId);
      }
    } catch {}
    const list = tasks
      .map((t) => {
        const sessionId = sessionByTask.get(t.id);
        const row = (sessionId ? rows.get(`runner:${sessionId}`) : undefined) ?? rows.get(`legacy:${t.id}`) ?? rows.get(`codex:${t.id}`);
        let lastAt = +new Date(t.endedAt || t.startedAt) || 0, dk = t.id;   // 去重键：同一 codex rollout 被多次接管会生成多个任务，只留最新
        if (row) { lastAt = row.kind === "legacy" ? (row.lastAt || lastAt) : Math.max(lastAt, row.lastAt); if (row.kind === "runner") dk = sessionId!; else if (row.kind === "codex") dk = sessionByTask.get(t.id) ?? row.sessionId; }
        // Claude 的 /new 会轮换 native ref，但每个真实 Task 仍须单独展示；仅 Codex 接管副本去重。
        if (t.mode === "codex-bg") dk = sessionByTask.get(t.id) ?? dk;
        const provider = row?.kind === "runner" ? row.providerId : (t.mode === "codex-bg" ? "codex" : "claude");
        const automated = !!(t.automation || t.kind === "routine" || t.shiftJobId || shiftTaskIds.has(t.id));
        const sRec = sessionRecByTask.get(t.id);
        const origin = classifyTaskAssistantOrigin(t, { automated, sessionSource: sRec?.source, sessionFork: sRec?.fork }, originCtx);
        const runnerState = row?.kind === "legacy"
          ? normalizeLegacySessionState(t, { turn: row.turn, pending: row.pending })
          : { pending: row?.pending ?? [], turn: row?.turn ?? "" };
        return { id: t.id, project: t.project, title: t.title || String(t.task || "").slice(0, 80), askTitle: workItemTitle(t, asks.get(t.id)?.ask),
          ...(t.roleName ? { roleName: t.roleName } : {}),   // 接这个任务的角色（派发时定死，见 dispatch.ts）
          ...(t.roleId ? { roleId: t.roleId } : {}), ...(t.modelInput ? { modelInput: true as const } : {}), task: String(t.task || ""),
          ...(t.kind === "role-main" ? { kind: t.kind } : {}),
          ...(automated ? { automated: true as const } : {}),
          ...(origin.fromAssistant ? { fromAssistant: true as const } : {}),
          ...(origin.excluded ? { nonAssistant: true as const } : {}),
          mode: t.mode, backend: provider, providerId: provider, status: t.status, exitCode: t.exitCode, uncertain: !!t.uncertain,
          runnerState, startedAt: t.startedAt, lastAt, msgs: row?.msgs ?? 0, userMsgs: row?.userMsgs ?? 0, last: row?.lastText ?? "", dk, ik: row?.key };
      })
      .sort((a, b) => b.lastAt - a.lastAt || (+new Date(b.startedAt) || 0) - (+new Date(a.startedAt) || 0) || (a.id < b.id ? 1 : -1));
    return list;
  });
  // 角色工作区按真实 task 展示，连刚建好的空会话也保留；旧最近会话仍按原先的消息/接管副本规则过滤。
  if (options.includeEmpty) return snapshot.map(({ dk, ...s }) => s);
  const seenDk = new Set<string>();
  return snapshot.filter((s) => s.msgs > 0 && !seenDk.has(s.dk) && seenDk.add(s.dk)).map(({ dk, ...s }) => s);
}

/** 一件事的详情：任务 / 线程 → 结论、各段产物、时间线（work-item.ts）+ 这张卡（work-items.ts）+ 原话全文、结论全文、线程切片。
 *  主助手的问（as:）和 PR（pr:）没有任务详情，item 为 null，只给卡 */
export async function workItemDetail(id: string) {
  const W = await import("./work-items.ts");
  const extra = id ? await W.workItemExtras(id) : null;
  if (!extra) return { status: 404, body: { ok: false as const, msg: "没有这件事" } };
  if (!extra.taskId) return { status: 200, body: { ok: true as const, item: null, card: extra.card, ask: extra.ask, report: extra.report, thread: null, notices: [] as Notice[] } };
  const task = loadTasks().find((t) => t.id === extra.taskId);
  if (!task) return { status: 404, body: { ok: false as const, msg: "没有这个任务" } };
  let finalText = "", pending = 0, turn = "";
  try {
    const st: any = await (await sessionService(task.id)).service.state(task.id);
    pending = (st.pending ?? []).length; turn = st.turn ?? "";
    // 最终结论 = 会话里最后一条有正文的 agent 回复（直接显示，不经模型转述）
    const last = [...(st.messages ?? [])].reverse().find((m: any) => m.role === "assistant" && typeof m.text === "string" && m.text.trim());
    finalText = last?.text ?? "";
  } catch { /* 会话读不出来就只给任务和流水线 */ }
  const { workItemView } = await import("./work-item.ts");
  const item = workItemView(task, { finalText: extra.thread ? extra.report : finalText, pending: extra.thread && extra.card?.column === "done" ? 0 : pending, turn });
  // 人对这件事做过的决定（最近 20 条，含已告诉 agent 的）：consumedAt 为空 = 还在等 agent 下一轮
  const notices = noticeService().list({ taskId: task.id }).slice(-20);
  const { collaborationView } = await import("./collaboration-view.ts"), { readLedger } = await import("./agent-mcp.ts"), { workItemsSnapshot } = await import("./work-items.ts");
  const collaboration = collaborationView(task.id, loadTasks(), readLedger(), (await workItemsSnapshot()).items);
  return { status: 200, body: { ok: true as const, item, card: extra.card, ask: extra.ask, report: extra.report, thread: extra.thread, notices, collaboration } };
}

/** POST /api/work/items/:id/note：对这件事补一句。只记录、不发送；这件事没有任务（主助手的一问 / PR 卡）就如实 409，不回假 ok */
export async function workItemNote(id: string, body: { text?: unknown; source?: unknown }): Promise<{ status: number; body: { ok: true; notice: Notice } | { ok: false; msg: string; errorCode?: "WORK_ITEM_NO_TASK" } }> {
  const text = typeof body.text === "string" ? body.text.trim() : "";
  if (!text) return { status: 400, body: { ok: false, msg: "text 不能为空" } };
  if (text.length > 2000) return { status: 400, body: { ok: false, msg: "text 超过 2000 字" } };
  const m = /^(.+)#(\d+)$/.exec(id);
  let taskId = id.startsWith("pr:") || id.startsWith("as:") ? "" : m ? m[1] : id;
  if (id.startsWith("room:")) {
    const { isRoomsLabEnabled, labDisabledMessage } = await import("./labs.ts");
    if (!isRoomsLabEnabled()) return { status: 403, body: { ok: false, msg: labDisabledMessage("rooms") } };
    const { getRoom } = await import("./rooms/store.ts");
    const room = getRoom(id.slice("room:".length), DATA);
    const devP = room?.participants.find((p) => p.seat === "dev");
    taskId = devP?.taskId || room?.activeTaskId || room?.participants.find((p) => p.taskId)?.taskId || "";
  }
  if (!taskId) return { status: 409, body: { ok: false, errorCode: "WORK_ITEM_NO_TASK", msg: "这件事还没有交给 agent，补的话没处告诉" } };
  if (!loadTasks().some((t) => t.id === taskId)) return { status: 404, body: { ok: false, msg: "没有这件事" } };
  const notice = noticeService().record({ taskId, kind: "note", source: noticeSource(body.source), text: `用户在 ${noticeTime(Date.now())} 补充：${text}` });
  return { status: 200, body: { ok: true, notice } };
}

// POST /api/actions/choose 的实现搬到 action-choice.ts：拍板类 Decision（kernel/approval/signoff）作答时走同一条路，
// Kernel 不该反向 import 整个 workbench。这里原名转出，老调用方 / 测试不变
import { chooseActionOption } from "./action-choice.ts";
export { chooseActionOption };
// 最近会话从派生索引读（session-index.ts），已经很便宜；短 TTL 只为把多端同时轮询合并成一次扫描。
const recentSessionsSnapshot=createAsyncSnapshotCache<any[]>(3_000);
// /api/projects 要 realpath/stat 扫历史任务与最近 CLI 会话（冷态实测 ~900ms）；按 allowedRoots/DATA 缓存 30s，增删收藏立刻失效。
const PROJECTS_CACHE_TTL_MS = 30_000;
let projectsCache: { key: string; at: number; value: { name: string; dir: string }[] } | null = null;
export function invalidateProjectsCache(): void { projectsCache = null; }

/**
 * 忙时输入队列：GET 投影；POST {action:"remove",queueId} 撤一条还没发出的。
 * 只认 queueId，不认下标——客户端手里是轮询快照，按下标撤会删掉另一条且无人察觉。
 */
export async function queueRouteResponse(method:string,id:string,state:()=>Promise<{queued?:unknown[]}>,remove:(queueId:string)=>Promise<{removed:boolean;queued:unknown[]}>,body?:{action?:unknown;queueId?:unknown}):Promise<Response>{
  if(!id)return json({ok:false,msg:"缺 id"},400);
  if(method==="GET"){const current=await state();return json({ok:true,queued:current.queued??[]});}
  if(method!=="POST")return json({ok:false,msg:"方法不支持"},405);
  if(body?.action!=="remove")return json({ok:false,msg:"只支持 action=remove"},400);
  const queueId=typeof body?.queueId==="string"?body.queueId:"";
  if(!queueId)return json({ok:false,msg:"缺 queueId"},400);
  const r=await remove(queueId);
  // 撤不到必须说出来：本轮刚结束、这条已经合并发出去了就是这个结果，静默回 ok 会让人以为撤掉了
  if(!r.removed)return json({ok:false,errorCode:"QUEUE_ITEM_GONE",msg:"这条已经发出，或已不在队列里",queued:r.queued},409);
  return json({ok:true,msg:"已撤回",queued:r.queued});
}
function sessionError(error:any):Response{const code=typeof error?.code==="string"?error.code:undefined,unavailable=new Set(["RUNNER_UNAVAILABLE","RUNNER_CONTROL_TIMEOUT","RUNNER_PROVIDER_UNAVAILABLE","RUNNER_PROVIDER_MISSING","RUNNER_PROVIDER_DEGRADED"]),conflict=code==="SESSION_RUNNER_DRAIN_REQUIRED"||code==="SESSION_EXTERNAL_ACTIVE"||code==="SESSION_CONTROL_BUSY"||!!code?.startsWith("SESSION_HANDOFF_")||!!code?.startsWith("SESSION_RECONFIGURE_")||!!code?.startsWith("SESSION_FORK_"),status=unavailable.has(code??"")?503:conflict?409:400,known:Record<string,string>={RUNNER_UNAVAILABLE:"Runner 不可用，请使用原 commandId 查询结果",RUNNER_CONTROL_TIMEOUT:"Runner 结果未知，请使用原 commandId 查询结果",SESSION_RUNNER_DRAIN_REQUIRED:"Runner 命令尚未收敛，暂不能切回旧链写入"},raw=String(error instanceof Error?error.message:error),safe=/(?:ENOENT|lstat|\/Users\/|\/var\/|\.sock)/.test(raw)?"Session 操作失败":raw.slice(0,240);return json({ok:false,msg:code?(known[code]??safe):safe,...(code?{errorCode:code}:{}),...(typeof error?.commandId==="string"?{commandId:error.commandId}:{}),...(typeof error?.runId==="string"?{runId:error.runId}:{}),...(error?.outcomeUnknown===true?{outcomeUnknown:true}:{})},status);}

/** ApprovalService 的错误带着自己的状态码（409 已收敛 / 400 选项不对 / 404 不存在）；其余（Runner 不可用之类）按会话错误映射 */
function decisionError(error: any): Response {
  if (error?.name === "DecisionError" && typeof error.status === "number") return json({ ok: false, msg: String(error.message), errorCode: error.code, ...(error.decision ? { decision: error.decision } : {}) }, error.status);
  return sessionError(error);
}
function decisionVia(v: unknown, fallback: "web" | "mobile"): "web" | "lark" | "mobile" | "api" { return v === "web" || v === "mobile" || v === "api" ? v : fallback; }
async function sessionService(taskId: string) { const mode=effectiveSessionMode(taskId);return{mode,service:createSessionService(taskId,cfg.architecture?.allowedRoots??[])}; }

async function lark(args: string[]): Promise<any> {
  const r = await run(["lark-cli", ...args, "--format", "json"], { timeoutMs: 30_000 });
  let parsed: any = null;
  try { parsed = JSON.parse(r.stdout); } catch { /* not json */ }
  if (parsed?.ok === false || r.code !== 0) {
    const m = parsed?.error?.message || r.stderr.slice(0, 200) || "lark-cli error";
    // 常见场景翻译成人话
    if (/access denied|user_unauthorized/i.test(m)) {
      throw new Error("飞书拒绝了该操作（外部租户会话通常不允许 API 代发；内部会话正常）");
    }
    throw new Error(m.slice(0, 200));
  }
  return parsed?.data ?? parsed;
}

/** lark-cli 已把 content 渲染成可读文本；清洗掉客户端渲染不了的伪标记 */
function larkText(msg: any): string {
  const c = msg.content;
  let text: string;
  if (typeof c === "string") {
    try {
      const parsed = JSON.parse(c);
      text = parsed?.text ? String(parsed.text) : c;
    } catch { text = c; }
  } else {
    return `[${msg.msg_type || "消息"}]`;
  }
  return text
    .replace(/!\[Image\]\([^)]*\)/g, "[图片]")
    .replace(/\(img_key:[^)]*\)/g, "")
    .replace(/<card title="([^"]*)"[^>]*>/g, "【卡片】$1\n")
    .replace(/<\/?(p|div|br)[^>]*>/g, "\n")
    .replace(/<\/?[a-z][^>]*>/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .slice(0, 2000);
}

// 会话原始列表缓存：每次拉取要派生两个 lark-cli 进程（~1s），60s TTL + 过期先回旧值后台刷新。
// single-flight：冷启动/SWR 共享同一个 refresh Promise，并发请求不重复派进程
let chatsCache: { at: number; p2p: any; groups: any } | null = null;
let chatsPromise: Promise<{ at: number; p2p: any; groups: any }> | null = null;

function fetchChatLists() {
  if (!chatsPromise) {
    chatsPromise = (async () => {
      // 分开拉：p2p 和群各一页，避免第一页被群刷满导致私聊不可见
      const [p2p, groups] = await Promise.all([
        lark(["im", "+chat-list", "--as", "user", "--types", "p2p"]),
        lark(["im", "+chat-list", "--as", "user"]),
      ]);
      chatsCache = { at: Date.now(), p2p, groups };
      return chatsCache;
    })().finally(() => { chatsPromise = null; });
  }
  return chatsPromise;
}

async function rawChatLists(): Promise<{ p2p: any; groups: any }> {
  if (!chatsCache) return fetchChatLists();
  if (Date.now() - chatsCache.at > 60_000) {
    fetchChatLists().catch(() => {}); // stale-while-revalidate
  }
  return chatsCache;
}

// vault 文件索引缓存：递归遍历 + 每文件 statSync 会阻塞事件循环，30s TTL 足够；
// 工作台自己写过 vault（保存/新建）立刻作废，不然刚存的笔记在「最近更新」里要等半分钟
let vaultCache: { at: number; index: VaultIndex } | null = null;
let linkCache: { at: number; index: LinkIndex } | null = null;
let vaultCapLogged = false;
function vaultIndex(): VaultIndex {
  if (vaultCache && Date.now() - vaultCache.at < 30_000) return vaultCache.index;
  const index = scanVault(VAULT_ROOT);
  if (index.files.length > VAULT_LIST_CAP && !vaultCapLogged) {
    vaultCapLogged = true;
    log(`[notes] vault 共 ${index.files.length} 篇，笔记列表只回最近修改的 ${VAULT_LIST_CAP} 篇（其余可全文搜索）`);
  }
  vaultCache = { at: Date.now(), index };
  return index;
}
function vaultLinks(): LinkIndex {
  if (linkCache && Date.now() - linkCache.at < 30_000) return linkCache.index;
  linkCache = { at: Date.now(), index: buildLinkIndex(vaultIndex().files) };
  return linkCache.index;
}
function invalidateVault() { vaultCache = null; linkCache = null; }
const NOTE_PREFS_FILE = join(DATA, "notes-prefs.json");
/** 客户端传来的 vault 内 md 绝对路径 → 规范化的绝对路径；越界或不是 md 回 null */
function vaultNotePath(raw: unknown): string | null {
  const full = normalize(expandHome(String(raw || "")));
  return isStrictlyWithin(VAULT_ROOT, full) && full.endsWith(".md") ? full : null;
}
const vaultRelOf = (full: string) => relative(VAULT_ROOT, full).split(sep).join("/").replace(/\.md$/, "");

// 飞书文档解析缓存（进程生命周期内不重拉）
const docCache = new Map<string, any>();

/** 抓取目标是否指向本机/私网/链路本地：SSRF 兜底（安全评审 LOW#5）。个人机风险有限，但拦一层防内网扫描。 */
function isPrivateHost(host: string): boolean {
  const h = host.toLowerCase();
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".internal") || h.endsWith(".local")) return true;
  const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (m) {
    const [a, b] = [parseInt(m[1], 10), parseInt(m[2], 10)];
    if (a === 127 || a === 10 || a === 0) return true;              // loopback / private / this-host
    if (a === 172 && b >= 16 && b <= 31) return true;               // 172.16-31.x
    if (a === 192 && b === 168) return true;                        // 192.168.x
    if (a === 169 && b === 254) return true;                        // link-local (含云 metadata 169.254.169.254)
  }
  if (h === "::1" || h.startsWith("[::1") || h.startsWith("fd") || h.startsWith("fe80")) return true;  // IPv6 本机/私网
  return false;
}

/** 研究沉淀：抓标题 → AI 摘要 → 追加 vault research/YYYY-MM-DD.md */
async function saveResearch(url: string, note?: string): Promise<string> {
  let title = url, excerpt = "";
  try {
    const researchHost = new URL(url).hostname;
    if (isPrivateHost(researchHost)) throw new Error("拒绝抓取本机/私网地址");
    // DNS rebinding：域名可能解析到私网/云 metadata IP。isPrivateHost 只看字面 host，这里按解析结果再挡一层。
    const resolved = await lookup(researchHost, { all: true }).catch(() => [] as { address: string }[]);
    if (resolved.some((a) => isPrivateHost(a.address))) throw new Error("拒绝抓取解析到私网的地址");
    const res = await fetch(url, { signal: AbortSignal.timeout(15_000), headers: { "User-Agent": "Mozilla/5.0" }, redirect: "manual" });
    const html = (await res.text()).slice(0, 200_000);
    title = html.match(/<title[^>]*>([^<]+)<\/title>/i)?.[1]?.trim().slice(0, 100) || url;
    excerpt = html.replace(/<script[\s\S]*?<\/script>/gi, "").replace(/<style[\s\S]*?<\/style>/gi, "")
      .replace(/<[^>]+>/g, " ").replace(/\s{2,}/g, " ").trim().slice(0, 6000);
  } catch { /* 页面抓不到也要能存 */ }

  let summary = note || "";
  if (excerpt.length > 300) {
    const { llmJson } = await import("./llm.ts");
    const r = await llmJson(`用两三句话总结这个网页的核心内容，输出严格 JSON：{"summary":"..."}\n\n标题：${title}\n正文节选：${excerpt}`);
    if (r?.summary) summary = note ? `${r.summary}（备注：${note}）` : r.summary;
  }

  const { appendFileSync, mkdirSync } = await import("fs");
  const { fmt } = await import("./util.ts");
  const dir = RESEARCH_DIR;
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${fmt(new Date(), "date")}.md`);
  if (!existsSync(file)) writeFileSync(file, `# ${fmt(new Date(), "date")} 资料\n\n`);
  appendFileSync(file, `- [${title.replace(/[[\]]/g, "")}](${url})${summary ? ` — ${summary}` : ""}\n`);
  log(`research saved: ${title}`);
  return `已存: ${title.slice(0, 40)}`;
}

// 项目收藏（启动器数据源）
const PROJECTS_FILE = join(DATA, "projects.json");
function loadProjects(): { name: string; dir: string }[] {
  try { return JSON.parse(readFileSync(PROJECTS_FILE, "utf8")); } catch { return []; }
}
function saveProjects(list: { name: string; dir: string }[]) {
  writeFileSync(PROJECTS_FILE, JSON.stringify(list, null, 2));
}

// open_id → 姓名缓存：持久化 + 负缓存（外部租户查不到就记空，不再反复重查——这是切会话慢的主因之一）
const NAMES_FILE = join(DATA, "lark-names.json");
let nameCache: Map<string, string> | null = null;

function loadNames(): Map<string, string> {
  if (!nameCache) {
    try { nameCache = new Map(Object.entries(JSON.parse(readFileSync(NAMES_FILE, "utf8")))); }
    catch { nameCache = new Map(); }
  }
  return nameCache;
}

function saveNames() {
  writeFileSync(NAMES_FILE, JSON.stringify(Object.fromEntries(nameCache!), null, 2));
}

async function resolveNames(ids: string[]): Promise<Map<string, string>> {
  const cache = loadNames();
  const missing = [...new Set(ids)].filter((id) => id?.startsWith("ou_") && !cache.has(id));
  if (!missing.length) return cache;
  try {
    // 一次批量解析，替代原先的 N 个并行单查
    const data = await lark(["contact", "+search-user", "--as", "user", "--user-ids", missing.join(",")]);
    const found = new Map((data.users || []).map((u: any) => [u.open_id, u.localized_name || u.name || ""]));
    for (const id of missing) cache.set(id, (found.get(id) as string) || ""); // 查不到的负缓存
    saveNames();
  } catch { /* 本轮解析失败，下次再试 */ }
  return cache;
}

/** HEIC → JPEG：收原始字节，macOS sips 转码后回传 jpeg。皮肤壁纸与对话附件共用一份实现
 *  （Chromium 解不了 HEIC：不先转，前端既画不出预览也编不出 base64）。 */
async function heicToJpeg(req: Request): Promise<Response> {
  const raw = await readLimitedBody(req, 20 * 1024 * 1024);
  if (!raw.ok) return json({ ok: false, msg: "图片太大（>20MB）" }, 413);
  const bin = raw.bin;
  const { convertHeicToJpeg } = await import("./skins.ts");
  const r = await convertHeicToJpeg(bin);
  if (!r.ok || !r.jpeg) return json({ ok: false, msg: r.msg || "转码失败" }, 400);
  return new Response(r.jpeg, { headers: { "Content-Type": "image/jpeg" } });
}

/** 不信任 Content-Length：chunked/缺失/伪造时也必须在读取过程中硬停。 */
async function readLimitedBody(req: Request, max: number): Promise<{ ok: true; bin: Buffer } | { ok: false }> {
  const reader = req.body?.getReader();
  if (!reader) return { ok: true, bin: Buffer.alloc(0) };
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) { await reader.cancel().catch(() => {}); return { ok: false }; }
    chunks.push(value);
  }
  return { ok: true, bin: Buffer.concat(chunks.map((c) => Buffer.from(c)), size) };
}

export async function handleWorkbench(req: Request, url: URL): Promise<Response | null> {
  const p = url.pathname;

  // ---- 执行日志（尾读：这两个端点被 2-3s 高频轮询，全量读会随日志增长拖慢整个事件循环） ----
  if (p === "/api/logs") {
    const f = join(DATA, "logs", "daemon.log");
    if (!existsSync(f)) return json({ lines: [] });
    const n = parseInt(url.searchParams.get("lines") || "300", 10);
    const lines = tailRead(f, 256 * 1024).split("\n");
    return json({ lines: lines.slice(-n).filter(Boolean) });
  }

  // ---- 任务日志（bg: 输出文件 / terminal: 提示） ----
  const taskLog = p.match(/^\/api\/tasks\/([\w-]+)\/log$/);
  if (taskLog) {
    const t = loadTasks().find((x) => x.id === taskLog[1]);
    if (!t) return json({ ok: false, msg: "任务不存在" }, 404);
    if (t.logFile && existsSync(t.logFile)) {
      return json({ ok: true, text: tailRead(t.logFile, 60 * 1024) });
    }
    return json({ ok: true, text: "(terminal 模式任务：过程在 Terminal 窗口/Claude transcript 里，结束后运行 own done 收割)" });
  }

  // ---- 按 id 取单个任务（attention 点旧任务时，/api/tasks 只回最近 30 条会漏，这里补全量单查） ----
  const taskById = p.match(/^\/api\/tasks\/([\w-]+)$/);
  if (taskById) {
    const t = loadTasks().find((x) => x.id === taskById[1]);
    if (!t) return json({ ok: false, msg: "任务不存在" }, 404);
    return json(t);
  }

  // ---- 皮肤（自定义皮肤库；内置皮肤在 web/src/settings/skin-model.ts，资产路由在 server.ts /skin-asset/） ----
  if (p === "/api/skins" && req.method === "GET") {
    const { listSkins } = await import("./skins.ts");
    return json(listSkins());
  }
  if (p === "/api/skins" && req.method === "POST") {
    const { createSkin } = await import("./skins.ts");
    const r = createSkin(await req.json());
    return json(r, r.ok ? 200 : 400);
  }
  if (p === "/api/skins/delete" && req.method === "POST") {
    const { deleteSkin } = await import("./skins.ts");
    const b = await req.json() as { id?: string };
    return json(deleteSkin(String(b.id || "")));
  }
  // HEIC 前置转码：Chromium 前端解不了 HEIC，收原始字节 → sips 转 jpeg 回传，前端再走取色+重编码入库
  // （对话附件走 /api/chat/convert-heic，同一个 heicToJpeg——两处路径不同是给客户端看的语义，实现只有一份）
  if (p === "/api/skins/convert-heic" && req.method === "POST") return heicToJpeg(req);

  // ---- 笔记（vault 浏览 / 搜索 / 反链 / 图片 / 最近与收藏） ----
  // 紧凑形状（compactVaultList）+ 浏览器声明收 gzip 就压：近 2000 篇的列表原样是 ~100KB 文件名，压完 ~30KB
  if (p === "/api/vault/list") return jsonMaybeGzip(req, compactVaultList(VAULT_ROOT, vaultIndex().files.slice(0, VAULT_LIST_CAP)));
  if (p === "/api/vault/file") {
    const raw = url.searchParams.get("path") || "";
    const full = normalize(raw);
    if (!isWithin(VAULT_ROOT, full) || !full.endsWith(".md")) return json({ ok: false, msg: "越界" }, 403);
    if (!existsSync(full)) return json({ ok: false, msg: "不存在" }, 404);
    // mtime 是保存时的冲突基线：统一取整为整数毫秒，避免浮点 mtimeMs 导致强类型移动端解码失败
    return json({ ok: true, text: readFileSync(full, "utf8"), mtime: intMtimeMs(statSync(full).mtimeMs) });
  }
  if (p === "/api/vault/search") {
    const q = (url.searchParams.get("q") || "").trim().slice(0, 200);
    const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit")) || 40));
    return json({ ok: true, q, ...searchVault(vaultIndex().files, q, limit) });
  }
  if (p === "/api/vault/backlinks") {
    const full = vaultNotePath(url.searchParams.get("path"));
    if (!full) return json({ ok: false, msg: "只允许 vault 内的 md" }, 400);
    const files = vaultIndex().files, links = vaultLinks();
    const rel = vaultRelOf(full), slash = rel.lastIndexOf("/");
    const target = files.find((f) => f.path === full) || { path: full, name: rel.slice(slash + 1), dir: slash < 0 ? "" : rel.slice(0, slash) };
    return json({ ok: true, hits: findBacklinks(links, files, target), skipped: links.skipped });
  }
  if (p === "/api/vault/asset") {
    const hit = resolveVaultAsset(VAULT_ROOT, vaultIndex().assets, url.searchParams.get("ref") || "", url.searchParams.get("from") || undefined);
    if (!hit) return new Response("not found", { status: 404 });
    return new Response(Bun.file(hit.path), {
      headers: { "Content-Type": hit.type, "Cache-Control": "private, max-age=300", "X-Content-Type-Options": "nosniff" },
    });
  }
  if (p === "/api/ui/lang" && req.method === "POST") {
    const body = await req.json().catch(() => ({})) as { lang?: string };
    if (body.lang !== "zh" && body.lang !== "en") return json({ ok: false, msg: "lang 只能是 zh 或 en" }, 400);
    (await import("./ui-lang.ts")).writeUiLang(body.lang);
    return json({ ok: true, lang: body.lang });
  }
  if (p === "/api/vault/prefs" && req.method === "GET") return json(notePrefsView(VAULT_ROOT, readNotePrefs(NOTE_PREFS_FILE)));
  if (p === "/api/vault/prefs" && req.method === "POST") {
    const body = await req.json() as { op?: string; path?: string };
    const op = body.op === "open" || body.op === "pin" || body.op === "unpin" ? body.op : null;
    const full = vaultNotePath(body.path);
    if (!op || !full) return json({ ok: false, msg: "op 或路径非法" }, 400);
    const prefs = applyNotePref(readNotePrefs(NOTE_PREFS_FILE), op, vaultRelOf(full));
    writeNotePrefs(NOTE_PREFS_FILE, prefs);
    return json(notePrefsView(VAULT_ROOT, prefs));
  }

  // ---- 飞书（user 身份） ----
  if (p === "/api/lark/chats") {
    try {
      const raw = await rawChatLists();
      const meta = chatMeta();  // meta 每次现合并：未读/预览实时，缓存只缓贵的部分（进程派生）
      const mapChats = (data: any) => (data.chats || data.items || []).map((c: any) => {
        const m = meta[c.chat_id];
        return {
          chat_id: c.chat_id, name: c.name || "(无名会话)", mode: c.chat_mode,
          target_type: c.p2p_target_type || "group",
          last_text: m?.last_text || "", last_ts: m?.last_ts || 0,
          last_sender: m?.last_sender || "", unread: m?.unread || 0,
          deleted: m?.deleted || false,
        };
      });
      let all = [...mapChats(raw.p2p).filter((c: any) => c.target_type !== "bot"), ...mapChats(raw.groups)];
      // 被「清除」的已处理会话默认不出现（来新消息会自动浮回）；?all=1 查看全部
      if (url.searchParams.get("all") !== "1") {
        const { isChatHidden } = await import("./lark-state.ts");
        all = all.filter((c: any) => !isChatHidden(meta[c.chat_id]));
      }
      all.sort((a: any, b: any) => b.last_ts - a.last_ts || (a.mode === "p2p" ? -1 : 1));
      return json(all);
    } catch (e) { return json({ ok: false, msg: String(e) }, 500); }
  }
  if (req.method === "POST" && p === "/api/lark/hide-read") {
    const { hideReadChats } = await import("./lark-state.ts");
    return json({ ok: true, msg: `已清除 ${hideReadChats()} 个会话（来新消息会自动回来）` });
  }
  if (req.method === "POST" && p === "/api/lark/chat-delete") {
    const body = await req.json() as { chat_id?: string; restore?: string };
    if (!body.chat_id) return json({ ok: false, msg: "缺 chat_id" }, 400);
    const { setChatDeleted } = await import("./lark-state.ts");
    const restore = body.restore === "1";
    setChatDeleted(body.chat_id, !restore);
    return json({ ok: true, msg: restore ? "已恢复" : "已删除（来新消息会浮现，读完自动消失）" });
  }
  if (p === "/api/lark/messages") {
    const chatId = url.searchParams.get("chat_id");
    if (!chatId) return json({ ok: false, msg: "缺 chat_id" }, 400);
    try {
      const data = await lark(["im", "+chat-messages-list", "--as", "user", "--chat-id", chatId]);
      // peek=1 是后台预取：只取数据，不动未读状态
      if (url.searchParams.get("peek") !== "1") markRead(chatId);
      // API 返回 desc（最新在前），反转成时间正序：界面底部=最新，符合 IM 习惯
      const msgs = (data.messages || data.items || []).reverse();
      const names = await resolveNames(msgs.map((m: any) => m.sender?.id));
      const items = msgs.map((m: any) => ({
        id: m.message_id,
        sender: names.get(m.sender?.id) || m.sender?.id || "?",  // 负缓存为空串时回退显示 id
        ts: m.create_time || "",
        text: larkText(m),
        mine: m.sender?.id === cfg.notify.larkUserId,
      }));
      return json(items);
    } catch (e) { return json({ ok: false, msg: String(e) }, 500); }
  }
  if (req.method === "POST" && p === "/api/lark/send") {
    const body = await req.json() as { chat_id: string; text: string };
    if (!body.chat_id || !body.text) return json({ ok: false, msg: "缺参数" }, 400);
    try {
      await lark(["im", "+messages-send", "--as", "user", "--chat-id", body.chat_id, "--text", body.text]);
      touchChat(body.chat_id, { text: body.text, ts: Date.now(), sender: "我", incrementUnread: false });
      markRead(body.chat_id);
      resolveAction(`lark:${body.chat_id}`, "replied"); // 真的回复了才算完成

      log(`workbench: lark reply sent to ${body.chat_id}`);
      return json({ ok: true, msg: "已发送" });
    } catch (e) { return json({ ok: false, msg: String(e) }, 500); }
  }

  // ---- 飞书夜间收割：当天相关消息，默认全纳入工作总结（取消勾选 = 排除） ----
  if (p === "/api/lark/digest") {
    const { larkDailyFor, latestLarkDailyDate } = await import("./lark-digest.ts");
    const date = url.searchParams.get("date") || latestLarkDailyDate();
    return json({ date, messages: larkDailyFor(date) });
  }
  if (req.method === "POST" && p === "/api/lark/digest/toggle") {
    const body = await req.json() as { date: string; id: string; selected: boolean };
    const { toggleLarkMsg } = await import("./lark-digest.ts");
    return json({ ok: toggleLarkMsg(body.date, body.id, body.selected), msg: body.selected ? "已纳入" : "已移出" });
  }
  if (req.method === "POST" && p === "/api/lark/digest/select-all") {
    const body = await req.json() as { date: string; selected: boolean };
    const { selectAllLarkMsgs } = await import("./lark-digest.ts");
    const n = selectAllLarkMsgs(body.date, body.selected);
    return json({ ok: true, msg: body.selected ? `已全选 ${n} 条` : "已全部取消" });
  }
  if (req.method === "POST" && p === "/api/lark/digest/pull") {
    // 手动触发收割（默认结算刚结束的一天；?today=1 拉今天此刻之前的，便于即时预览）
    const { pullDailyLark } = await import("./sources/lark.ts");
    try {
      const r = await pullDailyLark({ today: url.searchParams.get("today") === "1" });
      return json({ ok: true, date: r.date, count: r.count, msg: `已收 ${r.count} 条（${r.date}）` });
    } catch (e) { return json({ ok: false, msg: String(e instanceof Error ? e.message : e) }, 500); }
  }

  // ---- macOS 定时任务 ----
  if (p === "/api/schedules") {
    const { listSchedules } = await import("./schedules.ts");
    // 默认只返回 ownward 自己管理的任务（收敛后的系统状态）；all=1 返回用户/全局/守护域全部任务
    // （高级诊断，只读）；system=1 才另加 /System/Library 的 Apple 系统 agent
    const all = url.searchParams.get("all") === "1";
    return json(await listSchedules(url.searchParams.get("system") === "1", all));
  }
  if (req.method === "POST" && p === "/api/schedules/run") {
    const body = await req.json() as { label: string };
    const { runScheduleNow } = await import("./schedules.ts");
    try { await runScheduleNow(body.label); return json({ ok: true, msg: "已触发运行" }); }
    catch (e) { return json({ ok: false, msg: String(e instanceof Error ? e.message : e) }, 500); }
  }
  if (req.method === "POST" && p === "/api/schedules/toggle") {
    const body = await req.json() as { label: string; path: string; enable: boolean };
    const { toggleSchedule } = await import("./schedules.ts");
    try { await toggleSchedule(body.label, body.path, body.enable); return json({ ok: true, msg: body.enable ? "已启用" : "已停用" }); }
    catch (e) { return json({ ok: false, msg: String(e instanceof Error ? e.message : e) }, 500); }
  }
  if (req.method === "POST" && p === "/api/schedules/update") {
    const body = await req.json() as { label: string; path: string; spec: any };
    const { updateSchedule } = await import("./schedules.ts");
    try { await updateSchedule(body.label, body.path, body.spec); return json({ ok: true, msg: "调度已更新并重载" }); }
    catch (e) { return json({ ok: false, msg: String(e instanceof Error ? e.message : e) }, 500); }
  }

  // ---- 笔记编辑（vault 写入，路径锁死 vault 内 .md） ----
  if (req.method === "POST" && p === "/api/vault/save") {
    const body = await req.json() as { path: string; content?: string; text?: string; baseMtime?: number; mtime?: number };
    const full = vaultNotePath(body.path);
    if (!full) return json({ ok: false, msg: "只允许写 vault 内的 md" }, 400);
    // 兼容旧版移动端发 { text, mtime }，新版各端统一发 { content, baseMtime }
    const content = typeof body.content === "string" ? body.content : typeof body.text === "string" ? body.text : null;
    if (content === null) return json({ ok: false, msg: "内容为空" }, 400);
    const baseMtime = typeof body.baseMtime === "number" ? body.baseMtime : typeof body.mtime === "number" ? body.mtime : undefined;
    const res = saveVaultNote(full, content, baseMtime);
    if ("code" in res) {   // tsconfig 非 strict，布尔字面量判别收窄不了，按 code 判
      return json(res.code === "VAULT_GONE"
        ? { ...res, msg: "这篇笔记已被删除或移走" }
        : { ...res, msg: "这篇笔记在别处被改过，没有覆盖" }, 409);
    }
    invalidateVault();
    return json({ ok: true, msg: "已保存", mtime: res.mtime });
  }
  if (req.method === "POST" && p === "/api/vault/new") {
    const body = await req.json() as { name: string; dir?: string };
    const name = (body.name || "").replace(/[/\\:*?"<>|]/g, "").trim();
    if (!name) return json({ ok: false, msg: "文件名为空" }, 400);
    const dir = normalize(join(VAULT_ROOT, body.dir || "notes"));
    if (!isWithin(VAULT_ROOT, dir)) return json({ ok: false, msg: "目录非法" }, 400);
    const { mkdirSync } = await import("fs");
    mkdirSync(dir, { recursive: true });
    const full = join(dir, `${name}.md`);
    if (!existsSync(full)) writeFileSync(full, `# ${name}\n\n`);
    invalidateVault();
    return json({ ok: true, msg: "已创建", path: full });
  }
  if (req.method === "POST" && p === "/api/vault/append-today") {
    const body = await req.json() as { text: string };
    if (!body.text?.trim()) return json({ ok: false, msg: "内容为空" }, 400);
    const { appendDaily } = await import("./obsidian.ts");
    appendDaily("手记", [{ source: "system", summary: body.text.trim() }]);
    return json({ ok: true, msg: "已记进今日流水" });
  }

  // ---- 飞书文档解析（消息里的 doc 链接 → 标题+摘要 / 收藏成 Action） ----
  if (p === "/api/lark/doc") {
    const docUrl = url.searchParams.get("url") || "";
    if (!/^https?:\/\/[^/]*(feishu\.cn|larksuite\.com)(\/|$)/.test(docUrl)) return json({ ok: false, msg: "不是飞书文档链接" }, 400);
    const cached = docCache.get(docUrl);
    if (cached) return json(cached);
    try {
      const r = await run(["lark-cli", "docs", "+fetch", "--doc", docUrl], { timeoutMs: 30_000 });
      if (r.code !== 0) throw new Error(r.stderr.slice(0, 150) || "拉取失败");
      const text = r.stdout.replace(/<[^>]+>/g, " ").replace(/\s{2,}/g, " ").trim();
      const title = r.stdout.match(/<title>([^<]+)<\/title>/)?.[1] || text.slice(0, 40) || "飞书文档";
      const out = { ok: true, title, excerpt: text.slice(0, 400) };
      docCache.set(docUrl, out);
      return json(out);
    } catch (e) { return json({ ok: false, msg: String(e instanceof Error ? e.message : e) }, 500); }
  }
  if (req.method === "POST" && p === "/api/lark/doc/save") {
    const body = await req.json() as { url: string; title: string };
    const { openAction } = await import("./actions.ts");
    openAction({
      id: `larkdoc:${body.url.slice(-24)}`, kind: "follow_up", source: "lark",
      title: `看文档：${(body.title || "飞书文档").slice(0, 50)}`,
      reason: "从飞书消息收藏", ref: { url: body.url },
    });
    return json({ ok: true, msg: "已收藏到收件箱" });
  }

  // ---- 研究沉淀（URL → 标题+AI 摘要 → vault research/） ----
  if (req.method === "POST" && p === "/api/research") {
    const body = await req.json() as { url: string; note?: string };
    if (!/^https?:\/\//.test(body.url || "")) return json({ ok: false, msg: "不是有效 URL" }, 400);
    try { return json({ ok: true, msg: await saveResearch(body.url, body.note) }); }
    catch (e) { return json({ ok: false, msg: String(e instanceof Error ? e.message : e) }, 500); }
  }

  if (req.method === "POST" && p === "/api/presence") {
    const { markPresence, presenceState } = await import("./presence.ts");
    const body = await req.json().catch(() => ({})) as { client?: string; clientId?: string };
    const clientId = typeof body.clientId === "string" ? body.clientId.trim().slice(0, 80) : "";
    markPresence(String(body.client || "web").slice(0, 32), Date.now(), clientId || undefined);
    return json({ ok: true, ...presenceState() });
  }

  if (p === "/api/role-automations/calendar" && req.method === "GET") {
    const { buildShiftCalendarOverview } = await import("./shift/calendar.ts");
    return json(buildShiftCalendarOverview({
      from: url.searchParams.get("from") || undefined,
      days: Number(url.searchParams.get("days")) || 7,
    }));
  }

  // ---- 今日会议 ----
  if (p === "/api/calendar/today") {
    const { todayMeetings } = await import("./calendar.ts");
    try { return json(await todayMeetings(url.searchParams.get("force") === "1")); }
    catch (e) { return json({ ok: false, msg: String(e instanceof Error ? e.message : e) }, 500); }
  }

  // ---- Worktree 清理：bg 任务的隔离目录只增不减，这里给清单与批量清理（口径见 src/worktrees.ts）----
  if (req.method === "GET" && p === "/api/worktrees") {
    const { listWorktrees, worktreeRetentionDays } = await import("./worktrees.ts");
    try {
      const r = await listWorktrees({ withSize: url.searchParams.get("size") !== "0" });
      return json({ ok: true, ...r, retentionDays: worktreeRetentionDays() });
    } catch (e) { return json({ ok: false, msg: e instanceof Error ? e.message : String(e) }, 500); }
  }
  if (req.method === "POST" && p === "/api/worktrees/remove") {
    const body = await req.json().catch(() => ({})) as { names?: string[]; states?: string[]; force?: boolean; keepBranch?: boolean };
    const { cleanupWorktrees } = await import("./worktrees.ts");
    const names = Array.isArray(body.names) ? body.names.filter((n) => typeof n === "string" && n) : [];
    const VALID_STATES: ReadonlySet<string> = new Set(["busy", "dirty", "unmerged", "clean", "orphan"]);
    const rawStates = Array.isArray(body.states) ? body.states : undefined;
    if (rawStates?.some((s) => typeof s !== "string" || !VALID_STATES.has(s))) return json({ ok: false, msg: `states 只能是 ${[...VALID_STATES].join(" / ")}` }, 400);
    const states = rawStates as import("./worktrees.ts").WorktreeState[] | undefined;
    if (!names.length && !states?.length) return json({ ok: false, msg: "要么给 names，要么给 states" }, 400);
    try {
      const r = await cleanupWorktrees({ ...(names.length ? { names } : {}), ...(states?.length ? { states } : {}), force: !!body.force, keepBranch: !!body.keepBranch });
      const done = r.results.filter((x) => x.ok).length, failed = r.results.filter((x) => !x.ok);
      return json({ ok: true, ...r, msg: `清理 ${done} 个，释放 ${(r.freedKb / 1024 / 1024).toFixed(1)}G${failed.length ? `；${failed.length} 个跳过` : ""}` });
    } catch (e) { return json({ ok: false, msg: e instanceof Error ? e.message : String(e) }, 400); }
  }

  // ---- 项目启动器 ----
  // 收藏置顶，其余按「最近一次在这个目录干活」的时间倒序：任务（含已结束的）、会话、CLI 会话
  // 统一按时间合并，刚用过的目录立刻浮到最前；久不用的自然沉下去
  if (p === "/api/projects") {
    const cacheKey = JSON.stringify([DATA, cfg.architecture?.allowedRoots ?? [], cfg.dispatch?.worktreeRoot ?? ""]);
    if (projectsCache && projectsCache.key === cacheKey && Date.now() - projectsCache.at < PROJECTS_CACHE_TTL_MS) {
      return json(projectsCache.value);
    }
    const fav = loadProjects();
    const allowedRoots = (cfg.architecture?.allowedRoots ?? []).flatMap((root) => {
      try { const actual = realpathSync(resolve(expandHome(root))); return statSync(actual).isDirectory() ? [actual] : []; }
      catch { return []; }
    });
    let wtRoot = expandHome(cfg.dispatch?.worktreeRoot || "~/.ownward-worktrees");
    try { wtRoot = realpathSync(wtRoot); } catch { /* 尚未创建时沿用展开路径 */ }
    let dataRoot = DATA;
    try { dataRoot = realpathSync(DATA); } catch { /* 沿用原值 */ }
    const resolved = new Map<string, string | null>();  // 原始路径 → realpath（同一目录在历史里出现上百次，只 stat 一次）
    const canon = (dir: string): string | null => {
      if (resolved.has(dir)) return resolved.get(dir)!;
      let actual: string | null = null;
      // Downloads 等受 TCC 保护的路径在 realpath 之前拦掉，免得 macOS 审批阻塞 Bun 主线程
      if (!isDownloadsPath(dir)) {
        try { const r = realpathSync(resolve(expandHome(dir))); if (statSync(r).isDirectory()) actual = r; }
        catch { /* 目录已不存在 */ }
      }
      if (actual && (!allowedRoots.some((root) => isWithin(root, actual!))
        || isStrictlyWithin(wtRoot, actual) || /-\d{8}-[a-z0-9]{4}$/.test(actual)  // 任务临时 worktree
        || isStrictlyWithin(dataRoot, actual) || /\/data\/(uploads|routines-work)(\/|$)/.test(actual))) actual = null;  // Ownward 自己的附件/routine 工作目录
      resolved.set(dir, actual);
      return actual;
    };
    const lastUsed = new Map<string, number>();
    const touch = (dir: unknown, at: unknown) => {
      if (typeof dir !== "string" || !dir) return;
      const actual = canon(dir);
      if (!actual) return;
      const t = typeof at === "number" ? at : Date.parse(String(at ?? "")) || 0;
      if (t >= (lastUsed.get(actual) ?? -1)) lastUsed.set(actual, t);
    };
    for (const t of loadTasks() as any[]) {
      const at = t.endedAt || t.startedAt;
      touch(t.projectDir, at);
      for (const dir of t.extraDirs ?? []) touch(dir, at);
    }
    try {
      const { SessionRepository } = await import("./sessions/repository.ts");
      for (const session of new SessionRepository(DATA).list()) {
        touch(session.cwd, session.updatedAt);
        for (const dir of session.extraDirs ?? []) touch(dir, session.updatedAt);
      }
    } catch { /* 仓库损坏时仍保留任务与 CLI 会话 */ }
    try {
      const { listCcSessions } = await import("./cc-sessions.ts");
      for (const s of listCcSessions(30)) touch(s.cwd, s.mtime);
    } catch { /* 会话列表失败不影响收藏部分 */ }
    const out: { name: string; dir: string }[] = [];
    const seen = new Set<string>();
    for (const project of fav) {
      const actual = canon(project.dir);
      if (!actual || seen.has(actual)) continue;
      seen.add(actual);
      out.push({ name: project.name || basename(actual) || actual, dir: actual });
    }
    for (const [dir] of [...lastUsed].sort((a, b) => b[1] - a[1])) {
      if (seen.has(dir)) continue;
      seen.add(dir);
      out.push({ name: basename(dir) || dir, dir });
    }
    const result = out.slice(0, 30);
    projectsCache = { key: cacheKey, at: Date.now(), value: result };
    return json(result);
  }
  if (req.method === "POST" && p === "/api/projects/add") {
    const body = await req.json() as { name?: string; dir: string };
    const dir = expandHome((body.dir || "").trim());
    if (!existsSync(dir)) return json({ ok: false, msg: "目录不存在" }, 400);
    const list = loadProjects().filter((x) => x.dir !== dir);
    list.unshift({ name: (body.name || basename(dir) || dir).trim(), dir });
    saveProjects(list.slice(0, 30));
    invalidateProjectsCache();
    return json({ ok: true, msg: "已收藏" });
  }
  if (req.method === "POST" && p === "/api/projects/remove") {
    const body = await req.json() as { dir: string };
    saveProjects(loadProjects().filter((x) => x.dir !== body.dir));
    invalidateProjectsCache();
    return json({ ok: true, msg: "已移除" });
  }
  if (req.method === "POST" && p === "/api/projects/open") {
    const body = await req.json() as { dir: string; app: "code" | "terminal" | "finder" };
    let dir: string;
    try { dir = realpathSync(resolve(expandHome(body.dir))); if (!statSync(dir).isDirectory()) return json({ ok: false, msg: "目录不存在" }, 400); }
    catch { return json({ ok: false, msg: "目录不存在" }, 400); }
    // 只允许打开授权根内的目录（与 /api/fs/dirs、/api/work 同口径）；不给随手用系统 open 打开任意路径
    const openRoots = (cfg.architecture?.allowedRoots ?? []).flatMap((root) => {
      try { const a = realpathSync(resolve(expandHome(root))); return statSync(a).isDirectory() ? [a] : []; } catch { return []; }
    });
    if (!openRoots.some((root) => isWithin(root, dir))) return json({ ok: false, msg: "目录不在授权范围（architecture.allowedRoots）内" }, 403);
    if (body.app === "code") Bun.spawn(["open", "-a", "Visual Studio Code", dir]);
    else if (body.app === "terminal") Bun.spawn(["open", "-a", "Terminal", dir]);
    else Bun.spawn(["open", dir]);
    return json({ ok: true, msg: "已打开" });
  }

  // ---- 最近会话：ownward 原生引擎对话（人派的，排除 routine/evolve 代笔与 terminal/旁观） ----
  // 主会话工具（role-main.ts）。server.ts 的 Host + Origin 校验在这之前；这里再拒带 Origin / cookie 的，身份只认 token
  if (p === "/mcp/agent") return (await import("./agent-mcp.ts")).handleAgentMcp(req);
  if (p === "/api/work/role-sessions") {
    if (req.method !== "GET") return json({ ok: false, msg: "只接受 GET" }, 405);
    const { queryRoleSessions, RoleSessionsQueryError } = await import("./role-sessions.ts");
    try {
      const { isArchived } = await import("./archived-sessions.ts"), W = await import("./work-items.ts");
      const { approvalService } = await import("./kernel/approval/service.ts");
      const { isRoomsLabEnabled } = await import("./labs.ts");
      const { hiddenRoomTaskIds, isHiddenRoomDecision } = await import("./rooms/store.ts");
      const roomsOn = isRoomsLabEnabled();
      const hiddenTasks = hiddenRoomTaskIds(DATA, roomsOn);
      const visibleRows = (await recentSessionRows({ includeEmpty: true })).filter((r) => !hiddenTasks.has(r.id));
      const visibleTasks = loadTasks().filter((t) => !hiddenTasks.has(t.id));
      const visibleDecisions = approvalService().list().filter((d) => !isHiddenRoomDecision(d, hiddenTasks, roomsOn));
      const result = queryRoleSessions({ rows: visibleRows, tasks: visibleTasks, params: url.searchParams, isArchived,
        decisions: visibleDecisions });
      return json({ ...result, items: W.withRowRoleColors(result.items, await W.roleColors()) });
    } catch (error) {
      if (error instanceof RoleSessionsQueryError) return json({ ok: false, msg: error.message, errorCode: error.errorCode }, 400);
      throw error;
    }
  }
  if (p === "/api/dev/recent") {
    // archived=1 取已归档的那半边。切分放在 3s 快照之外：两个视图共用同一份计算，切来切去不重算。
    const wantArchived = url.searchParams.get("archived") === "1";
    const { isArchived } = await import("./archived-sessions.ts");
    const { isRoomsLabEnabled } = await import("./labs.ts");
    const { foldedRoomTaskIds, listRoomSummaries } = await import("./rooms/store.ts");
    const roomsOn = isRoomsLabEnabled();
    const foldedTasks = foldedRoomTaskIds(DATA, roomsOn);
    const all = (await recentSessionRows()).filter((s) => !foldedTasks.has(s.id));
    // 归档判据带 lastAt：归档后又有新活动的会话自动回到「最近」，不需要用户去恢复
    const taskRows = all.filter((s) => isArchived(s.id, s.lastAt) === wantArchived).map(({ ik, task, modelInput, nonAssistant, ...s }) => s);
    const roomRows = wantArchived && roomsOn
      ? listRoomSummaries({ includeArchived: true, dataRoot: DATA })
        .filter((r) => r.archived)
        .map((r) => {
          const primary = r.seats.find((s) => s.seat === "dev") ?? r.seats[0];
          const lastAt = Date.parse(r.updatedAt) || Date.parse(r.createdAt) || 0;
          return {
            id: `room:${r.id}`,
            kind: "room" as const,
            project: r.project || "协作室",
            title: r.title || r.id,
            askTitle: r.title || r.id,
            roleName: primary?.roleName || "协作室",
            ...(primary?.roleId ? { roleId: primary.roleId } : {}),
            providerId: "room",
            status: r.status,
            uncertain: false,
            runnerState: { pending: [], turn: "idle" },
            startedAt: r.createdAt,
            lastAt,
            msgs: r.participantCount,
            last: r.summary || "",
          };
        })
      : [];
    const rows: Array<(typeof taskRows)[number] | (typeof roomRows)[number]> = [...taskRows, ...roomRows]
      .sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0))
      .slice(0, 100);
    // 角色色与看板 who.color 同一算法（work-items.ts roleColorLookup），移动端 / 旧 web 不改也能用
    const W = await import("./work-items.ts");
    return json(W.withRowRoleColors(rows, await W.roleColors()));
  }

  // ---- 跨会话全文搜索：读派生索引（含已归档任务、主助手话题与协作室），不打开任何会话 ----
  if (p === "/api/search") {
    const q = (url.searchParams.get("q") || "").trim(), limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit")) || 30));
    if (!q) return json({ ok: true, q, hits: [] });
    const { sessionIndex, sweepSessionIndex } = await import("./session-index.ts");
    const { isRoomsLabEnabled } = await import("./labs.ts");
    const { foldedRoomTaskIds, listRooms, readTimeline } = await import("./rooms/store.ts");
    const { isArchived } = await import("./archived-sessions.ts");
    const { assistantState, assistantName } = await import("./assistant.ts");
    const { assistantGroups } = await import("./work-items.ts");
    await sweepSessionIndex({ maxAgeMs: 5_000, roots: cfg.architecture?.allowedRoots ?? [] });
    const roomsOn = isRoomsLabEnabled();
    const foldedTasks = foldedRoomTaskIds(DATA, roomsOn);
    const tasks = new Map(loadTasks().map((t) => [t.id, t]));
    const taskHits = sessionIndex().search(q, limit + foldedTasks.size)
      .filter((h) => !foldedTasks.has(h.taskId))
      .map((h) => {
        const t = tasks.get(h.taskId);
        const lastAt = h.lastAt || (t?.endedAt ? Date.parse(t.endedAt) || 0 : 0) || (t?.startedAt ? Date.parse(t.startedAt) || 0 : 0);
        return {
          ...h,
          project: t?.project ?? "",
          title: t?.title || String(t?.task || "").slice(0, 80),
          mode: t?.mode ?? "",
          archived: !t || isArchived(h.taskId, lastAt),
        };
      });
    // 同时检索未派发主助手事卡（含已归档），确保主对话与历史归档均可经 ⌘K 找回
    const qLower = q.toLowerCase();
    const st = assistantState();
    const asLabel = assistantName();
    const asHits: Array<{ taskId: string; sessionId: string; key: string; ord: number; role: string; name: string; ts: string; snippet: string; lastAt: number; project: string; title: string; mode: string; archived: boolean }> = [];
    for (const g of assistantGroups(st as any)) {
      if (!g.user || g.items.some((m) => m.dispatch)) continue;
      const title = String(g.user.text || "").replace(/\s+/g, " ").trim().slice(0, 80);
      const msgs = [g.user, ...g.items];
      const matchMsg = msgs.find((m) => String(m.text || "").toLowerCase().includes(qLower));
      if (!matchMsg) continue;
      const lastAt = Date.parse(g.lastTs || g.user.ts || "") || 0;
      const archIso = st.archivedThreads?.[g.key];
      const archived = !!archIso && (!g.lastTs || g.lastTs <= archIso);
      const raw = String(matchMsg.text || "").replace(/\s+/g, " ").trim();
      const idx = raw.toLowerCase().indexOf(qLower);
      const start = Math.max(0, idx - 24);
      const snippet = (start > 0 ? "…" : "") + raw.slice(start, start + 110) + (start + 110 < raw.length ? "…" : "");
      asHits.push({
        taskId: `as:${g.key}`,
        sessionId: "",
        key: `as:${g.key}`,
        ord: 0,
        role: matchMsg.role || "user",
        name: "",
        ts: matchMsg.ts || g.lastTs || "",
        snippet,
        lastAt,
        project: asLabel,
        title: title || `as:${g.key}`,
        mode: "assistant",
        archived,
      });
    }
    const roomHits: typeof asHits = [];
    if (roomsOn) {
      const clipSnippet = (text: string) => {
        const raw = text.replace(/\s+/g, " ").trim();
        const idx = raw.toLowerCase().indexOf(qLower);
        const start = idx >= 0 ? Math.max(0, idx - 24) : 0;
        return (start > 0 ? "…" : "") + raw.slice(start, start + 110) + (start + 110 < raw.length ? "…" : "");
      };
      for (const r of listRooms({ includeArchived: true, dataRoot: DATA })) {
        const metaTexts = [r.title, r.goal, r.summary || "", r.project || "", r.id, ...r.participants.map((x) => x.roleName)];
        let matchedText = metaTexts.find((s) => s && s.toLowerCase().includes(qLower)) || "";
        let matchEv: import("./rooms/types.ts").RoomTimelineEvent | undefined;
        if (!matchedText) {
          const timeline = readTimeline(r.id, { dataRoot: DATA });
          matchEv = timeline.find((ev) => String(ev.text || "").toLowerCase().includes(qLower));
          if (matchEv) matchedText = matchEv.text;
        }
        if (!matchedText) continue;
        const lastAt = Date.parse(r.updatedAt || r.createdAt || "") || 0;
        roomHits.push({
          taskId: `room:${r.id}`,
          sessionId: "",
          key: `room:${r.id}`,
          ord: 0,
          role: matchEv?.actor.kind === "human" ? "user" : "assistant",
          name: matchEv?.actor.name || "",
          ts: matchEv?.ts || r.updatedAt || r.createdAt || "",
          snippet: clipSnippet(matchedText),
          lastAt,
          project: r.project || "协作室",
          title: r.title || `room:${r.id}`,
          mode: "room",
          archived: r.archived === true,
        });
      }
    }
    const hits = [...taskHits, ...asHits, ...roomHits]
      .sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0))
      .slice(0, limit);
    return json({ ok: true, q, hits });
  }
  if (p === "/api/index/status") {
    const { sessionIndex, lastSweepReport } = await import("./session-index.ts");
    return json({ ok: true, ...sessionIndex().stats(), lastSweep: lastSweepReport() ?? null });
  }
  if (req.method === "POST" && p === "/api/index/rebuild") {
    const { sweepSessionIndex } = await import("./session-index.ts");
    const report = await sweepSessionIndex({ force: true, roots: cfg.architecture?.allowedRoots ?? [] });
    return json({ ok: true, msg: `已重建：${report.updated} 个会话，${report.ms}ms${report.errors.length ? `，${report.errors.length} 个来源出错` : ""}`, report });
  }

  // ---- 开发会话（引擎任务：追问/审批/中断/接管；CC 与 codex 统一走 agent-backend 分发层） ----
  // ---- 会话附件上传（任意文件；图片仍走 images 那条 base64 image block 的路） ----
  // 裸 body 上传（同 convert-heic）：文件名走 query，避免 multipart 解析与 base64 膨胀。
  if (p === "/api/uploads") {
    const U = await import("./session-uploads.ts");
    const scope = url.searchParams.get("scope") || "";
    try {
      if (req.method === "GET") return json({ ok: true, files: U.listUploads(scope).map(({ name, bytes }) => ({ name, bytes })) });
      if (req.method === "POST") {
        const declared = Number(req.headers.get("content-length") || 0);
        if (declared > U.UPLOAD_MAX_BYTES) return json({ ok: false, msg: `文件太大（${(declared / 1048576).toFixed(1)}MB）：单个文件上限 ${(U.UPLOAD_MAX_BYTES / 1048576).toFixed(0)}MB` }, 413);
        const raw = await readLimitedBody(req, U.UPLOAD_MAX_BYTES);
        if (!raw.ok) return json({ ok: false, msg: `文件超过 ${(U.UPLOAD_MAX_BYTES / 1048576).toFixed(0)}MB 上限` }, 413);
        const staged = U.stageUpload(scope, url.searchParams.get("name") || "upload", raw.bin);
        return json({ ok: true, name: staged.name, bytes: staged.bytes });
      }
      return json({ ok: false, msg: "method not allowed" }, 405);
    } catch (e: any) {
      const code = String(e?.code || "");
      return json({ ok: false, msg: String(e?.message || e), ...(code ? { errorCode: code } : {}) }, code === "UPLOAD_SCOPE_INVALID" || code === "UPLOAD_NAME_INVALID" ? 400 : code.startsWith("UPLOAD_") ? 413 : 500);
    }
  }
  if (req.method === "POST" && p === "/api/uploads/remove") {
    const U = await import("./session-uploads.ts");
    const body = await req.json() as { scope?: string; name?: string };
    try { return json({ ok: U.removeUpload(body.scope || "", body.name || ""), msg: "已移除" }); }
    catch (e: any) { return json({ ok: false, msg: String(e?.message || e) }, 400); }
  }

  if (p === "/api/dev/messages") {
    const id = url.searchParams.get("id") || "";
    const { parseMessageTail, tailMessages } = await import("./kernel/sessions/message-tail.ts");
    const tail = parseMessageTail(url.searchParams.get("tail"));
    if (tail === null) return json({ ok: false, msg: "tail 要非负整数" }, 400);
    try {
      const service=(await sessionService(id)).service;
      const state = url.searchParams.get("refresh")==="1"?await service.refreshHistory(id):await service.state(id);
      const task = loadTasks().find((t) => t.id === id) as any;
      let cwd = task?.cwd || task?.projectDir || "", extraDirs = task?.extraDirs ?? [];
      let session: import("./sessions/repository.ts").SessionRecord | null = null;
      try {
        const { SessionRepository } = await import("./sessions/repository.ts");
        const repo = new SessionRepository(DATA);
        session = repo.getByTaskId(id) ?? repo.getById(id);
        if (session) { cwd = session.cwd; extraDirs = session.extraDirs ?? []; }
      } catch { /* 旧数据或仓库暂不可读时使用任务快照 */ }
      // 显示层投影（不进 Runner journal、不污染模型上下文）：将交付/拍板回执按真实时间戳稳定并入展示流
      let shown = state as any;
      try {
        const { mergeReceiptsIntoMessages, projectSessionReceipts } = await import("./session-receipts.ts");
        const taskIds = [...new Set([id, ...(session?.taskIds ?? [])])];
        const sessionIds = [...new Set([
          ...(session ? [session.id] : []),
          ...(Array.isArray(state.lineage) ? state.lineage.map((l) => l.sessionId) : []),
        ])];
        const receipts = projectSessionReceipts({ taskIds, sessionIds, dataRoot: DATA });
        if (receipts.length) shown = { ...shown, messages: mergeReceiptsIntoMessages(shown.messages ?? [], receipts) };
      } catch { /* 回执投影容错：不影响主会话消息展示 */ }
      if (task?.subscriptions?.length || task?.threadInbox?.length) shown = { ...shown, threads: { keys: task.subscriptions ?? [], inbox: (task.threadInbox ?? []).length } };
      const breaker = state.control === "ownward" && state.operability !== "read-only"
        ? (await import("./heartbeat-breaker.ts")).getBreakerIncident()
        : null;
      return jsonWithEtag(req, tailMessages({ ...shown, cwd, extraDirs, ...(breaker && { breaker }) }, tail));
    } catch (e) { return sessionError(e); }
  }
  // ---- 工作看板：一件事的详情（结论 / 各段产物 / 时间线），只读 ----
  // ---- 工作看板：「一件事」的服务端投影（src/work-items.ts）。Web / 移动端 / 飞书读同一份 ----
  if (req.method === "GET" && p === "/api/work/items") {
    const W = await import("./work-items.ts"), role = url.searchParams.get("role") || "", since = url.searchParams.get("since");
    if (since !== null) {
      const delta = await W.workItemsDelta(since, role);
      return delta ? json(delta) : json({ ok: false, msg: "since 要是上一份的 generatedAt（ISO 时间）", errorCode: "WORK_SINCE_INVALID" }, 400);
    }
    const snap = await W.workItemsSnapshot();
    if (!role) return json(snap);
    const items = W.filterByRole(snap.items, role);
    return json({ items, columns: W.workColumns(items), generatedAt: snap.generatedAt });
  }
  if (p === "/api/work/items/seen") {
    if (req.method !== "POST") return json({ ok: false, msg: "方法不支持" }, 405);
    const body = await req.json().catch(() => null) as { ids?: unknown } | null;
    const ids = Array.isArray(body?.ids) ? body!.ids.filter((x): x is string => typeof x === "string" && !!x).slice(0, 500) : [];
    if (!ids.length) return json({ ok: false, msg: "缺 ids" }, 400);
    const r = await (await import("./work-items.ts")).markWorkItemsSeen(ids);
    // 一张都没对上（卡已经不在看板上）要说出来，不回假 ok（规则 9）
    if (!r.marked.length) return json({ ok: false, errorCode: "WORK_ITEM_GONE", msg: "这些卡已经不在看板上", ...r }, 409);
    return json({ ok: true, ...r });
  }
  if (p === "/api/work/items/unread") {
    if (req.method !== "POST") return json({ ok: false, msg: "方法不支持" }, 405);
    const body = await req.json().catch(() => null) as { ids?: unknown } | null;
    const ids = Array.isArray(body?.ids) ? body!.ids.filter((x): x is string => typeof x === "string" && !!x).slice(0, 500) : [];
    if (!ids.length) return json({ ok: false, msg: "缺 ids" }, 400);
    const r = await (await import("./work-items.ts")).markWorkItemsUnread(ids);
    if (!r.marked.length) return json({ ok: false, errorCode: "WORK_ITEM_GONE", msg: "找不到可标为未读的事项", ...r }, 409);
    return json({ ok: true, ...r });
  }
  if (p === "/api/work/items/seen-all") {
    if (req.method !== "POST") return json({ ok: false, msg: "方法不支持" }, 405);
    const body = await req.json().catch(() => ({})) as { ids?: unknown; includeAutomated?: unknown } | null;
    const ids = Array.isArray(body?.ids) ? body!.ids.filter((x): x is string => typeof x === "string" && !!x).slice(0, 500) : undefined;
    const includeAutomated = body?.includeAutomated === true;
    const r = await (await import("./work-items.ts")).markAllWorkItemsSeen({ ids, includeAutomated });
    return json({ ok: true, ...r });
  }
  // 对这件事补一句（不当作追问发出去）：只记成一条 notice，agent 下一轮开头读到。P2「对这件事补一句」输入框的后端
  if (req.method === "POST" && p.startsWith("/api/work/items/") && p.endsWith("/note")) {
    let id = "";
    try { id = decodeURIComponent(p.slice("/api/work/items/".length, -"/note".length)); } catch { return json({ ok: false, msg: "id 不合法" }, 400); }
    const body = await req.json().catch(() => null) as { text?: unknown; source?: unknown } | null;
    const r = await workItemNote(id, body ?? {});
    return json(r.body, r.status);
  }
  if (req.method === "GET" && p.startsWith("/api/work/items/")) {
    let id = "";
    try { id = decodeURIComponent(p.slice("/api/work/items/".length)); } catch { return json({ ok: false, msg: "id 不合法" }, 400); }
    const r = await workItemDetail(id);
    return json(r.body, r.status);
  }
  // 旧接口保留一个版本：转调新接口，只回原来的 { ok, item }
  if (p === "/api/work/item") {
    const r = await workItemDetail(url.searchParams.get("id") || "");
    return json(r.body.ok ? { ok: true, item: r.body.item } : r.body, r.status);
  }
  if (p === "/api/system/session-migration-report") {
    const id = url.searchParams.get("id") || "";
    const { migrateLegacySessions, SessionRepository } = await import("./sessions/repository.ts");
    try { const session=new SessionRepository(DATA).getByTaskId(id),migration=migrateLegacySessions(DATA,{dryRun:true});return json({at:new Date().toISOString(),taskId:id,...(session?{providerId:session.providerId}:{}),status:session?(migration.conflicts.length?"drift":"match"):"missing",migration}); } catch(e){return json({at:new Date().toISOString(),taskId:id,status:"error",reason:e instanceof Error?e.name:"UnknownError",migration:null});}
  }
  if (p === "/api/system/session-store-status") {
    try { const { sessionStoreStatus }=await import("./sessions/repository.ts"),schema=JSON.parse(readFileSync(join(DATA,"schema.json"),"utf8"));const status=sessionStoreStatus(DATA);return json({...status,migrationApplied:Array.isArray(schema?.applied)&&schema.applied.includes("stage6-kernel-sessions-v1")}); }
    catch { return json({primary:false,legacyFallback:false,archivedOrphans:0,migrationApplied:false,errorCode:"SESSION_STORE_STATUS_UNAVAILABLE"},503); }
  }
  if (p === "/api/system/session-runner-status") {
    let configuredMode: "off" | "runner", taskIds: string[]; try { configuredMode = parseSessionMigrationMode(cfg.architecture?.sessionRunnerMode); taskIds = validateSessionRunnerTaskIds(cfg.architecture?.sessionRunnerTaskIds); } catch { return json({ configuredMode: "invalid", configError: "SESSION_RUNNER_CONFIG_INVALID", runner: { ok: false, errorCode: "CONFIG_INVALID" } }); }
    let runner: any = { ok: true, required: false };
    if (configuredMode === "runner") { let client: any; try { const { RunnerClient } = await import("./runner/client.ts"); client = new RunnerClient(DATA, 1_000); const reply = await client.request("ping", {}); runner = { ok: true, required: true, draining: reply.body.draining === true, activeRunCount: Array.isArray(reply.body.activeRuns) ? reply.body.activeRuns.length : 0, providers:Array.isArray(reply.body.providers)?reply.body.providers:[] }; } catch { runner = { ok: false, required: true, errorCode: "RUNNER_UNAVAILABLE",providers:[] }; } finally { client?.close(); } }
    const canaryHash = taskIds.length ? new Bun.CryptoHasher("sha256").update([...taskIds].sort().join("\0")).digest("hex").slice(0, 12) : null;
    return json({ configuredMode, canary: { count: taskIds.length, hash: canaryHash }, scope: configuredMode === "runner" && taskIds.length ? "allowlist" : configuredMode === "runner" ? "all" : "legacy", runner });
  }
  if (p === "/api/system/session-command") { const commandId = url.searchParams.get("id") || ""; if (!commandId) return json({ ok: false, msg: "缺 commandId" }, 400); const { RunnerCommandJournal, RunnerEventJournal } = await import("./runner/journals.ts"); let command: any, events: any[]; try { command = new RunnerCommandJournal(DATA).readStrict().find((c) => c.commandId === commandId); events = new RunnerEventJournal(DATA).readStrict().filter((e) => e.commandId === commandId); } catch (e) { return sessionError(Object.assign(new Error("Runner journal 无法验证"), { code: "SESSION_RUNNER_JOURNAL_INVALID" })); } if (!command) return json({ ok: false, msg: "command 不存在" }, 404); let runnerReachable = false, client: any; try { const { RunnerClient } = await import("./runner/client.ts"); client = new RunnerClient(DATA, 1_000); const reply = await client.queryCommand(commandId); if (Array.isArray(reply.body.events)) events = reply.body.events; runnerReachable = true; } catch { /* 本地 durable journal 仍是真相。 */ } finally { client?.close(); } const last = events.at(-1); return json({ ok: true, commandId, terminal: !!last && ["completed", "failed", "interrupted", "unknown-outcome"].includes(last.type), outcome: last?.type ?? "accepted", errorCode: last?.reason, stale: !runnerReachable }); }
  if (req.method === "POST" && p === "/api/system/session-drain") { const body = await req.json() as { sessionId: string; commandId: string; confirm: string }; try { const { KernelSessionService } = await import("./kernel/sessions/service.ts"); return json({ ok: true, ...(await new KernelSessionService(DATA, { mode: "off" }).drainUnknown(body)) }); } catch (e) { return sessionError(e); } }
  if (req.method === "POST" && p === "/api/dev/add-dir") {
    const body = await req.json() as { id: string; dir: string };
    const dir = expandHome(String(body.dir || "").trim());
    if (!isAbsolute(dir)) return json({ ok: false, msg: "要绝对路径（或 ~ 开头）" }, 400);
    if (!existsSync(dir) || !statSync(dir).isDirectory()) return json({ ok: false, msg: "目录不存在" }, 400);
    try {
      const receipt = await (await sessionService(body.id)).service.addDirectory(body.id, dir);
      return json({ ok: true, msg: "已加入可写目录，下一轮对话生效", ...(receipt || {}) });
    } catch (e) { return sessionError(e); }
  }
  if (req.method === "POST" && p === "/api/dev/set-access") {
    const body = await req.json() as { id: string; full: boolean };
    try {
      const receipt = (await (await sessionService(body.id)).service.setAccess(body.id, body.full ? "full-access" : "workspace")) || null;
      // claude/codebuddy/agy 的权限是审批（逐条问 ↔ 全部放行），不是沙箱；轮次里放开时本轮挂着的审批已当场放行，之后的由审批投影收掉
      const approvals = receipt?.providerId === "claude" || receipt?.providerId === "codebuddy" || receipt?.providerId === "agy";
      const msg = !receipt || !approvals ? (body.full ? "已解除沙箱，下一轮对话生效" : "已恢复沙箱，下一轮对话生效")
        : body.full ? (receipt.approved ? `已切到全部放行：${receipt.approved} 个待批请求已放行，之后不再逐条询问` : "已切到全部放行，之后不再逐条询问")
        : receipt.running ? "已恢复逐条审批，最迟下一轮起生效" : "已恢复逐条审批";
      return json({ ok: true, msg, ...(receipt || {}) });
    } catch (e) { return sessionError(e); }
  }
  if (req.method === "POST" && p === "/api/dev/send") {
    // 带图请求先按上限读，别等 JSON.parse 把几十 MB 拉进内存（同 /api/chat/send）
    const { MAX_IMAGE_BODY_BYTES } = await import("./image-input.ts");
    const declared = Number(req.headers.get("content-length") || 0);
    if (declared > MAX_IMAGE_BODY_BYTES) return json({ ok: false, msg: `请求体太大（${(declared / 1048576).toFixed(1)}MB）：少发几张图或先压缩` }, 413);
    const raw = await readLimitedBody(req, MAX_IMAGE_BODY_BYTES);
    if (!raw.ok) return json({ ok: false, msg: "请求体太大：少发几张图或先压缩" }, 413);
    let body: { id: string; text: string; images?: { media_type: string; data: string }[]; clientMutationId?: string; uploadScope?: string; reopen?: boolean };
    try { body = JSON.parse(raw.bin.toString("utf8")); }
    catch { return json({ ok: false, msg: "请求 JSON 不合法" }, 400); }
    // 旧主会话曾把 vault 当工作目录，仅保留只读历史
    if (loadTasks().some((t) => t.id === body?.id && t.kind === "role-main" && t.mainNoRepo)) {
      return json({ ok: false, msg: "旧无仓库角色主会话仅保留只读历史，请新建对话继续。" }, 409);
    }
    // 附件：文件不能进 stream-json，只能落盘后把绝对路径写进正文，并确保 agent 有权读那个目录。
    // 目录按 taskId 分且只授权这一层——同一会话后续再传就落进同一个已授权目录，不必反复发 add-dir。
    let uploadTrailerText = "";
    if (body.uploadScope) {
      const U = await import("./session-uploads.ts");
      try {
        // 先把草稿目录里的文件搬进 uploads/<taskId>/ 再拼正文——正文写的必须是落定后的最终路径。
        // 每条消息一个新草稿 scope，所以这里只会带上「这一条」新加的附件，不会把上一条的重列一遍。
        const { scope, files } = U.mergeUploadScope(body.uploadScope, body.id);
        if (files.length) {
          uploadTrailerText = U.uploadTrailer(files);
          const dir = U.uploadScopeDir(scope);
          let realDir = dir;
          try { realDir = realpathSync(dir); } catch { /* 刚落盘，兜底原路径 */ }
          const { SessionRepository } = await import("./sessions/repository.ts");
          const { PROVIDER_CAPABILITIES } = await import("./kernel/sessions/runner-consumer.ts");
          const session = new SessionRepository(DATA).getByTaskId(body.id);
          const granted = new Set(session?.extraDirs ?? []);
          const supportsAddDir = !session || PROVIDER_CAPABILITIES[session.providerId].has("add-dir");
          if (supportsAddDir && !granted.has(dir) && !granted.has(realDir)) {
            // 只额外放行这一个经 session-uploads 校验后的 uploads/<taskId>/ 目录，不放宽 architecture.allowedRoots
            await createSessionService(body.id, [...(cfg.architecture?.allowedRoots ?? []), realDir]).addDirectory(body.id, realDir);
          }
        }
      } catch (e) { return sessionError(e); }
    }
    if (!body.text?.trim() && !body.images?.length && !uploadTrailerText) return json({ ok: false, msg: "内容为空" }, 400);
    // 斜杠命令：只拦 ownward 语义的 /new（/clear 同义）= 同任务丢上下文重开（逃生门）。
    // 其余 / 开头全部透传——实测 stream-json 下 CC 自己解释斜杠命令（含用户自定义命令）：
    // 能执行的直接执行（如 /compact，有 status 帧透出过程），不可用的回 synthetic 说明文本（已可见）
    const cmd = body.text?.trim();
    if (cmd === "/new" || cmd === "/clear") {
      try {
        const msg = await (await sessionService(body.id)).service.newSession(body.id);
        return json({ ok: true, queued: false, msg });
      } catch (e) { return sessionError(e); }
    }
    try {
      const service = (await sessionService(body.id)).service;
      let outgoing = (body.text || "") + uploadTrailerText, sent = () => {};
      // 普通任务：人不在时 PR 上攒下的动静（别人的评论、CI），这次说话一起带上，只当上下文
      const ordinary = loadTasks().find((t) => t.id === body.id && t.engine && t.roleId && !t.kind && !t.verticalId);
      let inboxKeys: string[] = [];
      if (!/^\/\S/.test(String(body.text || "").trim()) && loadTasks().some((t) => t.id === body.id && t.threadInbox?.length)) {
        const inbox = await import("./pr-watch-runner.ts");
        if (ordinary) { const pending = inbox.peekThreadInbox(body.id); outgoing = pending.text + outgoing; inboxKeys = pending.keys; }
        else outgoing = inbox.takeThreadInbox(body.id) + outgoing;
      }
      let collaborationSent = () => {};
      if (ordinary) {
        const { SessionRepository } = await import("./sessions/repository.ts"), { grantAgentTools } = await import("./agent-mcp.ts"), { loadAgentTools } = await import("./agent-tool-registry.ts");
        const session = new SessionRepository(DATA).getByTaskId(ordinary.id);
        if (session && (session.providerId === "claude" || session.providerId === "agy" || session.providerId === "codex")) { await loadAgentTools(); grantAgentTools(session.id, DATA, false, { kind: "task" }); }
        const identity = JSON.stringify({ text: body.text, images: body.images ?? [], uploadScope: body.uploadScope ?? "", reopen: !!body.reopen });
        const out = (await import("./delegation.ts")).delegationOutgoing(ordinary, outgoing, DATA, body.clientMutationId, identity, inboxKeys);
        outgoing = out.text; collaborationSent = () => { out.commit(); inboxKeys = out.inboxKeys; };
      }
      const r = await service.send(body.id, { text: outgoing, images: body.images || [], ...(ordinary ? { solo: true } : {}), ...(body.clientMutationId ? { clientMutationId: body.clientMutationId } : {}) });
      if (!r?.queued) sent();
      collaborationSent();
      if (ordinary) (await import("./pr-watch-runner.ts")).acknowledgeThreadInbox(ordinary.id, inboxKeys);
      (await import("./work-items.ts")).clearManualUnread([body.id]);
      await (await import("./archive-sync.ts")).restoreTaskAndLinkedThreads(body.id).catch(() => {});
      return json({ ok: true, queued: r?.queued ?? false, msg: r?.queued ? "已加入队列，本轮结束自动发送" : "已发送", ...(r?.commandId ? { commandId: r.commandId, runId: r.runId } : {}) });
    } catch (e) { return sessionError(e); }
  }
  if(req.method==="POST"&&p==="/api/dev/handoff"){
    const body=await req.json().catch(()=>({})) as {id?:string;providerId?:"claude"|"codex"|"codebuddy"|"agy"|"pi";model?:string;effort?:string;reason?:string;confirmUnknownOutcome?:boolean};
    if(!body.id||!body.providerId||!["claude","codex","codebuddy","agy","pi"].includes(body.providerId))return json({ok:false,msg:"缺少合法 id/providerId"},400);
    if (body.providerId !== "claude" && loadTasks().some(t => t.id === body.id && (t.kind === "role-main" || t.kind === "org-main"))) {
      // 旧移动端也用 handoff 调当前模型；同引擎在 Kernel 内走 reconfigure，沿用原会话授权。
      const { SessionRepository } = await import("./sessions/repository.ts");
      if (new SessionRepository(DATA).getByTaskId(body.id)?.providerId !== body.providerId) {
        return json({ ok: false, msg: "主会话跨引擎接力需要继承原工具授权；可以在当前引擎内切换模型"}, 400);
      }
    }
    try{const result=await(await sessionService(body.id)).service.handoff(body.id,{providerId:body.providerId,...(body.model?{model:body.model}:{}),...(body.effort?{effort:body.effort}:{}),...(body.reason?{reason:body.reason}:{}),...(body.confirmUnknownOutcome===true?{confirmUnknownOutcome:true}:{})});return json({ok:true,msg:(result as {inPlace?:boolean}).inPlace?`已就地切换${body.model?` 模型 ${body.model}`:""}${body.effort?` 深度 ${body.effort}`:""}，下一轮生效`:`已接力到 ${body.providerId}`,...result});}catch(e){return sessionError(e);}
  }
  // 分叉：带着完整上下文新开一个任务会话，原会话不受影响（不打断、不抢输入权）
  if(req.method==="POST"&&p==="/api/dev/fork"){
    const body=await req.json().catch(()=>({})) as {id?:string};
    if(!body.id)return json({ok:false,msg:"缺 id"},400);
    if(loadTasks().some((t)=>t.id===body.id&&(t.kind==="role-main"||t.kind==="org-main")))return json({ok:false,msg:"主会话不能分叉，要开新活让它开任务"},400);
    try{const{forkTask}=await import("./dispatch.ts");const task=await forkTask(body.id);return json({ok:true,msg:"已分叉到新会话，原会话不受影响",task});}catch(e){return sessionError(e);}
  }
  // 同 Provider 就地改模型/思考深度（不接力、不重放历史）。/model、/effort 斜杠命令和会话配置弹窗都打这里。
  if(req.method==="POST"&&p==="/api/dev/reconfigure"){
    const body=await req.json().catch(()=>({})) as {id?:string;model?:string;effort?:string};
    if(!body.id)return json({ok:false,msg:"缺 id"},400);
    if(!body.model&&!body.effort)return json({ok:false,msg:"要给 model 或 effort"},400);
    try{const result=await(await sessionService(body.id)).service.reconfigure(body.id,{...(body.model?{model:body.model}:{}),...(body.effort?{effort:body.effort}:{})});return json({ok:true,msg:`已就地切换${body.model?` 模型 ${result.model}`:""}${body.effort?` 深度 ${result.effort}`:""}，下一轮生效`,...result});}catch(e){return sessionError(e);}
  }
  // 忙时输入队列：GET 投影 / POST {action:"remove",queueId} 撤一条还没发出的
  if (p === "/api/dev/queue") {
    try{
      const body=req.method==="POST"?await req.json().catch(()=>({}))as any:undefined;
      const id=(typeof body?.id==="string"&&body.id)||url.searchParams.get("id")||"";
      if(!id)return json({ok:false,msg:"缺 id"},400);
      // legacy / Runner 两条链都有队列，service 内部分流（legacy 走 agent-backend，Runner 走落盘队列）
      const {service}=await sessionService(id);
      return await queueRouteResponse(req.method,id,async()=>await service.state(id),(queueId)=>service.removeQueued(id,queueId),body);
    }
    catch(e){return sessionError(e);}
  }
  // 决策卡（外接扩展开的带选项的行动项）：人点了哪个，结掉这张卡，再回调扩展的 /api/verticals/<source>/decision
  if (req.method === "POST" && p === "/api/actions/choose") {
    const body = await req.json().catch(() => ({})) as { id?: string; option?: string; source?: string };
    const r = await chooseActionOption(body);
    return json(r.body, r.status);
  }
  if (req.method === "POST" && p === "/api/tasks/unsubscribe") {
    const body = await req.json().catch(() => ({})) as { id?: string; key?: string };
    const ok = (await import("./pr-watch-runner.ts")).unsubscribe(String(body.id || ""), String(body.key || ""));
    return json({ ok, msg: ok ? "已退订：这个 PR 的动静不再进这个任务" : "没有这条订阅" }, ok ? 200 : 404);
  }
  if (req.method === "POST" && p === "/api/dev/interrupt") {
    const body = await req.json() as { id: string };
    try {
      const receipt = await (await sessionService(body.id)).service.interrupt(body.id);
      return json({ ok: true, msg: "已请求中断", ...(receipt || {}) });
    } catch (e) { return sessionError(e); }
  }
  if (req.method === "POST" && p === "/api/dev/control") {
    const body = await req.json() as { id: string; action: "take" | "release" };
    try {
      const result = await (await sessionService(body.id)).service.acquireControl(body.id, body.action === "take" ? "ownward" : "observing");
      const control = result.control;
      const msg = control === "ownward"
        ? "已接管输入权"
        : result.deferred
          ? "已释放（本轮结束后将断开后台进程，再在终端恢复）"
          : "已释放（回到只旁观）";
      return json({ ok: true, control, ...(result.deferred ? { deferred: true } : {}), msg });
    } catch (e) { return sessionError(e); }
  }
  // ---- 审批（kernel/approval：一条审批一个 Decision，唯一的人工入口是 POST /api/decisions/:id） ----
  if (req.method === "GET" && p === "/api/decisions") {
    const { approvalService, parseDecisionsLimit, DECISIONS_LIMIT_MAX } = await import("./kernel/approval/service.ts");
    const { isRoomsLabEnabled } = await import("./labs.ts");
    const { hiddenRoomTaskIds, isHiddenRoomDecision } = await import("./rooms/store.ts");
    const raw = url.searchParams.get("state"), taskId = url.searchParams.get("taskId");
    const state = raw === "pending" || raw === "decided" || raw === "expired" ? raw : null;
    if (raw && !state) return json({ ok: false, msg: "state 只能是 pending / decided / expired", errorCode: "DECISION_STATE_INVALID" }, 400);
    const limit = parseDecisionsLimit(url.searchParams.get("limit"));
    if (limit === null) return json({ ok: false, msg: `limit 只能是 1–${DECISIONS_LIMIT_MAX} 的整数`, errorCode: "DECISION_LIMIT_INVALID" }, 400);
    const roomsOn = isRoomsLabEnabled();
    if (roomsOn) {
      const page = approvalService().listPage({ ...(state ? { state } : {}), ...(taskId ? { taskId } : {}), limit });
      // 截断要可观测（守则 9）：总条数放响应头，响应体仍是数组，旧客户端不受影响
      const res = json(page.items); res.headers.set("X-Total-Count", String(page.total)); return res;
    }
    const hiddenTasks = hiddenRoomTaskIds(DATA, false);
    const visible = approvalService().list({ ...(state ? { state } : {}), ...(taskId ? { taskId } : {}) })
      .filter((d) => !isHiddenRoomDecision(d, hiddenTasks, false));
    const res = json(visible.slice(0, limit)); res.headers.set("X-Total-Count", String(visible.length)); return res;
  }
  if (p.startsWith("/api/decisions/")) {
    const { approvalService } = await import("./kernel/approval/service.ts");
    let id: string; try { id = decodeURIComponent(p.slice("/api/decisions/".length)); } catch { return json({ ok: false, msg: "id 非法", errorCode: "DECISION_ID_INVALID" }, 400); }
    if (req.method === "GET") { const d = approvalService().get(id); return d ? json(d) : json({ ok: false, msg: "审批不存在", errorCode: "DECISION_NOT_FOUND" }, 404); }
    if (req.method === "POST") {
      const body = await req.json().catch(() => ({})) as { choice?: unknown; answer?: unknown; remember?: unknown; via?: unknown };
      try { const decision = await approvalService().decide(id, body, decisionVia(body.via, "web")); return json({ ok: true, msg: "已提交", decision }); }
      catch (e) { return decisionError(e); }
    }
  }
  if (req.method === "POST" && p === "/api/dev/approval-mode") {
    // 会话审批档位：ask（策略能答的策略答）/ never（每条都问人）/ all-access（= set-access full，要 architecture.allowFullAccess）
    const body = await req.json().catch(() => ({})) as { id?: unknown; mode?: unknown };
    const { parseApprovalMode } = await import("./kernel/approval/decision.ts");
    const mode = parseApprovalMode(body.mode);
    if (typeof body.id !== "string" || !mode) return json({ ok: false, msg: "缺 id，或 mode 不是 ask / never / all-access", errorCode: "APPROVAL_MODE_INVALID" }, 400);
    const { approvalService } = await import("./kernel/approval/service.ts");
    try {
      const r = await approvalService().setMode(body.id, mode);
      const label = { ask: "逐条判断（策略能答的自动答）", never: "每条都问我", "all-access": "全部放行" }[mode];
      return json({ ok: true, msg: `已切到「${label}」${r.approved ? `：${r.approved} 个待批请求已放行` : ""}`, ...r });
    } catch (e) { return decisionError(e); }
  }

  // ---- 用量统计（设置页「系统状态 → 用量统计」）：台账 src/usage-stats.ts，从 runner journal 的 turn 级 usage 增量投影 ----
  if (req.method === "GET" && p === "/api/stats") {
    const { parseStatsDays, STATS_SWEEP_MAX_AGE_MS, sweepUsage, usageStats } = await import("./usage-stats.ts");
    await sweepUsage({ maxAgeMs: STATS_SWEEP_MAX_AGE_MS });   // 自己兜错（删库重建 + 日志），不抛
    try { return json(await usageStats({ days: parseStatsDays(url.searchParams.get("days")) })); }
    catch (e) { log(`usage stats: 统计失败（${e instanceof Error ? e.message : e}）`); return json({ ok: false, msg: "用量统计暂时算不出来，稍后再试", errorCode: "USAGE_STATS_FAILED" }, 500); }
  }
  // ---- 运行洞察（插件中心「运行洞察」声明式种子视图）：src/insights/，增量 SQLite 投影 + 异步 Worktree 快照 ----
  if (req.method === "GET" && p === "/api/insights") {
    const { parseInsightsDays, INSIGHTS_SWEEP_MAX_AGE_MS, sweepInsights, computeInsights } = await import("./insights/index.ts");
    const { STATS_SWEEP_MAX_AGE_MS, sweepUsage } = await import("./usage-stats.ts");
    const refresh = url.searchParams.get("refresh") === "1";
    const days = parseInsightsDays(url.searchParams.get("days"));
    await sweepUsage({ maxAgeMs: refresh ? 0 : STATS_SWEEP_MAX_AGE_MS });
    const sweepReport = await sweepInsights({ maxAgeMs: refresh ? 0 : INSIGHTS_SWEEP_MAX_AGE_MS });
    try { return json(await computeInsights({ days, refresh, sweepReport })); }
    catch (e) { log(`insights: 统计失败（${e instanceof Error ? e.message : e}）`); return json({ ok: false, msg: "运行洞察暂时算不出来，稍后再试", errorCode: "INSIGHTS_FAILED" }, 500); }
  }
  // ---- 主助手（大总管）：你说一句话，它派给合适的角色（src/assistant.ts） ----
  if (req.method === "GET" && p === "/api/assistant") {
    const { assistantState, assistantControlState } = await import("./assistant.ts");
    const control = await assistantControlState();
    return json({ ...assistantState(Math.min(500, Math.max(1, parseInt(url.searchParams.get("limit") || "200", 10) || 200))), ...control });
  }
  if (req.method === "POST" && p === "/api/assistant/control") {
    const body = await req.json().catch(() => null) as { action?: unknown; target?: unknown; confirm?: unknown } | null;
    if (!body || typeof body.target !== "string" || !/^[\w.:-]{1,128}$/.test(body.target)
        || (body.action !== "stop" && body.action !== "withdraw" && (body.action !== "resolve" || body.confirm !== "MARK_UNKNOWN_OUTCOME"))) {
      return json({ ok: false, msg: "缺少有效的会话操作、目标或确认" }, 400);
    }
    const target = body.target;
    const { mutateAssistantTurn } = await import("./assistant.ts");
    try {
      const r = await mutateAssistantTurn(body.action === "resolve" ? { action: "resolve", target, confirm: "MARK_UNKNOWN_OUTCOME" } : { action: body.action, target });
      return json(r, r.ok ? 200 : 409);
    } catch (e) {
      if ((e as { code?: string })?.code === "SESSION_RUN_CHANGED") return json({ ok: false, errorCode: "SESSION_RUN_CHANGED", msg: "这轮已结束或已切换，请查看最新状态" }, 409);
      return sessionError(e);
    }
  }
  // 主助手两条发送路都收图（2026-11-05 用户点名：主会话 / 角色直派都发不了图）：先按带图上限读，同 /api/dev/send
  const readAssistantBody = async (): Promise<Record<string, unknown> | Response> => {
    const { MAX_IMAGE_BODY_BYTES } = await import("./image-input.ts");
    const declared = Number(req.headers.get("content-length") || 0);
    if (declared > MAX_IMAGE_BODY_BYTES) return json({ ok: false, msg: `请求体太大（${(declared / 1048576).toFixed(1)}MB）：少发几张图或先压缩` }, 413);
    const raw = await readLimitedBody(req, MAX_IMAGE_BODY_BYTES);
    if (!raw.ok) return json({ ok: false, msg: "请求体太大：少发几张图或先压缩" }, 413);
    try { const b = JSON.parse(raw.bin.toString("utf8")); return b && typeof b === "object" && !Array.isArray(b) ? b : {}; } catch { return {}; }
  };
  if (req.method === "GET" && p === "/api/assistant/image") {
    const { assistantImageFile } = await import("./assistant.ts");
    const f = assistantImageFile(url.searchParams.get("msg") || "", Number(url.searchParams.get("i") || -1));
    if (!f) return new Response("not found", { status: 404 });
    return new Response(Bun.file(f.path), { headers: { "Content-Type": f.mediaType, "Cache-Control": "private, max-age=86400", "X-Content-Type-Options": "nosniff" } });
  }
  if (req.method === "POST" && p === "/api/assistant/send") {
    const got = await readAssistantBody();
    if (got instanceof Response) return got;
    const { assistantEngine } = await import("./assistant.ts");
    let engine;
    try { engine = assistantEngine(got.engine); } catch (e) { return json({ ok: false, msg: (e as Error).message }, 400); }
    const body = got as { text?: unknown; clientMutationId?: unknown; resendOf?: unknown; images?: unknown; uploadScope?: unknown; answers?: unknown; threadId?: unknown };
    const { assistantImagesOf, assistantNew, assistantSend, assistantUploadsOf, isNewConversationCommand, textForSend } = await import("./assistant.ts");
    const uploadScope = typeof body.uploadScope === "string" && body.uploadScope.trim() ? body.uploadScope.trim() : undefined;
    // 主助手里打 /new、/clear：开新对话（不发给主会话当普通话——以前它被原样透传给 CLI，界面上看不出重开没有）
    if (isNewConversationCommand(body.text) && !(Array.isArray(body.images) && body.images.length) && !uploadScope) { const r = await assistantNew(); return json(r, r.ok ? 200 : 409); }
    // 重发：正文以线程里那句的原文为准（界面拿到的是截到 PAYLOAD_TEXT 的那份，见 textForSend）
    const text = textForSend(typeof body.text === "string" ? body.text : "", typeof body.resendOf === "string" ? body.resendOf : undefined);
    const resendOf = typeof body.resendOf === "string" ? body.resendOf : undefined;
    const threadId = typeof body.threadId === "string" ? body.threadId : undefined;
    // answers：ask_user 卡上点「提交」发的（{ askId, picks }）；同一张卡再交回原来那句，不再发给主会话
    const r = assistantSend(text, typeof body.clientMutationId === "string" ? body.clientMutationId : undefined, undefined, body.images, assistantImagesOf(resendOf), body.answers, resendOf, threadId, engine, uploadScope, assistantUploadsOf(resendOf));
    if (r.ok && threadId) (await import("./work-items.ts")).clearManualUnread([`as:${threadId}`]);
    return json(r, r.ok ? 200 : 400);
  }
  if (req.method === "POST" && p === "/api/assistant/new") {
    const { assistantNew } = await import("./assistant.ts");
    const r = await assistantNew();
    return json(r, r.ok ? 200 : 409);
  }
  if (req.method === "POST" && p === "/api/assistant/dispatch-role") {
    const got = await readAssistantBody();
    if (got instanceof Response) return got;
    const body = got as { roleId?: unknown; text?: unknown; images?: unknown; uploadScope?: unknown };
    if (typeof body.roleId !== "string" || typeof body.text !== "string") return json({ ok: false, msg: "缺 roleId / text" }, 400);
    const uploadScope = typeof body.uploadScope === "string" && body.uploadScope.trim() ? body.uploadScope.trim() : undefined;
    const { dispatchToRole, assistantEngine } = await import("./assistant.ts");
    let engine;
    try { engine = assistantEngine(got.engine); } catch (e) { return json({ ok: false, msg: (e as Error).message }, 400); }
    const r = await dispatchToRole(body.roleId, body.text, body.images, engine, uploadScope);
    return json(r, r.ok ? 200 : 409);
  }
  if (req.method === "POST" && p === "/api/assistant/role-proposal") {
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) return json({ ok: false, msg: "角色建议请求格式不对" }, 400);
    const { confirmRoleProposal } = await import("./role-proposals.ts");
    const r = await confirmRoleProposal(body as Record<string, unknown>);
    return json(r, r.ok ? 200 : 409);
  }
  if (req.method === "POST" && p === "/api/assistant/choose") {
    const body = await req.json().catch(() => ({})) as { askId?: unknown; roleId?: unknown };
    if (typeof body.askId !== "string" || typeof body.roleId !== "string") return json({ ok: false, msg: "缺 askId / roleId" }, 400);
    const { assistantChoose } = await import("./assistant.ts");
    const r = await assistantChoose(body.askId, body.roleId);
    return json(r, r.ok ? 200 : 409);
  }
  if (req.method === "POST" && p === "/api/assistant/archive") {
    const body = await req.json().catch(() => ({})) as { threadId?: unknown; archived?: unknown; taskIds?: unknown; roomIds?: unknown };
    if (typeof body.threadId !== "string") return json({ ok: false, msg: "缺 threadId" }, 400);
    const taskIds = Array.isArray(body.taskIds) ? body.taskIds.filter((x): x is string => typeof x === "string" && !!x.trim()) : undefined;
    const roomIds = Array.isArray(body.roomIds) ? body.roomIds.filter((x): x is string => typeof x === "string" && !!x.trim()) : undefined;
    const { syncArchiveThread } = await import("./archive-sync.ts");
    const r = await syncArchiveThread(body.threadId, body.archived !== false, {
      ...(taskIds !== undefined ? { taskIds } : {}),
      ...(roomIds !== undefined ? { roomIds } : {}),
    });
    const { status, ...payload } = r;
    return json(payload, status);
  }

  // ---- 自动批准规则（三态审批的「总是批准」记忆管理） ----
  if (p === "/api/approvals") {
    // hits = 审计里 by=rule 的自动放行次数（老审计按 kind+pattern+作用域对上，见 ruleHitCounts）
    const { listRules, ruleHitCounts } = await import("./approval.ts");
    const rules = listRules(), hits = ruleHitCounts(rules);
    // origin：在哪件事里批的（W6 起记的规则带 taskId）——任务表里还查得到就带上标题 / 角色 / 项目，设置页「批于」列直接显示并链到那件事
    const { loadTasks } = await import("./dispatch.ts");
    const tasks = new Map(loadTasks().map((t) => [t.id, t] as const));
    const origin = (taskId: string | undefined) => {
      if (!taskId) return {};
      const t = tasks.get(taskId);
      return { origin: { taskId, ...(t?.title || t?.task ? { title: (t.title || t.task).slice(0, 80) } : {}), ...(t?.roleName ? { roleName: t.roleName } : {}), ...(t?.project ? { project: t.project } : {}) } };
    };
    return json(rules.map((r) => ({ ...r, hits: hits.get(r.id) ?? 0, ...origin(r.taskId) })));
  }
  if (req.method === "POST" && p === "/api/approvals/revoke") {
    const body = await req.json() as { id: string };
    const { revokeRule } = await import("./approval.ts");
    const ok = revokeRule(body.id);
    return json({ ok, msg: ok ? "已撤销" : "规则不存在或已撤销" }, ok ? 200 : 404);
  }
  if (req.method === "POST" && p === "/api/approvals/revoke-many") {
    // 设置页「导出旧规则并清空」/「全部撤销」：按 id 批量撤，一次读改写 + 备份 + 一条审计（approval.ts revokeRules）
    const body = await req.json().catch(() => ({})) as { ids?: unknown };
    const ids = Array.isArray(body.ids) ? body.ids.filter((x): x is string => typeof x === "string" && !!x) : null;
    if (!ids || !ids.length) return json({ ok: false, msg: "缺 ids（要撤销的规则 id 列表）", errorCode: "APPROVAL_IDS_REQUIRED" }, 400);
    const { revokeRules } = await import("./approval.ts");
    const r = revokeRules(ids, "web");
    return json({ ok: true, msg: r.revoked ? `已撤销 ${r.revoked} 条` : "没有可撤销的规则（都已撤销）", ...r });
  }

  // ---- 会话旁观（CC ~/.claude/projects + codex ~/.codex[-alt]/sessions + agy ~/.gemini/antigravity-cli/brain 合并） ----
  if (p === "/api/cc/sessions") {
    const { listCcSessions } = await import("./cc-sessions.ts");
    const { listCodexSessions } = await import("./codex-sessions.ts");
    const { listAgySessions } = await import("./agy-sessions.ts");
    const { devObservationDto } = await import("./kernel/sessions/dev-observation.ts");
    const { readImportedSessions } = await import("./onboarding-index.ts");
    const { observedProjectMatcher } = await import("./observed-projects.ts");
    const { listRoles } = await import("./roles.ts");
    const { SessionRepository } = await import("./sessions/repository.ts");
    const imported = readImportedSessions();
    const byId = new Map(imported.map((s) => [s.id, s]));
    const latest = [...listCcSessions(), ...listCodexSessions(), ...listAgySessions()];
    const sessions = new Map([...imported, ...latest].map((s) => [s.id, s]));
    if (!sessions.size) return json([]);
    const owned = new Set<string>();
    const taskIds = new Set(loadTasks().map((t) => t.id));
    for (const s of new SessionRepository(DATA).list()) {
      if (!s.taskIds.some((id) => taskIds.has(id))) continue;
      for (const ref of [s.nativeRef, ...(s.previousRefs ?? [])]) {
        if (ref) owned.add(s.providerId + ":" + ref);
      }
    }
    const match = observedProjectMatcher(listRoles());
    const result = [];
    for (const meta of sessions.values()) {
      const provider = meta.id.startsWith("cdx:") ? "codex" : meta.id.startsWith("agy:") ? "agy" : "claude";
      const native = provider === "claude" ? meta.id.split("/").pop() : meta.id.split(":").at(-1);
      if (owned.has(provider + ":" + native)) continue;
      const role = match(meta.cwd, byId.get(meta.id)?.projectDir);
      result.push({ ...devObservationDto(meta), ...(role ? { roleId: role.id, roleName: role.name } : {}) });
    }
    return json(result.sort((a, b) => b.mtime - a.mtime));
  }
  if (req.method === "POST" && p === "/api/cc/adopt-capability") {
    try {
      const body = await req.json() as { id?: string };
      const { devAdoptCapabilities } = await import("./kernel/sessions/dev-adopt-capability.ts");
      return json({ ok: true, ...devAdoptCapabilities.issue(body.id || "") });
    } catch (error: any) {
      const code = String(error?.code || "DEV_SESSION_CANDIDATE_INVALID");
      return json({ ok: false, msg: String(error?.message || "无法签发接管凭证"), errorCode: code }, code === "DEV_SESSION_DISCOVERY_ACTIVE" ? 409 : 400);
    }
  }
  if (p === "/api/cc/session") {
    const id = url.searchParams.get("id") || "";
    const after = parseInt(url.searchParams.get("after") || "0", 10);
    const revision = url.searchParams.get("revision");
    const before = url.searchParams.has("before") ? Number(url.searchParams.get("before")) : undefined;
    try {
      const { readDevObservation } = await import("./kernel/sessions/dev-observation.ts");
      if (id.startsWith("cdx:")) {
        const { codexSessionPath, readCodexMessages } = await import("./codex-sessions.ts");
        return json(readDevObservation(codexSessionPath(id), after, revision, readCodexMessages, before));
      }
      if (id.startsWith("agy:")) {
        const { agySessionPath, readAgyMessages } = await import("./agy-sessions.ts");
        return json(readDevObservation(agySessionPath(id), after, revision, readAgyMessages, before));
      }
      const { ccSessionPath, readCcMessages } = await import("./cc-sessions.ts");
      return json(readDevObservation(ccSessionPath(id), after, revision, readCcMessages, before));
    } catch (e) { return json({ ok: false, msg: String(e instanceof Error ? e.message : e) }, 404); }
  }
  if (req.method === "POST" && p === "/api/cc/harvest") {
    const body = await req.json() as { id: string };
    const { harvestObservedSession } = await import("./harvest.ts");
    try {
      const file = await harvestObservedSession(String(body?.id || ""));
      return json(file ? { ok: true, msg: `已落盘: ${basename(file)}` } : { ok: false, msg: "会话内容太少或总结失败" });
    } catch (e) { return json({ ok: false, msg: String(e instanceof Error ? e.message : e) }, 500); }
  }

  // ---- Claude 订阅额度（5h/周利用率，顶栏徽标） ----
  if (p === "/api/claude-usage") {
    const { claudeUsage } = await import("./claude-usage.ts");
    return json({ ok: true, usage: await claudeUsage() });
  }
  // ---- 各家订阅额度（Claude 5h/周、Codex 主/次窗口）：会话头部按引擎显示、系统页全列 ----
  if (p === "/api/usage") {
    const { providersUsage } = await import("./provider-usage.ts");
    return json({ ok: true, ...(await providersUsage()) });
  }

  // ---- 会话置顶（任务列顶部 pin 长期对话，daemon 重启不丢） ----
  if (p === "/api/sessions/pinned") {
    const { listPinned } = await import("./pinned-sessions.ts");
    return json({ ok: true, pinned: listPinned() });
  }
  if (req.method === "POST" && p === "/api/sessions/pin") {
    const body = await req.json() as { kind: "task" | "cc" | "room"; ref: string; project?: string; title?: string; cwd?: string; pin: boolean };
    if (!body?.ref || typeof body.ref !== "string" || (body.kind !== "task" && body.kind !== "cc" && body.kind !== "room")) {
      return json({ ok: false, msg: "置顶参数不合法" }, 400);
    }
    const { pinSession, unpinSession } = await import("./pinned-sessions.ts");
    const { invalidateWorkItemsCache, notifyWorkChanged } = await import("./work-items.ts");
    if (body.pin) {
      pinSession({ kind: body.kind, ref: body.ref, project: body.project, title: body.title, cwd: body.cwd });
      invalidateWorkItemsCache();
      notifyWorkChanged("pin");
      return json({ ok: true, msg: "已置顶" });
    }
    unpinSession(body.kind, body.ref);
    invalidateWorkItemsCache();
    notifyWorkChanged("pin");
    return json({ ok: true, msg: "已取消置顶" });
  }

  // ---- 会话归档（最近会话「归档」：从列表隐藏，不删任何东西，有新活动自动回来；支持单条与批量及 as:<key> 主助手事卡 / room:<id> 协作室） ----
  if (p === "/api/sessions/archived") {
    const { archivedSessions } = await import("./archived-sessions.ts");
    const { assistantState, readArchivedThreads } = await import("./assistant.ts");
    const { isRoomsLabEnabled } = await import("./labs.ts");
    const roomsArchived: Record<string, number> = {};
    if (isRoomsLabEnabled()) {
      const { listRoomSummaries } = await import("./rooms/store.ts");
      for (const r of listRoomSummaries({ includeArchived: true, dataRoot: DATA })) {
        if (r.archived) roomsArchived[r.id] = Date.parse(r.archivedAt || r.updatedAt || r.createdAt || "") || 1;
      }
    }
    const assistantArchived = assistantState().archivedThreads ?? readArchivedThreads();
    return json({ ok: true, archived: archivedSessions(), assistantArchived, roomsArchived });
  }
  if (req.method === "POST" && p === "/api/sessions/archive") {
    const body = await req.json().catch(() => ({})) as { id?: unknown; ids?: unknown; restore?: unknown };
    const rawIds = Array.isArray(body.ids)
      ? body.ids.filter((x): x is string => typeof x === "string" && !!x.trim()).slice(0, 200)
      : (typeof body.id === "string" && body.id.trim() ? [body.id.trim()] : []);
    const { syncArchiveSessions } = await import("./archive-sync.ts");
    const r = await syncArchiveSessions(rawIds, body.restore === true);
    const { status, ...payload } = r;
    return json(payload, status);
  }

  // ---- 项目隐藏（任务列「删除项目」：隐藏组，不删会话，有新活动自动回来） ----
  if (p === "/api/projects/dismissed") {
    const { dismissedProjects } = await import("./dismissed-projects.ts");
    return json({ ok: true, dismissed: dismissedProjects() });
  }
  if (req.method === "POST" && p === "/api/projects/dismiss") {
    const body = await req.json() as { project: string; restore?: boolean };
    const { dismissProject, restoreProject } = await import("./dismissed-projects.ts");
    if (body.restore) { restoreProject(body.project); return json({ ok: true, msg: "已恢复项目" }); }
    dismissProject(body.project);
    return json({ ok: true, msg: "已删除项目（会话保留，有新活动会自动回来）" });
  }

  // ---- 注意力收件箱（跨所有 agent 会话：待审批/卡住/待收尾，今日页专区数据源） ----
  if (p === "/api/attention") {
    const { collectAttention } = await import("./attention.ts");
    return json(await collectAttention());
  }

  // ---- 行动队列（今日首页数据源） ----
  // 一键确认本周目标（goals.md：删提示行 + 消 action）
  if (req.method === "POST" && p === "/api/memory/goals/confirm") {
    const { confirmGoals } = await import("./memory.ts");
    try { return json(await confirmGoals()); }
    catch (e) { return json({ ok: false, msg: String(e instanceof Error ? e.message : e) }, 500); }
  }
  if (p === "/api/actions") return json(listActions());
  // ---- 预处理产物（Staged Actions）：正文另存 data/stages/，卡片上只挂 stage 摘要 ----
  if (req.method === "GET" && p === "/api/actions/stage") {
    const { getStageArtifact } = await import("./actions.ts");
    const artifact = getStageArtifact(url.searchParams.get("id") || "");
    return artifact ? json(artifact) : json({ ok: false, msg: "未找到该草稿产物" }, 404);
  }
  if (req.method === "POST" && p === "/api/actions/stage/feedback") {
    const body = await req.json().catch(() => null) as { id?: string; outcome?: string } | null;
    const outcomes = ["sent_as_is", "edited", "discarded"] as const;
    if (!body?.id || !outcomes.includes(body.outcome as any)) return json({ ok: false, msg: "缺 id 或 outcome 不合法" }, 400);
    const { setStageOutcome } = await import("./actions.ts");
    // outcome 可能在 Action 收尾之后才上报——终态也照记
    if (!setStageOutcome(body.id, body.outcome as (typeof outcomes)[number])) return json({ ok: false, msg: "未找到该行动项的预处理" }, 404);
    return json({ ok: true });
  }
  if (req.method === "POST" && p === "/api/actions/state") {
    // ids = 今天页多选批处理（一次写盘）；id = 单卡按钮。两者只认其一，ids 优先。
    const body = await req.json() as { id?: string; ids?: string[]; state: "snoozed" | "dismissed" | "resolved"; snoozeMin?: number };
    if (!["snoozed", "dismissed", "resolved"].includes(body.state)) return json({ ok: false, msg: "未知状态" }, 400);
    const label = { snoozed: "稍后再说", dismissed: "已忽略", resolved: "已完成" }[body.state];
    if (Array.isArray(body.ids)) {
      const ids = body.ids.filter((x): x is string => typeof x === "string" && !!x);
      if (!ids.length) return json({ ok: false, msg: "没有选中任何行动项" }, 400);
      if (ids.length > 500) return json({ ok: false, msg: "一次最多处理 500 条" }, 400);
      const { setActionStates } = await import("./actions.ts");
      const n = setActionStates(ids, body.state, body.snoozeMin || 120);
      const { broadcastInbox } = await import("./server.ts");
      broadcastInbox("actions");
      // 勾选后被别处收掉的按认不到处理：告诉用户实际改了几条，不假装全成功
      return json({ ok: n > 0, changed: n, msg: n === ids.length ? `${label} ${n} 条` : n ? `${label} ${n} 条（另 ${ids.length - n} 条已不在待办中）` : "选中的行动项都已不在待办中" });
    }
    if (!body.id) return json({ ok: false, msg: "缺 id" }, 400);
    const ok = setActionState(body.id, body.state, body.snoozeMin || 120);
    const { broadcastInbox } = await import("./server.ts");
    broadcastInbox("actions");
    return json({ ok, msg: label });
  }
  if (req.method === "POST" && p === "/api/actions/investigate") {
    // 一键排查：派一个后台任务查根因，task id 回填到 ref——已经挂着任务的不重复派
    const body = await req.json().catch(() => null) as { id?: string } | null;
    if (!body?.id || typeof body.id !== "string") return json({ ok: false, msg: "缺 id" }, 400);
    const action = listActions(false).find((a) => a.id === body.id);
    if (!action) return json({ ok: false, msg: "行动项不存在或已收尾" }, 404);
    if (action.ref?.task_id) return json({ ok: false, msg: "这件事已经挂着任务了", taskId: action.ref.task_id }, 409);
    const { isInvestigable } = await import("./actions.ts");
    if (!isInvestigable(action)) return json({ ok: false, msg: "这件事要你来审/决定，不是故障，没有根因可查——直接去处理它" }, 400);
    const { dispatchTask } = await import("./dispatch.ts");
    let task: { id: string };
    let targetDir: string | undefined;
    if (action.ref?.task_id) {
      const { loadTasks } = await import("./dispatch.ts");
      targetDir = loadTasks().find((t) => t.id === action.ref?.task_id)?.projectDir;
    }
    try { task = await dispatchTask({ dir: targetDir, prompt: `排查【${action.title}】的根本原因并提供修复建议：${action.reason}${action.ref?.url ? `\n相关链接：${action.ref.url}` : ""}` }); }
    catch (e: any) { return json({ ok: false, msg: String(e?.message || e), ...(e?.code ? { errorCode: e.code } : {}) }, e?.code === "VERTICAL_CWD_NOT_GRANTED" || e?.code === "VERTICAL_ROOT_UNAVAILABLE" ? 403 : e?.code === "DISPATCH_DIR_MISSING" ? 400 : 500); }
    const { patchActionRef } = await import("./actions.ts");
    patchActionRef(action.id, { task_id: task.id, investigated_at: new Date().toISOString() });
    log(`workbench: investigate ${action.id} → task ${task.id}`);
    return json({ ok: true, taskId: task.id });
  }

  // ---- 本周长效目标（memory/goals.md 的待办；只翻勾选，不改正文） ----
  if (req.method === "GET" && p === "/api/goals") {
    const { getActiveGoals } = await import("./goals.ts");
    return json(getActiveGoals() || { week: "", goals: [] });
  }
  if (req.method === "POST" && p === "/api/goals/toggle") {
    const body = await req.json().catch(() => null) as { id?: unknown; done?: unknown } | null;
    if (typeof body?.id !== "string" || typeof body.done !== "boolean") return json({ ok: false, msg: "缺 id 或 done" }, 400);
    const { toggleGoal } = await import("./goals.ts");
    const ok = toggleGoal(body.id, body.done);
    // 找不到 = 文件在别处被改过：409 让前端重新拉，不许回 ok 假装勾上了
    return json(ok ? { ok } : { ok, msg: "目标已变动，请刷新后再勾" }, ok ? 200 : 409);
  }

  // ---- Role（角色：vault <scope>/roles/ 里的持久化一等对象） ----
  // 整段接管 /api/roles 命名空间：没匹配上的一律显式 404，不许漏到下面变成别的语义。
  // 候选记忆只进 _candidates，promote 是人工门——这里没有任何自动晋升入口，别加。
  // 按 id 寻址的接口全部走 resolveRole：跨 scope 同 id 是歧义，一律 409，不许静默命中第一份。
  if (p === "/api/roles" || p.startsWith("/api/roles/")) {
    const R = await import("./roles.ts");
    // 失败 code → 状态码：not_found=404 / conflict=409 / 其余入参问题=400
    const out = (r: any) => json(r, r.ok ? 200 : r.code === "not_found" ? 404 : r.code === "conflict" ? 409 : 400);
    const body = async () => { try { return await req.json(); } catch { return null; } };

    const PM = await import("./project-memory.ts");
    if (req.method === "GET" && p === "/api/roles") {
      const roles = R.listRoles({ includeArchived: url.searchParams.get("archived") === "1" }).map((r: any) => {
        if (r.conflict || r.status === "archived") return r;
        const projPending = r.type === "project" && r.primaryProject ? PM.countProjectCandidates(r.primaryProject, r.scope) : 0;
        const rolePending = R.countRoleCandidates(r.id);
        return { ...r, pendingCandidates: projPending + rolePending };
      })
        .map((r: any) => {
          if (r.conflict || r.status !== "active") return r;
          return { ...r, mainSession: false, mainTaskId: "", mainCanDiscard: false };
        });
      return json({
        ok: true, roles, icons: R.ROLE_ICONS, targets: R.PROMOTE_TARGETS,
        types: R.ROLE_TYPES, projectTargets: PM.PROJECT_PROMOTE_TARGETS,
        dispatchRole: true, autoRole: cfg.dispatch?.autoRole !== false,
      });
    }
    if (req.method === "POST" && p === "/api/roles") {
      const b = await body();
      if (b && (b as any).origin === "domain") return json({ ok: false, msg: "领域角色请用「新建领域角色」创建" }, 400);
      return b ? out(R.createRole(b)) : json({ ok: false, msg: "请求体不是 JSON" }, 400);
    }
    // 必须排在 /api/roles/:id 之前——projects 是固定段，不是角色 id
    if (req.method === "GET" && p === "/api/roles/projects") {
      const { ALL_SCOPES, SCOPES_ON, WORK_SCOPE } = await import("./paths.ts");
      const raw = url.searchParams.get("scope");
      const scope = raw === null || raw === "" ? WORK_SCOPE : raw;
      // 不做兜底回落：scope 传错就报错，否则工作角色会拿到私人项目列表
      if (!ALL_SCOPES.includes(scope as any)) return json({ ok: false, msg: `scope 不合法（可选：${ALL_SCOPES.join("/") || "留空"}）` }, 400);
      return json({ ok: true, scope, scopesOn: SCOPES_ON, projects: R.listProjectSlugs(scope as any) });
    }
    // 领域管家在岗状态（今天页头像条）：固定段，同样必须排在 /api/roles/:id 之前
    if (req.method === "GET" && p === "/api/roles/stewards") {
      const { listStewards } = await import("./stewards.ts");
      return json({ ok: true, stewards: await listStewards() });
    }

    // ---- 自动角色（role-auto.ts）：同样是固定段，必须排在 /api/roles/:id 之前 ----
    // 目录一律先过授权根（与 /api/work、/api/projects/open 同口径）：不给任意路径跑 git、也不给任意路径建角色
    if (["/api/roles/resolve", "/api/roles/owner", "/api/roles/cross", "/api/roles/domain", "/api/roles/suggestions", "/api/roles/suggestions/dismiss"].includes(p)) {
      const RA = await import("./role-auto.ts");
      const roots = (cfg.architecture?.allowedRoots ?? []).flatMap((root: string) => {
        try { const a = realpathSync(resolve(expandHome(root))); return statSync(a).isDirectory() ? [a] : []; } catch { return []; }
      });
      const grantDir = (raw: unknown): string | null => {
        if (typeof raw !== "string" || !raw.trim()) return null;
        try { const d = realpathSync(resolve(expandHome(raw.trim()))); return statSync(d).isDirectory() && roots.some((r) => isWithin(r, d)) ? d : null; }
        catch { return null; }
      };
      const denied = (raw: unknown) => json({ ok: false, msg: `目录不存在或不在授权范围（architecture.allowedRoots）内：${String(raw).slice(0, 120)}` }, 403);

      if (req.method === "POST" && p === "/api/roles/resolve") {
        // 派发弹窗的预览：只读，不建任何东西（真建发生在派发那一刻）。
        // task：主目录不是仓库时按任务描述匹配领域角色（会调一次模型，结果缓存给真派发复用）
        const b = await body() as { dir?: unknown; extraDirs?: unknown; task?: unknown } | null;
        if (!b) return json({ ok: false, msg: "请求体不是 JSON" }, 400);
        const dir = grantDir(b.dir);
        if (!dir) return denied(b.dir);
        const extras: string[] = [];
        for (const raw of Array.isArray(b.extraDirs) ? b.extraDirs.slice(0, 32) : []) {
          const d = grantDir(raw);
          if (!d) return denied(raw);   // 不静默丢：丢了预览就和真派发对不上
          if (d !== dir) extras.push(d);
        }
        const task = typeof b.task === "string" ? b.task.slice(0, 4000) : "";
        return json({ ok: true, ...(await RA.previewRoleForDispatch(dir, extras, task)) });
      }
      if (req.method === "POST" && p === "/api/roles/owner") {
        const b = await body() as { dir?: unknown } | null;
        const dir = grantDir(b?.dir);
        if (!dir) return denied(b?.dir);
        const r = RA.ensureOwnerForDir(dir);
        return r.ok ? json({ ...r, msg: r.created ? `已为这个项目生成「${r.role.name}」` : `这个项目已有「${r.role.name}」` }) : out(r);
      }
      if (req.method === "POST" && p === "/api/roles/cross") {
        // 跨项目角色只在人点了「建」之后才来：弹窗的提示和角色页的建议都走这里
        const b = await body() as { dirs?: unknown; name?: unknown } | null;
        if (!b || !Array.isArray(b.dirs) || b.dirs.length < 2 || b.dirs.length > 20) return json({ ok: false, msg: "dirs 要 2–20 个目录" }, 400);
        const dirs: string[] = [];
        for (const raw of b.dirs) { const d = grantDir(raw); if (!d) return denied(raw); dirs.push(d); }
        const r = RA.crossRoleForDirs(dirs, typeof b.name === "string" ? b.name : undefined);
        return r.ok ? json({ ...r, msg: r.created ? `已建「${r.role.name}」` : `已有「${r.role.name}」同时管这几个项目` }) : out(r);
      }
      if (req.method === "POST" && p === "/api/roles/domain") {
        // 领域角色（没有仓库的那类活）：人在角色页点「建」才来；默认目录同样要过授权根
        const b = await body() as { name?: unknown; scope?: unknown; slug?: unknown; description?: unknown; dirs?: unknown } | null;
        if (!b) return json({ ok: false, msg: "请求体不是 JSON" }, 400);
        const dirs: string[] = [];
        for (const raw of Array.isArray(b.dirs) ? b.dirs.slice(0, 20) : []) { const d = grantDir(raw); if (!d) return denied(raw); dirs.push(d); }
        const r = RA.ensureDomainRole({
          name: String(b.name ?? ""), scope: String(b.scope ?? "") as any,
          slug: typeof b.slug === "string" ? b.slug : undefined,
          description: typeof b.description === "string" ? b.description.slice(0, 200) : undefined,
          dirs,
        });
        return r.ok ? json({ ...r, msg: r.created ? `已建领域角色「${r.role.name}」` : `已有领域角色「${r.role.name}」` }) : out(r);
      }
      if (req.method === "GET" && p === "/api/roles/suggestions") {
        // 素材：近 90 天人派的任务（主目录 + 附加目录）+ 会话中途 add-dir 追加的目录（tasks.json 里没有）
        const since = Date.now() - 90 * 86400_000;
        const byTask = new Map<string, { dirs: Set<string>; at: string }>();
        for (const t of loadTasks()) {
          if (t.kind === "routine" || t.kind === "evolve" || t.kind === "role-main" || t.kind === "org-main" || !(Date.parse(t.startedAt) > since)) continue;
          byTask.set(t.id, { dirs: new Set([t.projectDir, ...(t.extraDirs ?? [])].filter(Boolean)), at: t.startedAt });
        }
        try {
          const { SessionRepository } = await import("./sessions/repository.ts");
          for (const s of new SessionRepository(DATA).list()) {
            const hit = s.extraDirs?.length ? s.taskIds.map((id) => byTask.get(id)).find(Boolean) : undefined;
            if (hit) for (const d of s.extraDirs ?? []) hit.dirs.add(d);
          }
        } catch (e) { log(`roles: 建议漏掉了会话里追加的目录（会话仓库读不出来）：${e}`); }
        const sources = [...byTask.values()].filter((x) => x.dirs.size >= 2).map((x) => ({ dirs: [...x.dirs], at: x.at }));
        return json({ ok: true, suggestions: RA.crossRoleSuggestions(sources) });
      }
      if (req.method === "POST" && p === "/api/roles/suggestions/dismiss") {
        const b = await body() as { key?: unknown } | null;
        return out(RA.dismissRoleSuggestion(String(b?.key ?? "")));
      }
      return json({ ok: false, msg: `未知的角色接口：${req.method} ${p}` }, 404);
    }

    const roleOne = p.match(/^\/api\/roles\/([\w-]+)$/);
    if (req.method === "GET" && roleOne) {
      // resolveRole 而不是 getRole：id 冲突要给 409 + 原话，不能糊成"角色不存在"
      const r = R.resolveRole(roleOne[1]);
      if (!r.ok) return out(r);
      const cands = R.listRoleCandidates(r.role.id);
      const org = R.roleOrg(r.role);
      // 项目候选跟着主项目走（scope/slug 都由角色推导，客户端给不了任意路径）
      const pc = (r.role.type === "project" && r.role.primaryProject
        ? PM.listProjectCandidates(r.role.primaryProject, r.role.scope)
        : null) as { ok: boolean; candidates?: any[]; msg?: string } | null;
      return json({
        ok: true, role: r.role, candidates: cands.ok ? cands.candidates : [], org,
        projectCandidates: pc?.ok ? pc.candidates : [],
        // 项目目录没了（被删/改名）也如实说，不装作"这个项目没有候选"
        projectCandidatesMsg: pc && !pc.ok ? pc.msg : "",
        // 最近自动记入 decisions.md 的（自己开发记录里来的决策）：给人一个撤销的地方
        autoDecisions: (() => {
          if (r.role.type !== "project" || !r.role.primaryProject) return [];
          const a = PM.listAutoDecisions(r.role.primaryProject, r.role.scope);
          return a.ok ? a.decisions : [];
        })(),
      });
    }
    const roleUpdate = p.match(/^\/api\/roles\/([\w-]+)\/update$/);
    if (req.method === "POST" && roleUpdate) {
      const b = await body();
      if (b && (b as any).origin === "domain") {
        const cur = R.getRole(roleUpdate[1]);
        if (!cur || cur.origin !== "domain") return json({ ok: false, msg: "领域角色请用「新建领域角色」创建，不能把现有角色改成领域角色" }, 400);
      }
      return b ? out(R.updateRole(roleUpdate[1], b)) : json({ ok: false, msg: "请求体不是 JSON" }, 400);
    }
    const roleArchive = p.match(/^\/api\/roles\/([\w-]+)\/archive$/);
    if (req.method === "POST" && roleArchive) {
      const b = await body() as { archived?: unknown } | null;
      // 必须显式给布尔 archived：空 body / 坏 JSON / 字符串 "false" 都不许被当成"归档吧"——
      // 归档是改状态的破坏性动作，猜错方向用户是从列表里少了个角色才发现的
      if (!b || typeof b.archived !== "boolean") {
        return json({ ok: false, msg: "archived 必须显式给 true（归档）或 false（恢复）" }, 400);
      }
      const r = R.archiveRole(roleArchive[1], b.archived);
      return r.ok ? json({ ...r, msg: r.role.status === "archived" ? "已归档" : "已恢复" }) : out(r);
    }
    const roleCands = p.match(/^\/api\/roles\/([\w-]+)\/candidates$/);
    if (req.method === "GET" && roleCands) return out(R.listRoleCandidates(roleCands[1]));
    if (req.method === "POST" && roleCands) {
      const b = await body();
      return b ? out(R.createRoleCandidate(roleCands[1], b)) : json({ ok: false, msg: "请求体不是 JSON" }, 400);
    }
    const candAct = p.match(/^\/api\/roles\/([\w-]+)\/candidates\/([\w-]+)\/(promote|dismiss)$/);
    if (req.method === "POST" && candAct) {
      if (candAct[3] === "dismiss") return out(R.dismissRoleCandidate(candAct[1], candAct[2]));
      const b = await body() as { target?: string } | null;
      return out(R.promoteRoleCandidate(candAct[1], candAct[2], String(b?.target ?? "")));
    }

    // 项目候选：挂在项目专家下面，slug 与 scope 一律由角色推导——
    // 客户端能指定项目 slug 的话，work 角色就能往 private 项目里写候选。
    const expertOf = (id: string) => {
      const r = R.resolveRole(id);
      if (!r.ok) return r;
      if (r.role.type !== "project" || !r.role.primaryProject) {
        return { ok: false as const, code: "invalid" as const, msg: `角色 ${r.role.id} 是职能负责人，没有主项目（项目候选只属于项目专家）` };
      }
      return { ok: true as const, role: r.role };
    };
    const projCands = p.match(/^\/api\/roles\/([\w-]+)\/project-candidates$/);
    if (projCands) {
      const e = expertOf(projCands[1]);
      if (!e.ok) return out(e);
      if (req.method === "GET") return out(PM.listProjectCandidates(e.role.primaryProject, e.role.scope));
      if (req.method === "POST") {
        const b = await body() as { text?: string; evidence?: string; sourceChatId?: string } | null;
        if (!b) return json({ ok: false, msg: "请求体不是 JSON" }, 400);
        return out(PM.createProjectCandidate(e.role.primaryProject, e.role.scope, {
          text: b.text, evidence: b.evidence, sourceChatId: b.sourceChatId, sourceRoleId: e.role.id,
        }));
      }
    }
    const projCandBatch = p.match(/^\/api\/roles\/([\w-]+)\/project-candidates\/(dismiss|accept)-batch$/);
    if (req.method === "POST" && projCandBatch) {
      const e = expertOf(projCandBatch[1]);
      if (!e.ok) return out(e);
      const b = await body() as { ids?: unknown } | null;
      if (!b) return json({ ok: false, msg: "请求体不是 JSON" }, 400);
      return out(projCandBatch[2] === "accept"
        ? PM.acceptProjectCandidates(e.role.primaryProject, e.role.scope, b.ids)
        : PM.dismissProjectCandidates(e.role.primaryProject, e.role.scope, b.ids));
    }
    const autoUndo = p.match(/^\/api\/roles\/([\w-]+)\/auto-decisions\/([\w-]+)\/undo$/);
    if (req.method === "POST" && autoUndo) {
      const e = expertOf(autoUndo[1]);
      if (!e.ok) return out(e);
      return out(PM.undoAutoDecision(e.role.primaryProject, e.role.scope, autoUndo[2]));
    }
    const projCandAct = p.match(/^\/api\/roles\/([\w-]+)\/project-candidates\/([\w-]+)\/(promote|dismiss)$/);
    if (req.method === "POST" && projCandAct) {
      const e = expertOf(projCandAct[1]);
      if (!e.ok) return out(e);
      if (projCandAct[3] === "dismiss") return out(PM.dismissProjectCandidate(e.role.primaryProject, e.role.scope, projCandAct[2]));
      const b = await body() as { target?: string } | null;
      return out(PM.promoteProjectCandidate(e.role.primaryProject, e.role.scope, projCandAct[2], String(b?.target ?? "")));
    }
    return json({ ok: false, msg: `未知的角色接口：${req.method} ${p}` }, 404);
  }

  // 派发 / 会话重配用的 Provider 能力目录：各家全部由对应 CLI 动态拉取，支持 ?refresh=1 强制刷新缓存
  if (p === "/api/providers/catalog") {
    const force = url.searchParams.get("refresh") === "1" || url.searchParams.get("refresh") === "true";
    return json(await (await import("./provider-catalog.ts")).providerCatalog({ force }));
  }

  // 协作室（Room）与统一一键交付路由（替代未使用的 Topic）
  if (p === "/api/rooms" || p.startsWith("/api/rooms/") || p === "/api/dev/deliver" || /^\/api\/tasks\/[^/]+\/upgrade-room$/.test(p)) {
    const roomRes = await (await import("./rooms/routes.ts")).handleRoomRoutes(req, url);
    if (roomRes) return roomRes;
  }

  return null;
}
