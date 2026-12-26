// 控制面的状态与请求（旧 web/settings.js loadSettings / validateDraft / applySettings / pollSettingsOperation 的移植）。
// 草稿只在本页内存里：切分节不丢，离开设置页（组件卸载）也不丢，整页刷新才丢——和旧 web 一样，beforeunload 时有草稿就拦一下。
import { computed, signal } from "@preact/signals";
import { daemonState } from "../state.ts";
import { toast } from "../state/toast.ts";
import { capOf, caps, knownDefaultEffort, preferredDefaultModel, providerEfforts, refreshCatalog } from "../new/catalog.ts";
import { flattenSchema, footerState, isFrozen, isTerminal, patchesOf, valueAt, withRemove, withValue, type Draft, type Field } from "./control-model.ts";
import { PROVIDER_DEFAULT_META } from "./model-options.ts";
import { rawGet, rawPost } from "./net.ts";
import type { SettingsOperation, SettingsSchema, SettingsSnapshot, SettingsValidation } from "./types.ts";

export type Validation = (SettingsValidation & { state?: "validating"; stale?: boolean }) | null;

export const schema = signal<SettingsSchema | null>(null);
export const snap = signal<SettingsSnapshot | null>(null);
export const loadErr = signal("");
export const draft = signal<Draft>(new Map());
export const validation = signal<Validation>(null);
export const operation = signal<SettingsOperation | null>(null);
export const fields = computed<Field[]>(() => flattenSchema(schema.value));
export const frozen = computed(() => isFrozen(operation.value));
export const footer = computed(() => footerState(draft.value.size, validation.value, operation.value, frozen.value));
/** 审阅弹窗开着没有 / 提交到哪一步了 */
export const review = signal<{ open: boolean; busy: "" | "approving" | "applying"; error: string; checked: string[] }>({ open: false, busy: "", error: "", checked: [] });

let loaded = false, loading: Promise<void> | null = null;
export function loadControl(force = false): Promise<void> {
  if (loading) {
    if (!force) return loading;
    return loading.then(() => loadControl(true));
  }
  if (loaded && !force) return Promise.resolve();
  loading = (async () => {
    const [s, e, cur] = await Promise.all([rawGet<SettingsSchema>("/api/settings/schema"), rawGet<SettingsSnapshot>("/api/settings/effective"), rawGet<{ operation: SettingsOperation | null }>("/api/settings/operations/current")]);
    if (s.ok) schema.value = s.body;
    if (e.ok) snap.value = e.body;
    loadErr.value = !s.ok ? `设置结构读不到：${s.message}` : !e.ok ? `生效配置读不到：${e.message}` : "";
    if (cur.ok && cur.body?.operation) { operation.value = cur.body.operation; if (!isTerminal(cur.body.operation)) pollOperation(); }
    loaded = s.ok && e.ok;
    if (draft.value.size) scheduleValidate();
  })().finally(() => { loading = null; });
  return loading;
}

/** 直接消费写接口（如实验室即时开关）返回的最新快照，避免二次 GET 竞态与开关短暂回弹，同时刷新其他分节草稿校验。 */
export function applyControlSnapshot(next: SettingsSnapshot): void {
  snap.value = next;
  loadErr.value = "";
  if (draft.value.size) scheduleValidate();
}

let vTimer: ReturnType<typeof setTimeout> | undefined;
function scheduleValidate() {
  clearTimeout(vTimer);
  validation.value = draft.value.size ? { valid: false, issues: [], state: "validating" } : null;
  if (draft.value.size) vTimer = setTimeout(() => void validateNow(), 300);
}
async function validateNow() {
  const sent = draft.value;
  const r = await rawPost<SettingsValidation>("/api/settings/validate", { sourceDigest: snap.value?.sourceDigest, patches: patchesOf(sent) });
  if (draft.value !== sent) return;   // 校验途中又改了：以下一轮为准
  validation.value = r.ok ? r.body : { valid: false, stale: r.status === 409, issues: (r.body as any)?.issues || [{ path: "", message: r.message }] };
}

function cascadeProviderTuple(
  d: Draft,
  prefix: "/activeEngine" | "/dispatch/defaults",
  providerValue: unknown,
): Draft {
  const p = String(providerValue || "");
  const model = p ? preferredDefaultModel(caps.value, p) : "";
  let next = withValue(d, `${prefix}/model`, model, snap.value);
  next = withValue(next, `${prefix}/effort`, p ? knownDefaultEffort(caps.value, p, model) : "", snap.value);
  return next;
}

