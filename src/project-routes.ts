// 项目口径（vault.projectRoutes）：哪类工作归哪个项目、对外叫什么。
// 收割按「会话触达了哪个仓库」定项目——业务从一个仓库拆到另一个（巡检从 voice-bot 拆到巡检平台）之后，
// 在家目录开的会话去旧仓库里读了几次数据，条目就还挂在旧项目下，日报 / 晨会照抄条目标题，口径一直是旧的。
// 业务口径放 config.json（本机覆盖层），代码里只有通用逻辑，不写死任何项目名。
import type { Scope } from "./paths.ts";
import { cfg } from "./util.ts";

export interface ProjectRoute {
  /** 项目 slug（vault projects/<slug>/ 的目录名），只认小写 slug */
  project: string;
  /** 日报 / 晨会里对外的叫法，比如「巡检平台」；空 = 用 slug */
  label: string;
  /** 哪些工作算这个项目：给模型判归属用的一两句话 */
  about: string;
  /** 只在这个 scope 生效（分流开着时才有意义）；空 = 不限 */
  scope: Scope;
}

const SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** 配置是外部输入：形状不对、slug 不合法、没写 about 的条目一律丢掉，同一 project 只留第一条 */
export function normalizeRoutes(raw: unknown): ProjectRoute[] {
  if (!Array.isArray(raw)) return [];
  const out: ProjectRoute[] = [];
  for (const x of raw) {
    if (!x || typeof x !== "object") continue;
    const o = x as Record<string, unknown>;
    const project = String(o.project ?? "").trim().toLowerCase();
    const about = String(o.about ?? "").trim().replace(/\s+/g, " ").slice(0, 400);
    if (!SLUG_RE.test(project) || !about || out.some((r) => r.project === project)) continue;
    const scope = o.scope === "work" || o.scope === "private" ? o.scope : "";
    out.push({ project, label: String(o.label ?? "").trim().slice(0, 40) || project, about, scope });
  }
  return out;
}

/** 某个 scope 下可用的口径。scope 为空（不分流）时全部可用 */
export function routesFor(routes: ProjectRoute[], scope: Scope): ProjectRoute[] {
  return routes.filter((r) => !scope || !r.scope || r.scope === scope);
}

/** 收割提示词的追加段：让模型在已有 JSON 里多给一个 project 字段。没有口径时不追加（输出格式不变） */
export function captureRouteLines(routes: ProjectRoute[]): string[] {
  if (!routes.length) return [];
  return [
    "",
    "另外判断这次工作属于哪个项目，在 JSON 里多给一个字段 \"project\"：",
    "只能填下面列出的 id 之一；都不像、或者拿不准就填空字符串。按做的是什么事判断，不按碰了哪个仓库或目录判断。",
    ...routes.map((r) => `- ${r.project}（${r.label}）：${r.about}`),
  ];
}

/** 校验模型回的 project：只能落在候选里，别的（编的、大小写、空）一律当没判 */
export function pickRoute(answer: unknown, routes: ProjectRoute[]): ProjectRoute | null {
  const id = String(answer ?? "").trim().toLowerCase();
  return id ? routes.find((r) => r.project === id) ?? null : null;
}

/** 日报 / 晨会写稿的项目口径段。没有口径时返回空串（提示词不变） */
export function routesGuide(routes: ProjectRoute[]): string {
  if (!routes.length) return "";
  return [
    "=== 项目口径（归属和叫法以这里为准）===",
    "素材条目标题里的项目名是按会话碰过的仓库自动判的，可能是旧口径。写到下面这些工作时，按这里归项目、用这里的名称；",
    "同一件事别再按旧仓库名写，也不要因此改动事情本身的内容。",
    ...routes.map((r) => `- ${r.label}（${r.project}）：${r.about}`),
  ].join("\n");
}

/** 生产入口：读 config 的 vault.projectRoutes，按 scope 筛 */
export function configuredRoutes(scope: Scope): ProjectRoute[] {
  return routesFor(normalizeRoutes(cfg.vault?.projectRoutes), scope);
}
