import type { Entry, Job, Resume, Rule, Settings, Status } from "../../../src/boss/types.ts";

export const contactStatus = {
  baseline: "仅作去重", pending: "待投递", skipped: "已跳过", unknown: "待核实", failed: "失败",
  contacted: "已沟通", greeted: "已打招呼", read: "对方已读", replied: "对方已回复",
} satisfies Record<Status, string>;

export const resumeStatus = {
  sent: "简历已发送", ready: "可发简历", locked: "暂不可发简历", unknown: "简历状态未知", requested: "已请求发送简历",
} satisfies Record<Resume, string>;

// 链接只回到岗位原页。不把追踪参数、临时令牌或来自旁观文本的任意链接带进工作台。
export function jobLink(job: Job): string | undefined {
  const url = `https://www.zhipin.com/job_detail/${job.id}.html`;
  return /^[a-zA-Z0-9_-]+$/.test(job.id) && url === job.url ? url : undefined;
}

export function filterEntries(rows: Entry[], search: string, contact: string, resume: string) {
  const words = search.trim().toLowerCase().split(/\s+/);
  return rows.filter(e => {
    if (contact === "tracked" ? e.status === "baseline" : contact && contact !== e.status) return false;
    if (resume && resume !== e.resume) return false;
    const hay = [e.title, e.company, e.city].join("\n").toLowerCase();
    return words.every(w => hay.includes(w));
  }).sort((a, b) => (b.events.at(-1)?.at ?? b.at) - (a.events.at(-1)?.at ?? a.at));
}

export interface RuleDraft extends Omit<Rule, "include" | "exclude" | "aboveK"> {
  include: string;
  exclude: string;
  aboveK: string;
}
export const blankRule = (): RuleDraft => ({ url: "", city: "", include: "", exclude: "", aboveK: "0" });

export function draftOf(settings?: Settings) {
  return {
    rules: settings?.rules.map(r => ({ ...r, aboveK: String(r.aboveK), include: r.include.join("，"), exclude: r.exclude.join("，") })) ?? [blankRule()],
    limit: String(settings?.limit ?? 1),
    applyAt: settings?.applyAt ?? "09:00",
    trackAt: settings?.trackAt ?? "18:00",
    greeting: settings?.greeting ?? "",
    exact: !!settings?.greeting,
    resume: settings?.resume ?? "",
    attach: !!settings?.resume,
  };
}
export type Draft = ReturnType<typeof draftOf>;

const terms = (text: string) => [...new Set(text.split(/[,，、\n]/).map(s => s.trim()).filter(Boolean))];

// 严格匹配模式留空不能降级成授权任意平台招呼语。
export function settingsOf(draft: Draft): Settings | undefined {
  if ((draft.exact && !draft.greeting.trim()) || (draft.attach && !draft.resume.trim())) return;
  if (!draft.limit || !draft.applyAt || !draft.trackAt || draft.applyAt === draft.trackAt) return;
  const rules = draft.rules.map(r => ({
    url: r.url.trim(), city: r.city.trim(), aboveK: Number(r.aboveK),
    include: terms(r.include), exclude: terms(r.exclude),
  }));
  if (rules.some((r, i) => !r.url || !r.city || !r.include.length || !draft.rules[i].aboveK.trim())) return;
  return {
    rules, limit: Number(draft.limit), applyAt: draft.applyAt, trackAt: draft.trackAt,
    greeting: draft.exact ? draft.greeting.trim() : "", resume: draft.attach ? draft.resume.trim() : "",
  };
}

export function shanghaiDay(ms: number) {
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(ms);
}