function cascadeModelEffort(d: Draft, prefix: "/activeEngine" | "/dispatch/defaults", modelValue: unknown): Draft {
  const p = String(shown(`${prefix}/provider`, d) || "");
  const nextModel = String(modelValue || "");
  const curEffort = String(shown(`${prefix}/effort`, d) || "");
  const allowed = p ? providerEfforts(caps.value, p, nextModel) : [];
  const nextEffort = p ? (curEffort && allowed.includes(curEffort) ? curEffort : knownDefaultEffort(caps.value, p, nextModel)) : "";
  return withValue(d, `${prefix}/effort`, nextEffort, snap.value);
}

/** 改一个字段。引擎变了，关联模型 / 深度同步收敛，避免出现跨引擎串配（如 codex + opus 或切换后台引擎后残留 haiku） */
export function setField(pointer: string, value: unknown) {
  const prevLlmEngine = pointer === "/llm/engine" ? String(shown("/llm/engine", draft.value) || "claude") : "";
  let d = withValue(draft.value, pointer, value, snap.value);
  if (pointer === "/dispatch/defaults/provider") {
    d = cascadeProviderTuple(d, "/dispatch/defaults", value);
  } else if (pointer === "/dispatch/defaults/model") {
    d = cascadeModelEffort(d, "/dispatch/defaults", value);
  } else if (pointer === "/activeEngine/provider") {
    d = cascadeProviderTuple(d, "/activeEngine", value);
  } else if (pointer === "/activeEngine/model") {
    d = cascadeModelEffort(d, "/activeEngine", value);
  } else if (pointer === "/assistant/provider") {
    const p = String(value || "");
    if (!p) {
      d = withValue(d, "/assistant/model", "", snap.value);
    } else {
      const curModel = String(shown("/assistant/model", d) || "");
      const knownModels = capOf(caps.value, p).models;
      if (curModel && !knownModels.includes(curModel)) d = withValue(d, "/assistant/model", "", snap.value);
    }
  } else if (pointer === "/llm/engine") {
    const nextEngine = String(value || "claude");
    const curRoleMatch = String(shown("/llm/roleMatchModel", d) || "");
    if (curRoleMatch && nextEngine !== prevLlmEngine && !capOf(caps.value, nextEngine).models.includes(curRoleMatch)) {
      d = withValue(d, "/llm/roleMatchModel", "", snap.value);
    }
  } else {
    const provDef = PROVIDER_DEFAULT_META[pointer];
    if (provDef?.kind === "model") {
      const nextModel = String(value || "");
      const curEffort = String(shown(provDef.effortPointer, d) || "");
      const cap = capOf(caps.value, provDef.provider);
      const effModel = nextModel || cap.cliDefault?.model || cap.models[0] || "";
      const allowed = providerEfforts(caps.value, provDef.provider, effModel);
      if (curEffort && !allowed.includes(curEffort)) {
        d = withValue(d, provDef.effortPointer, knownDefaultEffort(caps.value, provDef.provider, nextModel), snap.value);
      }
    }
  }
  draft.value = d; scheduleValidate();
}

/** 沿用默认值：删掉本机覆盖；若是引擎字段，同步清空依赖它的模型 / 深度，防止触发「未选引擎不能设思考深度」校验错误 */
export function resetField(pointer: string) {
  let d = withRemove(draft.value, pointer);
  const clearDependent = (dep: string) => {
    if (!shown(dep, d)) return;
    d = snap.value?.provenance?.[dep] === "override" ? withRemove(d, dep) : withValue(d, dep, "", snap.value);
  };
  if (pointer === "/activeEngine/provider") {
    clearDependent("/activeEngine/model");
    clearDependent("/activeEngine/effort");
  } else if (pointer === "/dispatch/defaults/provider") {
    clearDependent("/dispatch/defaults/model");
    clearDependent("/dispatch/defaults/effort");
  } else if (pointer === "/assistant/provider") {
    clearDependent("/assistant/model");
  } else {
    const provDef = PROVIDER_DEFAULT_META[pointer];
    if (provDef?.kind === "model") {
      const curEffort = String(shown(provDef.effortPointer, d) || "");
      const cap = capOf(caps.value, provDef.provider);
      const allowed = providerEfforts(caps.value, provDef.provider, cap.cliDefault?.model || cap.models[0] || "");
      if (curEffort && !allowed.includes(curEffort)) clearDependent(provDef.effortPointer);
    }
  }
  draft.value = d; scheduleValidate();
}
export function setDraft(d: Draft) { draft.value = d; scheduleValidate(); }
export function discardDraft() { draft.value = new Map(); validation.value = null; }
function shown(pointer: string, d: Draft = draft.value): unknown {
  const p = d.get(pointer);
  return p?.op === "set" ? p.value : p?.op === "remove" ? "" : valueAt(snap.value?.effective || {}, pointer);
}
export const shownAt = (pointer: string) => shown(pointer);

