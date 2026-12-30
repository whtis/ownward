// 配对主机出同一份只读详情页（额度说明 / 模型能力详情 / 会话分叉说明）。
// v1 只允许固定样式段与无属性排版标签，无链接、脚本、表单、外部资源或任意 URL。
import type { AgyUsage } from "./agy-usage.ts";
import type { ProviderCatalog } from "./provider-catalog.ts";
import type { ProvidersUsage, ProviderUsage, UsageWindow } from "./provider-usage.ts";

export type QuotaGuideProvider = "claude" | "codex" | "agy";
export type CapabilityGuideProvider = "claude" | "codex" | "agy" | "codebuddy" | "pi";
export type ForkGuideProvider = "codex" | "claude" | "pi";
export type ForkGuideTier = "priority" | "default";

const QUOTA_PROVIDERS = new Set<QuotaGuideProvider>(["claude", "codex", "agy"]);
const CAPABILITY_PROVIDERS = new Set<CapabilityGuideProvider>(["claude", "codex", "agy", "codebuddy", "pi"]);
const CAPABILITY_ORDER: readonly CapabilityGuideProvider[] = ["agy", "claude", "codex", "codebuddy", "pi"];
const FORK_PROVIDERS = new Set<ForkGuideProvider>(["codex", "claude", "pi"]);
const FORK_TIERS = new Set<ForkGuideTier>(["priority", "default"]);

const STYLE = `<style>
:root{color-scheme:light dark;font:14px/1.55 system-ui;overflow-wrap:anywhere}
body{margin:0;background:Canvas;color:CanvasText}
main{max-width:36rem;margin:auto;padding:12px}
h1{font-size:1.08rem;margin:0 0 6px}
h2{font-size:.95rem;margin:14px 0 6px;padding-top:10px;border-top:1px solid color-mix(in srgb,CanvasText 16%,Canvas)}
section{margin:6px 0}
p{margin:4px 0 8px}
strong{display:block;font-weight:600}
span,small{display:block;font-size:.86rem;margin:2px 0;color:color-mix(in srgb,CanvasText 74%,Canvas)}
</style>`;

const esc = (s: string) => Bun.escapeHTML(s);

function formatStamp(iso: string | undefined, timezone: string | undefined, en: boolean): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const locale = en ? "en-US" : "zh-CN";
  const opts: Intl.DateTimeFormatOptions = {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  };
  try {
    return new Intl.DateTimeFormat(locale, timezone ? { ...opts, timeZone: timezone } : opts).format(new Date(ms));
  } catch {
    return new Intl.DateTimeFormat(locale, { ...opts, timeZone: "UTC" }).format(new Date(ms));
  }
}

function formatPercent(p: number): string {
  if (!Number.isFinite(p)) return "—";
  if (p > 0 && p < 1) return "<1%";
  if (p > 99 && p < 100) return ">99%";
  return `${Math.round(p)}%`;
}

function formatWindowLabel(label: string, en: boolean): string {
  if (!en) return label;
  if (label === "周") return "Week";
  const days = /^(\d+)天$/.exec(label);
  if (days) return `${days[1]}d`;
  return label;
}

