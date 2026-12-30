import { existsSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "../../../src/fs-durable.ts";
import { modeBitsClear } from "../../../src/posix-owner.ts";
import { withRunnerFileLock } from "../../../src/runner/durable-journal.ts";
import { cleanJob, settings } from "./policy.ts";
import type { Action, Dashboard, Entry, Job, Observation, PastContact } from "./types.ts";

export interface RecordRow extends Entry {
  // 只有本次规则自动发出且收到回执的招呼才产生附件授权。历史、手动沟通一律不补。
  attachment?: string;
  contacted?: boolean;
  uncertain?: Action;
  imported?: boolean;
}
export interface Ledger extends Omit<Dashboard, "preview" | "history" | "busy"> {
  revision: number;
  installation?: string;
  account?: string;
  entries: RecordRow[];
  quota?: { day: string; ids: string[] };
  running?: "apply" | "track";
}

export class LocalStore {
  readonly path: string;
  constructor(readonly dir: string) {
    this.path = join(dir, "ledger.json");
  }
  prepare() {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const info = lstatSync(this.dir);
    if (!info.isDirectory() || !modeBitsClear(info, 0o077)) throw new Error("private directory unavailable");
  }
  read(): Ledger | undefined {
    if (!existsSync(this.path)) return;
    this.prepare();
    const file = lstatSync(this.path);
    if (!file.isFile() || !modeBitsClear(file, 0o077)) throw new Error("private file unavailable");
    const data: Ledger = JSON.parse(readFileSync(this.path, "utf8"));
    if (!Number.isSafeInteger(data.revision) || !Array.isArray(data.entries) || typeof data.enabled !== "boolean"
      || (data.enabled && (!data.account || !data.settings || !data.nextApply || !data.nextTrack)))
      throw new Error("bad ledger");
    if (data.settings) data.settings = settings(data.settings);
    const ids = new Set<string>();
    for (const entry of data.entries) {
      if (ids.has(entry.id) || !Array.isArray(entry.events)) throw new Error("bad entry");
      Object.assign(entry, cleanJob(entry));
      ids.add(entry.id);
    }
    return data;
  }
  write(data: Ledger) {
    this.prepare();
    withRunnerFileLock(join(this.dir, "writer"), recheck => {
      const revision = existsSync(this.path) ? JSON.parse(readFileSync(this.path, "utf8")).revision : 0;
      if (revision !== data.revision) throw new Error("ledger changed");
      recheck();
      writeFileAtomic(this.path, JSON.stringify({ ...data, revision: revision + 1 }), { mode: 0o600 });
      data.revision++;
    }, 250);
  }
}

export function event(row: RecordRow, at: number, label: string, text?: string, version?: string) {
  row.events.push({ at, label, ...(text ? { text } : {}), ...(version ? { version } : {}) });
}
export function add(data: Ledger, job: Job, at: number, status: Entry["status"], label: string): RecordRow {
  const row: RecordRow = { ...cleanJob(job), at, status, resume: "unknown", events: [] };
  event(row, at, label);
  data.entries.push(row);
  return row;
}

export function importContacts(data: Ledger, past: PastContact[]) {
  for (const item of past) {
    const row = data.entries.find(r => r.id === item.id) ?? add(data, item, item.at, item.status, "从旁观记录导入");
    if (row.imported && (item.status === "failed" || row.contacted)) continue;
    row.at = Math.min(row.at, item.at);
    row.imported = true;
    row.retryable = false;
    row.attachment = undefined;
    if (item.status === "greeted") {
      row.contacted = true;
      if (row.uncertain === "greet") row.uncertain = undefined;
      if (!["read", "replied"].includes(row.status)) row.status = "greeted";
      if (!row.uncertain) row.reason = undefined;
      event(row, item.at, "旁观记录证实招呼已发出");
      item.texts.forEach((text, i) => event(row, item.textAts?.[i] ?? item.at, "旁观记录中的已发文字", text));
    } else if (!row.contacted) {
      row.status = "failed";
      row.reason = item.reason || "旁观记录显示未发送";
      event(row, item.at, row.reason);
    }
    row.events.sort((a, b) => a.at - b.at);
  }
}

// 只接受当前职位的正面证据。未显示回复、旧会话不可见等均不能撤销历史上的成功动作。
export function observe(row: RecordRow, obs: Observation, at: number) {
  row.checkedAt = at;
  const before = row.status;
  if (obs.contact === "contacted" || obs.resume === "sent" || obs.replied || obs.read) {
    row.contacted = true;
    row.retryable = false;
    if (row.uncertain === "greet") row.uncertain = undefined;
    if (obs.greeting && !row.events.some(e => e.text === obs.greeting)) event(row, at, "平台显示已发文字", obs.greeting);
    if (obs.replied) row.status = "replied";
    else if (row.status !== "replied" && obs.read) row.status = "read";
    else if (!["replied", "read", "greeted"].includes(row.status)) row.status = obs.greeting ? "greeted" : "contacted";
    if (before !== row.status) {
      event(row, at, { replied: "收到对方回复", read: "对方已读", greeted: "招呼已发出", contacted: "已有沟通，不再打招呼" }[row.status]);
    }
    if (row.resume !== "sent" && row.resume !== "requested" && obs.resume !== row.resume) {
      row.resume = obs.resume;
      event(row, at, {
        sent: "平台确认附件简历已发送", ready: "平台允许选择附件", locked: "附件入口尚未开放",
        requested: "已申请发送附件，待对方同意", unknown: "本次未能核实附件状态",
      }[obs.resume], undefined, obs.version);
    } else if (row.resume === "requested" && obs.resume === "sent") {
      row.resume = "sent";
      event(row, at, "平台确认附件简历已发送", undefined, obs.version);
    }
    if (row.resume === "sent" || row.resume === "requested") {
      if (obs.version) row.version = obs.version;
      row.attachment = row.uncertain = undefined;
    }
    if (!row.uncertain) {
      if (obs.reason && row.reason !== obs.reason) event(row, at, obs.reason);
      row.reason = obs.reason;
    }
  } else if (obs.contact === "unknown" || row.contacted) {
    const reason = obs.reason || "无法确认当前职位的沟通状态";
    if (!row.contacted) row.status = "unknown";
    if (row.reason !== reason) event(row, at, reason);
    row.reason = reason;
  }
}
