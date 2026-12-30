// 仅本机控制页可见的 DTO。不得投影到通用任务、Shift prompt、通知或 SSE。
export interface Job {
  id: string;
  title: string;
  company: string;
  url: string;
  city: string;
  salary: string;
}
export interface PastContact extends Job {
  at: number;
  status: "greeted" | "failed";
  texts: string[];
  textAts?: number[];
  reason?: string;
}

export interface Rule {
  url: string;
  city: string;
  aboveK: number;
  include: string[];
  exclude: string[];
}
export interface Settings {
  rules: Rule[];
  limit: number;
  applyAt: string;
  trackAt: string;
  greeting: string; // 空字符串表示本人明确授权采用 BOSS 当前招呼语
  resume: string;   // 空字符串表示不发送附件
}
export type Status = "baseline" | "pending" | "skipped" | "unknown" | "failed" | "contacted" | "greeted" | "read" | "replied";
export type Resume = "sent" | "ready" | "locked" | "unknown" | "requested";
export interface Entry extends Job {
  status: Status;
  resume: Resume;
  version?: string;
  reason?: string;
  at: number;
  checkedAt?: number;
  events: { at: number; label: string; text?: string; version?: string }[];
  retryable?: boolean;
  stopped?: boolean;
}
export interface Dashboard {
  enabled: boolean;
  timezone: string;
  settings?: Settings;
  entries: Entry[];
  problem?: string;
  busy?: boolean;
  nextApply?: number;
  nextTrack?: number;
  lastApply?: number;
  lastTrack?: number;
  preview?: { token: string; jobs: Job[]; total: number; sample?: Observation };
  history?: { token: string; rows: PastContact[] };
}
export interface Observation {
  contact: "new" | "contacted" | "unknown";
  greeting?: string;
  read?: boolean;
  replied?: boolean;
  resume: Resume;
  version?: string;
  reason?: string;
  failed?: boolean;
}
export type Action = "greet" | "resume";
export interface BossBrowser {
  login(): Promise<void>;
  account(): Promise<string>;
  search(url: string): Promise<{ account: string; jobs: Job[] }>;
  inspect(job: Job, account: string, previewGreeting?: string): Promise<Observation>;
  send(job: Job, account: string, action: Action, content: string, guard: (commit?: boolean) => void): Promise<Observation>;
  close(): void;
}
export class BossBlock extends Error {
  constructor(readonly code: "login" | "challenge" | "limit" | "browser" | "layout" | "account" | "content") {
    super({
      login: "请在本机 Chrome 专窗登录 BOSS 直聘",
      challenge: "BOSS 要求验证，请在专窗中手动完成",
      limit: "平台限制操作频率，请稍后再试",
      browser: "无法连接本机 Chrome 专窗，请检查 Chrome 后重试",
      layout: "无法确认页面或账号状态，请检查 BOSS 页面",
      account: "BOSS 账号与启用时不一致，请切回原账号",
      content: "无法在发送前确认招呼语或简历版本，请核对平台设置",
    }[code]);
  }
}