function formatContextWindow(tokens: number | null | undefined): string {
  if (!tokens || !Number.isFinite(tokens) || tokens <= 0) return "";
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${Number.isInteger(m) ? m.toFixed(0) : m.toFixed(1)}M`;
  }
  return `${Math.round(tokens / 1000)}K`;
}

function renderWindows(windows: readonly (UsageWindow & { group?: string })[], timezone: string | undefined, en: boolean, now: number): string {
  const valid = windows.filter((w) =>
    typeof w.label === "string" && w.label.trim()
    && Number.isFinite(w.percent) && w.percent >= 0 && w.percent <= 100
    && (!w.resetsAt || Date.parse(w.resetsAt) > now),
  );
  if (!valid.length) {
    return `<small>${en ? "No active quota windows reported right now." : "当前暂无活跃额度窗口数据。"}</small>`;
  }
  return valid.map((w) => {
    const prefix = w.group ? `${esc(w.group)} · ` : "";
    const reset = formatStamp(w.resetsAt, timezone, en);
    const resetText = reset ? (en ? ` · Resets ${esc(reset)}` : ` · ${esc(reset)} 重置`) : "";
    const usedText = en
      ? `${prefix}${esc(formatWindowLabel(w.label, true))} used ${formatPercent(w.percent)}${resetText}`
      : `${prefix}${esc(w.label)} 已用 ${formatPercent(w.percent)}${resetText}`;
    return `<span>${usedText}</span>`;
  }).join("");
}

function agyStatusText(status: AgyUsage["status"] | undefined, en: boolean): string {
  switch (status) {
    case "ok": return en ? "Live AGY group quota." : "已读取 AGY 模型组实时额度。";
    case "sign_in": return en ? "Sign in required in AGY CLI before group quotas can be read." : "请先在 AGY CLI 完成登录，再查看模型组额度。";
    case "rate_limited": return en ? "AGY quota probe is rate-limited; host caches backoff automatically." : "AGY 额度查询触发限频，主机已自动退避缓存。";
    case "unsupported": return en ? "Check AGY CLI version (>= 1.5.22) and OAuth login mode." : "请检查 AGY CLI 版本（需 ≥ 1.5.22）及账号登录方式。";
    case "disabled": return en ? "AGY provider is currently disabled on this host." : "当前主机未启用 AGY 引擎。";
    case "failed": return en ? "AGY quota refresh failed temporarily; host will retry after backoff." : "AGY 额度暂时刷新失败，主机将在退避后重试。";
    default: return en ? "No AGY group quota windows available right now." : "当前暂无可用 AGY 模型组额度窗口。";
  }
}

export interface QuotaGuideInput {
  provider?: QuotaGuideProvider;
  usage?: ProvidersUsage | null;
  agy?: AgyUsage | null;
  timezone?: string;
  now?: number;
}

export function quotaGuideHtml(input: QuotaGuideInput, en: boolean): string {
  const now = input.now ?? Date.now();
  const tz = input.timezone || "Asia/Shanghai";
  const target = input.provider;
  const title = en
    ? (target === "agy" ? "AGY Quota Guide" : target === "codex" ? "Codex Quota Guide" : target === "claude" ? "Claude Quota Guide" : "Subscription Quota Guide")
    : (target === "agy" ? "AGY 额度说明" : target === "codex" ? "Codex 额度说明" : target === "claude" ? "Claude 额度说明" : "订阅额度说明");
  const intro = en
    ? `Host timezone: ${esc(tz)}. Quotas come from each CLI’s local login session on the paired host; tokens never leave the host.`
    : `主机时区：${esc(tz)}。额度均由配对主机本机调用对应 CLI 登录态读取，凭据不会发往客户端。`;

  const sections: string[] = [];

  const renderAccountBlock = (name: string, data: ProviderUsage | null | undefined, noteZh: string, noteEn: string, extra?: string) => {
    const updated = formatStamp(data?.fetchedAt, tz, en);
    const plan = data?.plan ? (en ? ` · Plan: ${esc(data.plan)}` : ` · 套餐：${esc(data.plan)}`) : "";
    const meta = updated
      ? `<small>${en ? `Last checked at ${esc(updated)}${plan}` : `服务端读取于 ${esc(updated)}${plan}`}</small>`
      : `<small>${en ? "Not read yet or unavailable for the current login mode." : "尚未读取或当前登录方式无订阅窗口。"}</small>`;
    sections.push(
      `<section><h2>${esc(name)}</h2>${renderWindows(data?.windows ?? [], tz, en, now)}${meta}${extra ?? ""}<p>${en ? noteEn : noteZh}</p></section>`,
    );
  };

  if (!target || target === "claude") {
    renderAccountBlock(
      "Claude",
      input.usage?.claude,
      "优先读取本机 OMC statusline 缓存，缺失时由主机经 Keychain OAuth 拉取 5h 与周滚动窗口，60 秒内存缓存。",
      "Reads local OMC statusline cache first, or fetches 5h and weekly rolling windows via host Keychain OAuth with a 60s cache.",
    );
  }
  if (!target || target === "codex") {
    const nonDefault = input.usage?.codex?.nonDefaultAccount
      ? `<small>${en
        ? "Current host uses a non-default CODEX_HOME; new drafts hide this reading so they never borrow another account’s quota."
        : "当前主机使用了非默认 CODEX_HOME；为避免误借用他号额度，新会话草稿不展示该读数，仅在目录吻合的已有会话与设置页展示。"}</small>`
      : "";
    renderAccountBlock(
      "Codex",
      input.usage?.codex,
      "经 $CODEX_HOME/auth.json 的 ChatGPT OAuth 读取主/次滚动窗口（不同套餐可能仅含周窗口或含 5h 与周窗口）；API Key 模式无订阅窗口，Fast 开关不改变归属账号。",
      "Reads primary/secondary rolling windows via ChatGPT OAuth in $CODEX_HOME/auth.json (plans vary between weekly-only and 5h+weekly). API-key mode has no subscription windows.",
      nonDefault,
    );
  }
  if (target === "agy") {
    const updated = formatStamp(input.agy?.fetchedAt, tz, en);
    const meta = updated ? `<small>${en ? `Last checked at ${esc(updated)}` : `服务端读取于 ${esc(updated)}`}</small>` : "";
    const statusLine = `<small>${agyStatusText(input.agy?.status, en)}</small>`;
    sections.push(
      `<section><h2>AGY</h2>${input.agy?.status === "ok" ? renderWindows(input.agy.windows, tz, en, now) : ""}${statusLine}${meta}<p>${en
        ? "AGY tracks quotas per model group (Gemini vs Claude/GPT) in 5h and weekly buckets. Switching models within a group shares the same bucket."
        : "AGY 按模型组（Gemini 与 Claude/GPT）分别统计 5h 与周窗口；同组内切换型号共享对应额度桶。"}</p></section>`,
    );
  } else if (!target) {
    sections.push(
      `<section><h2>AGY</h2><p>${en
        ? "AGY group quotas (Gemini vs Claude/GPT) are queried on demand only when AGY is selected so Claude and Codex readings stay fast."
        : "AGY 模型组额度（Gemini 与 Claude/GPT）仅在选中 AGY 时按需探测，避免阻塞 Claude 与 Codex 的额度读取。"}</p></section>`,
    );
  }

  sections.push(
    `<section><h2>${en ? "Quota vs Context Window" : "订阅额度与上下文占用"}</h2><p>${en
      ? "Subscription quota measures account or model-group usage over rolling 5h/weekly windows. Context (ctx) measures tokens inside the current session only and auto-compacts when near the configured threshold."
      : "订阅额度反映账号或模型组在 5h / 周滚动窗口内的总用量；上下文（ctx）仅代表当前单个会话的 token 占用，接近阈值时会自动压缩，两者互相独立。"}</p></section>`,
  );

  return `${STYLE}<main><h1>${title}</h1><p>${intro}</p>${sections.join("")}</main>`;
}

function renderCatalogSection(catalog: ProviderCatalog, id: CapabilityGuideProvider, en: boolean): string {
  const enabled = catalog.enabled[id] === true;
  if (id === "codex") {
    const c = catalog.codex;
    const status = enabled
      ? (en ? `Enabled · source: ${esc(c.source)}` : `已启用 · 目录来源：${esc(c.source)}`)
      : (en ? "Disabled on host" : "主机未启用");
    const tier = c.serviceTier;
    const tierSummary = en
      ? `Default Fast tier: ${esc(tier.effective ?? "default")} (preference: ${esc(tier.preference)}, source: ${esc(tier.source)})`
      : `默认 Fast 档位：${esc(tier.effective ?? "default")}（偏好：${esc(tier.preference)}，来源：${esc(tier.source)}）`;
    const defLine = en
      ? `Effective default: ${esc(c.defaultModel || "—")}${c.defaultEffort ? ` · ${esc(c.defaultEffort)}` : ""}${c.cliDefault?.model ? ` · CLI default: ${esc(c.cliDefault.model)}` : ""}`
      : `生效默认：${esc(c.defaultModel || "—")}${c.defaultEffort ? ` · ${esc(c.defaultEffort)}` : ""}${c.cliDefault?.model ? ` · CLI 默认：${esc(c.cliDefault.model)}` : ""}`;
    const reason = c.reason ? `<small>${esc(c.reason)}</small>` : "";
    const rows = c.models.length
      ? c.models.map((m) => {
        const isDef = m.slug === c.defaultModel ? (en ? " · Default" : " · 默认") : "";
        const fast = m.fast
          ? (en ? `Supports Fast (${esc(m.fast.name)})` : `支持 Fast（${esc(m.fast.name)}）`)
          : (en ? "No Fast support" : "不支持 Fast");
        const efforts = m.efforts.length
          ? (en ? `Efforts: ${esc(m.efforts.join(" / "))}` : `思考深度：${esc(m.efforts.join(" / "))}`)
          : (en ? "Efforts: CLI default" : "思考深度：跟随 CLI 默认");
        const ctx = formatContextWindow(m.contextWindow);
        const ctxPart = ctx ? (en ? ` · Context ${ctx}` : ` · 上下文 ${ctx}`) : "";
        const desc = m.description ? `<small>${esc(m.description)}</small>` : "";
        return `<section><strong>${esc(m.displayName || m.slug)}${isDef}</strong><span>${esc(m.slug)}${ctxPart}</span><small>${fast} · ${efforts}</small>${desc}</section>`;
      }).join("")
      : `<small>${en ? "No models detected from Codex CLI." : "未从 Codex CLI 探测到可用模型。"}</small>`;
    return `<section><h2>${esc(c.label)}</h2><small>${status}</small><small>${defLine}</small><small>${tierSummary}</small>${reason}${rows}</section>`;
  }

  const sec = catalog[id];
  const status = enabled
    ? (en ? `Enabled · source: ${esc(sec.source)}` : `已启用 · 目录来源：${esc(sec.source)}`)
    : (en ? "Disabled on host" : "主机未启用");
  const defLine = en
    ? `Effective default: ${esc(sec.defaultModel || "—")}${sec.defaultEffort ? ` · ${esc(sec.defaultEffort)}` : ""}${sec.cliDefault?.model ? ` · CLI default: ${esc(sec.cliDefault.model)}` : ""}`
    : `生效默认：${esc(sec.defaultModel || "—")}${sec.defaultEffort ? ` · ${esc(sec.defaultEffort)}` : ""}${sec.cliDefault?.model ? ` · CLI 默认：${esc(sec.cliDefault.model)}` : ""}`;
  const reason = sec.reason ? `<small>${esc(sec.reason)}</small>` : "";
  const modelInfo = (sec.modelInfo ?? {}) as Record<string, { displayName?: string; description?: string; defaultEffort?: string }>;
  const modelEfforts = (sec.modelEfforts ?? {}) as Record<string, readonly string[]>;
  const rows = sec.models.length
    ? sec.models.map((slug) => {
      const info = modelInfo[slug];
      const name = info?.displayName || slug;
      const isDef = slug === sec.defaultModel ? (en ? " · Default" : " · 默认") : "";
      const effList = modelEfforts[slug] ?? sec.efforts;
      const effText = effList.length
        ? (en ? `Efforts: ${esc(effList.join(" / "))}` : `思考深度：${esc(effList.join(" / "))}`)
        : (en ? "Efforts: CLI default" : "思考深度：跟随 CLI 默认");
      const defEff = info?.defaultEffort ? (en ? ` (default ${esc(info.defaultEffort)})` : `（默认 ${esc(info.defaultEffort)}）`) : "";
      const desc = info?.description ? `<small>${esc(info.description)}</small>` : "";
      return `<section><strong>${esc(name)}${isDef}</strong><span>${esc(slug)}</span><small>${effText}${defEff}</small>${desc}</section>`;
    }).join("")
    : `<small>${en ? "No models detected from local CLI." : "未从本机 CLI 探测到可用模型。"}</small>`;
  return `<section><h2>${esc(sec.label)}</h2><small>${status}</small><small>${defLine}</small>${reason}${rows}</section>`;
}

export function modelCapabilitiesHtml(
  catalog: ProviderCatalog,
  opts: { provider?: CapabilityGuideProvider; en: boolean },
): string {
  const { provider, en } = opts;
  const targets: CapabilityGuideProvider[] = provider
    ? [provider]
    : CAPABILITY_ORDER.filter((id) => catalog.enabled[id]);
  const resolved = targets.length ? targets : (["claude", "codex"] as CapabilityGuideProvider[]);
  const title = en
    ? (provider ? `${esc(catalog[provider].label)} Model Capabilities` : "Model Capabilities")
    : (provider ? `${esc(catalog[provider].label)} 模型能力详情` : "模型能力详情");
  const intro = en
    ? "Live catalog probed from CLIs installed on the paired host. Switching models within the same provider updates options in place; switching across providers relays a bounded snapshot."
    : "以下清单由配对主机实时探测本机 CLI 生成。同引擎切换模型与深度就地生效并保留上下文；跨引擎切换通过有界上下文接力。";
  const body = resolved.map((id) => renderCatalogSection(catalog, id, en)).join("");
  return `${STYLE}<main><h1>${title}</h1><p>${intro}</p>${body}</main>`;
}

const HEADERS = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };

function wrapReadOnlyHtml(html: string): Response {
  const body = JSON.stringify({ version: 1, html });
  if (Buffer.byteLength(body) >= 65536) return new Response(null, { status: 422, headers: HEADERS });
  return new Response(body, { headers: { ...HEADERS, "Content-Type": "application/json" } });
}

export async function quotaGuideResponse(
  req: Request,
  enabled: () => boolean,
  deps: {
    readUsage: () => Promise<ProvidersUsage>;
    readAgy: () => Promise<AgyUsage>;
    timezone?: () => string;
    now?: () => number;
  },
): Promise<Response> {
  const fail = (status: number) => new Response(null, { status, headers: HEADERS });
  if (!enabled()) return fail(404);
  if (req.method !== "GET") return fail(405);
  const params = new URL(req.url).searchParams;
  if (params.get("v") !== "1") return fail(406);
  const rawProvider = params.get("provider");
  let provider: QuotaGuideProvider | undefined;
  if (rawProvider !== null && rawProvider !== "") {
    if (!QUOTA_PROVIDERS.has(rawProvider as QuotaGuideProvider)) return fail(400);
    provider = rawProvider as QuotaGuideProvider;
  }
  const en = params.get("lang") === "en";
  const [usage, agy] = provider === "agy"
    ? [null, await deps.readAgy()]
    : [await deps.readUsage(), null];
  if (!enabled()) return fail(404);
  const html = quotaGuideHtml({
    provider,
    usage,
    agy,
    timezone: deps.timezone?.(),
    now: deps.now?.(),
  }, en);
  return wrapReadOnlyHtml(html);
}

export async function modelCapabilitiesResponse(
  req: Request,
  enabled: () => boolean,
  readCatalog: () => Promise<ProviderCatalog>,
): Promise<Response> {
  const fail = (status: number) => new Response(null, { status, headers: HEADERS });
  if (!enabled()) return fail(404);
  if (req.method !== "GET") return fail(405);
  const params = new URL(req.url).searchParams;
  if (params.get("v") !== "1") return fail(406);
  const rawProvider = params.get("provider");
  let provider: CapabilityGuideProvider | undefined;
  if (rawProvider !== null && rawProvider !== "") {
    if (!CAPABILITY_PROVIDERS.has(rawProvider as CapabilityGuideProvider)) return fail(400);
    provider = rawProvider as CapabilityGuideProvider;
  }
  const catalog = await readCatalog();
  if (!enabled()) return fail(404);
  const html = modelCapabilitiesHtml(catalog, { provider, en: params.get("lang") === "en" });
  return wrapReadOnlyHtml(html);
}

export interface ForkGuideInput {
  provider?: ForkGuideProvider;
  tier?: ForkGuideTier;
  codexForkEnabled?: boolean;
  hostLabel?: string;
}

function forkProviderLabel(provider: ForkGuideProvider | undefined): string {
  switch (provider) {
    case "codex": return "Codex";
    case "claude": return "Claude Code";
    case "pi": return "pi";
    default: return "";
  }
}

export function forkGuideHtml(input: ForkGuideInput, en: boolean): string {
  const label = forkProviderLabel(input.provider);
  const title = en
    ? (label ? `${esc(label)} Session Fork Guide` : "Session Fork Guide")
    : (label ? `${esc(label)} 会话分叉说明` : "会话分叉说明");
  const hostPrefix = input.hostLabel
    ? (en ? `Paired host: ${esc(input.hostLabel)}. ` : `配对主机：${esc(input.hostLabel)}。`)
    : "";
  const intro = en
    ? `${hostPrefix}Forking creates an independent session from the current chat history; directory grants, service tier, and parent state are verified on the paired host when submitted.`
    : `${hostPrefix}分叉基于当前会话历史创建独立新会话，目录授权、服务档位与原会话状态均由配对主机在提交时实时复核。`;

  const tierMeta = input.tier === "priority" || input.tier === "default"
    ? `<small>${en
      ? `Current parent session tier: ${esc(input.tier === "priority" ? "Fast (priority)" : "Standard (default)")}`
      : `当前原会话档位：${esc(input.tier === "priority" ? "Fast（priority）" : "标准（default）")}`}</small>`
    : "";
  const hostForkMeta = input.codexForkEnabled !== undefined
    ? `<small>${en
      ? `Host providers.codex.fork: ${input.codexForkEnabled ? "Enabled" : "Disabled"}`
      : `当前主机 providers.codex.fork：${input.codexForkEnabled ? "已开启" : "未开启"}`}</small>`
    : "";

  const sections = [
    `<section><h2>${en ? "Context Inheritance & Independent Execution" : "上下文继承与独立执行"}</h2><p>${en
      ? "The new session retains the full conversation history and waits for you to send a new message before starting its first turn. Forking never interrupts an active turn on the original session or takes over its input control."
      : "新会话完整保留当前对话历史，等待你发送新消息后才启动首轮，不打断原会话运行、不抢占原会话输入权，也不影响原会话的排队消息与待处理审批。"}</p></section>`,
    `<section><h2>${en ? "Shared Working Directory Warning" : "共用工作目录警示"}</h2><p>${en
      ? "A forked session shares the same working directory and Git branch as the original session, so editing the same file on both sides affects each other. Start a new task with an isolated worktree instead of forking in place when you need isolated code changes."
      : "分叉会话与原会话共用同一工作目录与分支，两边同时编辑同一文件会互相影响；若需隔离代码改动，应新建独立任务（worktree）而非同目录分叉。"}</p></section>`,
    `<section><h2>${en ? "Codex Service Tier (Fast / Standard) Inheritance" : "Codex 服务档位（Fast / 标准）继承规则"}</h2>${tierMeta}<p>${en
      ? "By default, a fork does not pin the parent tier and follows the default setting when the new session runs its first turn. Choosing to inherit explicitly passes inheritCodexServiceTier (priority or default) to /api/dev/fork; if the parent tier changed during confirmation (SESSION_FORK_TIER_CHANGED), the host rejects the request and asks you to refresh. Fast may use more quota."
      : "默认不强制绑定原会话档位（跟随新会话首轮时的默认设置）；显式选择沿用档位后会向 /api/dev/fork 传递 inheritCodexServiceTier（priority 或 default），若原会话档位在确认期间已变化（SESSION_FORK_TIER_CHANGED），主机将拒绝并提示刷新重试。Fast 可能增加用量。"}</p></section>`,
    `<section><h2>${en ? "When Forking Is Unavailable" : "不可分叉边界"}</h2>${hostForkMeta}<p>${en
      ? "Role and organization main sessions (role-main / org-main), workflow nodes, read-only sessions, drafts that have not completed a first turn, engines without native fork support (agy, codebuddy), or Codex sessions when providers.codex.fork is disabled on the host cannot be forked."
      : "角色与组织主会话（role-main / org-main）、工作流节点、只读会话、尚未完成首轮对话的草稿，以及不支持原生分叉的引擎（agy、codebuddy）或主机未开启 providers.codex.fork 时不可分叉。"}</p></section>`,
  ];

  return `${STYLE}<main><h1>${title}</h1><p>${intro}</p>${sections.join("")}</main>`;
}

export async function forkGuideResponse(
  req: Request,
  enabled: () => boolean,
  resolve?: () => Promise<Omit<ForkGuideInput, "provider" | "tier">> | Omit<ForkGuideInput, "provider" | "tier">,
): Promise<Response> {
  const fail = (status: number) => new Response(null, { status, headers: HEADERS });
  if (!enabled()) return fail(404);
  if (req.method !== "GET") return fail(405);
  const params = new URL(req.url).searchParams;
  if (params.get("v") !== "1") return fail(400);
  const rawProvider = params.get("provider");
  let provider: ForkGuideProvider | undefined;
  if (rawProvider !== null && rawProvider !== "") {
    if (!FORK_PROVIDERS.has(rawProvider as ForkGuideProvider)) return fail(400);
    provider = rawProvider as ForkGuideProvider;
  }
  const rawTier = params.get("tier");
  let tier: ForkGuideTier | undefined;
  if (rawTier !== null && rawTier !== "") {
    if (!FORK_TIERS.has(rawTier as ForkGuideTier)) return fail(400);
    tier = rawTier as ForkGuideTier;
  }
  const extra = resolve ? await resolve() : undefined;
  if (!enabled()) return fail(404);
  const html = forkGuideHtml({ ...extra, provider, tier }, params.get("lang") === "en");
  return wrapReadOnlyHtml(html);
}