export function openReview() { if (footer.value.canReview) review.value = { open: true, busy: "", error: "", checked: [] }; }
export function closeReview() { if (!review.value.busy) review.value = { ...review.value, open: false }; }
export function toggleConfirmation(item: string, on: boolean) {
  const c = review.value.checked.filter((x) => x !== item);
  review.value = { ...review.value, checked: on ? [...c, item] : c };
}

/** V4 热更新：直接原子写入 config.json 并在当前进程热重载生效，无需 osascript 弹窗或进程重启 */
export async function approveAndApply() {
  const v = validation.value, need = v?.risk?.confirmations || [];
  if (need.some((x) => !review.value.checked.includes(x))) { review.value = { ...review.value, error: "请逐项确认高风险影响" }; return; }
  const payload = { sourceDigest: snap.value?.sourceDigest, patches: patchesOf(draft.value), confirmations: review.value.checked };
  review.value = { ...review.value, busy: "applying", error: "" };
  const r = await rawPost<{ ok?: boolean; restartRequired?: boolean; operation?: SettingsOperation }>("/api/config", payload);
  if (!r.ok) { review.value = { ...review.value, busy: "", error: `${r.code || "保存失败"}：${r.message}` }; return; }
  if (r.body?.operation) operation.value = r.body.operation;
  review.value = { open: false, busy: "", error: "", checked: [] };
  discardDraft();
  toast(r.body?.restartRequired ? "设置已保存，重启 daemon 后生效（令牌见 data/secrets/api-token.txt）" : "设置已实时生效");
  await loadControl(true);
  const nextActive = (snap.value?.effective as { activeEngine?: { provider?: unknown; model?: unknown; effort?: unknown } } | undefined)?.activeEngine;
  if (daemonState.value && nextActive) {
    daemonState.value = {
      ...daemonState.value,
      activeEngine: {
        provider: String(nextActive.provider || ""),
        model: String(nextActive.model || ""),
        effort: String(nextActive.effort || ""),
      },
    };
  }
  void refreshCatalog(true);
}

let pTimer: ReturnType<typeof setTimeout> | undefined, failures = 0, startedAt = 0;
/** 轮询事务到终态。daemon 会重启，期间连不上是预期内的；连续失败且换了端口（候选地址）就跳过去，3 分钟还连不上如实说 */
export function pollOperation() {
  clearTimeout(pTimer);
  const op = operation.value;
  if (!op || isTerminal(op)) return;
  if (!startedAt) startedAt = Date.now();
  pTimer = setTimeout(async () => {
    const r = await rawGet<{ operation: SettingsOperation }>(`/api/settings/operations/${encodeURIComponent(op.id)}`);
    if (r.ok && r.body?.operation) { operation.value = r.body.operation; failures = 0; }
    else {
      failures++;
      const cand = op.origins?.candidate;
      if (failures >= 5 && cand && cand !== location.origin) { location.assign(`${cand}/?tab=settings`); return; }
      if (Date.now() - startedAt > 180_000) { operation.value = { ...op, error: { code: "UNREACHABLE", message: "三分钟连不上旧地址或候选地址。检查端口、代理与 TLS 后重新打开设置页。" } }; startedAt = 0; return; }
    }
    const now = operation.value;
    if (now?.phase === "committed") { startedAt = 0; discardDraft(); toast("设置已生效"); void loadControl(true); return; }
    if (now && isTerminal(now)) { startedAt = 0; toast(now.phase === "restored" ? "设置没应用成功，已恢复原配置" : "设置事务需要人工修复", "bad"); void loadControl(true); return; }
    pollOperation();
  }, 1_000);
}

/** 横幅只在「进行中」或「最近 10 分钟内结束」时露出；很久以前的已提交事务不再占地方 */
export function bannerVisible(op: SettingsOperation | null, now = Date.now()): boolean {
  if (!op) return false;
  if (!isTerminal(op) || op.phase === "manual-repair") return true;
  return now - Date.parse(op.updatedAt || op.createdAt) < 600_000;
}

let guarded = false;
export function guardUnload() {
  if (guarded) return; guarded = true;
  addEventListener("beforeunload", (e) => { if (draft.value.size) { e.preventDefault(); (e as BeforeUnloadEvent).returnValue = ""; } });
}
