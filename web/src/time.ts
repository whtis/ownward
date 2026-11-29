// 所有时间格式化走这里。时区以 daemon 的 config.timezone 为准（/api/state 的 timezone 字段），
// 不用浏览器本地时区：手机/电脑在外地时，「今天」「几点」必须和 daemon 落盘的日报对得上。
// 纯逻辑，不碰 DOM（src/web-front.test.ts 直接测）。

export type TimeStyle = "datetime" | "date" | "time" | "short";

let zone: string | undefined;
let locale = "zh-CN";

/** state 到达后由 state.ts 调；非法时区名（Intl 不认）忽略，退回浏览器时区，不让整页渲染炸掉 */
export function configureTime(opts: { timeZone?: string | null; locale?: string }) {
  if (opts.locale) locale = opts.locale;
  if (opts.timeZone !== undefined) {
    const tz = opts.timeZone || undefined;
    if (tz) { try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); } catch { return; } }
    zone = tz;
  }
}

export function currentTimeZone(): string | undefined { return zone; }

const OPTIONS: Record<TimeStyle, Intl.DateTimeFormatOptions> = {
  datetime: { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false },
  date: { year: "numeric", month: "2-digit", day: "2-digit" },
  time: { hour: "2-digit", minute: "2-digit", hour12: false },
  short: { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false },
};

/** short = DESIGN §10 列表时间的「否则」档：`MM-DD HH:mm`，与 locale 无关（中英文一样；zh-CN 直接 format 会给「11/03 18:00」）。
 *  formatToParts 取各段自己拼；时区仍走 configureTime。hourCycle h23：有的引擎 hour12:false 会给 24:05 */
function shortOf(d: Date): string {
  const parts = new Intl.DateTimeFormat("en-US", { ...OPTIONS.short, hourCycle: "h23", timeZone: zone }).formatToParts(d);
  const v = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value || "";
  return `${v("month")}-${v("day")} ${v("hour")}:${v("minute")}`;
}

/** value：ISO 字符串 / 毫秒数 / Date。解析不出时返回空串，而不是「Invalid Date」 */
export function formatTime(value: string | number | Date | null | undefined, style: TimeStyle = "datetime"): string {
  if (value === null || value === undefined || value === "") return "";
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  if (style === "short") return shortOf(d);
  return new Intl.DateTimeFormat(locale, { ...OPTIONS[style], timeZone: zone }).format(d);
}

/** 文案模板（i18n.ts 的 t）。time.ts 不直接引 i18n：那边一加载就碰 document，纯逻辑测试跑不起来 */
export type Translate = (key: string, ...args: Array<string | number>) => string;
const zhTemplate: Translate = (key, ...args) => key.replace(/\{(\d+)\}/g, (m, i) => (args[Number(i)] !== undefined ? String(args[Number(i)]) : m));

/** 多久前（同旧 web 的 ageText：90 秒内按秒、90 分钟内按分、48 小时内按时，再往后按天）。时间差与时区无关 */
export function ageText(value: string | number | Date | null | undefined, now = Date.now(), tr: Translate = zhTemplate): string {
  if (value === null || value === undefined || value === "") return "";
  const ms = value instanceof Date ? value.getTime() : typeof value === "number" ? value : Date.parse(value);
  if (!Number.isFinite(ms)) return "";
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 90) return tr("{0}s 前", s);
  if (s < 5400) return tr("{0}m 前", Math.round(s / 60));
  if (s < 172800) return tr("{0}h 前", Math.round(s / 3600));
  return tr("{0}d 前", Math.round(s / 86400));
}

/** 用时：不到 1 分钟按秒，不到 1 小时按分，再往上「X 小时 Y 分」（过程入口、流水线段用） */
export function durationText(ms: number, tr: Translate = zhTemplate): string {
  if (!(ms >= 1000)) return "";
  const sec = Math.round(ms / 1000);
  if (sec < 60) return tr("{0} 秒", sec);
  if (sec < 3600) return tr("{0} 分钟", Math.round(sec / 60));
  return tr("{0} 小时 {1} 分", Math.floor(sec / 3600), Math.round((sec % 3600) / 60));
}
