import { computeNextRunAtMs } from "../shift/schedule.ts";
import { BossBlock, type Job, type Settings, type Rule } from "./types.ts";

export class InputError extends Error {}
export const timezone = "Asia/Shanghai";
export const localDay = (ms: number) => new Intl.DateTimeFormat("sv-SE", { timeZone: timezone }).format(ms);

export function nextTime(time: string, now: number) {
  const [h, m] = time.split(":").map(Number);
  return computeNextRunAtMs({ kind: "cron", expr: `${m} ${h} * * *`, tz: timezone }, now)!;
}

function value(input: unknown, max: number, allowEmpty = false) {
  if (typeof input !== "string" || (!allowEmpty && !input.trim()) || input.length > max || /[\x00-\x1f]/.test(input))
    throw new InputError("请检查筛选、招呼语和附件名称，不能包含控制字符");
  return input.trim();
}

function searchUrl(raw: unknown) {
  const invalid = new InputError("请使用 BOSS 网页职位搜索链接，保留 query 和 city，去除追踪参数");
  let url: URL;
  try { url = new URL(value(raw, 1500)); } catch { throw invalid; }
  const p = url.searchParams;
  if (url.origin !== "https://www.zhipin.com" || url.username || url.password || url.hash
    || url.pathname !== "/web/geek/jobs" || !p.get("query")?.trim() || !/^\d{9}$/.test(p.get("city") ?? "")) throw invalid;
  for (const [k, v] of p) {
    if (p.getAll(k).length !== 1) throw invalid;
    if (k === "query") { value(v, 80); continue; }
    if (!/^(city|salary|position|experience|degree|scale|stage|industry|jobType|district|business|partTime|payType)$/.test(k)
      || !/^\d+(,\d+)*$/.test(v)) throw invalid;
  }
  p.sort();
  return url.href;
}

function words(input: unknown, required: boolean) {
  if (!Array.isArray(input) || input.length > 20 || (required && !input.length)) throw new InputError("每组最多 20 个词，岗位关键词必填");
  return [...new Set(input.map(v => value(v, 50)))];
}

export function settings(input: Settings): Settings {
  if (!Array.isArray(input?.rules) || !input.rules.length || input.rules.length > 5)
    throw new InputError("请填写 1 至 5 组筛选规则");
  const rules = input.rules.map(r => {
    if (!Number.isFinite(r?.aboveK) || r.aboveK < 0 || r.aboveK > 999) throw new InputError("请检查月薪下限");
    return { url: searchUrl(r.url), city: value(r.city, 32), aboveK: r.aboveK,
      include: words(r.include, true), exclude: words(r.exclude, false) };
  });
  const { limit, applyAt, trackAt } = input;
  if (!Number.isInteger(limit) || limit < 1 || limit > 30) throw new InputError("每日上限为 1 至 30");
  if (applyAt === trackAt || ![applyAt, trackAt].every(t => typeof t === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(t)))
    throw new InputError("投递和跟踪需要两个不同的有效时间");
  const resume = value(input.resume, 160, true);
  if (/[\\/]/.test(resume)) throw new InputError("只填平台附件的完整名称，请勿输入本地路径");
  return { rules, limit, applyAt, trackAt, greeting: value(input.greeting, 300, true), resume };
}

export function matches(job: Job, rule: Rule) {
  const salary = /^(\d+(?:\.\d+)?)(?:[-–~](\d+(?:\.\d+)?))?K(?:·\d+薪)?$/i.exec(job.salary.replace(/\s/g, ""));
  const title = job.title.toLowerCase();
  return job.city === rule.city && rule.include.some(w => title.includes(w.toLowerCase()))
    && !rule.exclude.some(w => (title + " " + job.company.toLowerCase()).includes(w.toLowerCase()))
    && (rule.aboveK === 0 || (salary && Number(salary[1]) > rule.aboveK));
}

// 地址只认岗位主键，去掉跟踪串。网页和旁观记录都不能向台账注入任意链接。
export function cleanJob(row: Job): Job {
  const url = `https://www.zhipin.com/job_detail/${row.id}.html`;
  if (!/^[\w-]{6,128}$/.test(row.id) || row.url.split(/[?#]/)[0] !== url) throw new BossBlock("layout");
  return { id: row.id, url, title: value(row.title, 200), company: value(row.company, 180),
    salary: value(row.salary, 80, true), city: value(row.city, 50, true) };
}
