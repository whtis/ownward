#!/usr/bin/env bun
// 将 V3 遗留的 role-automations.json 一次性收口迁移到 V4 统一 Shift（data/shifts.json）。
// 默认 --dry-run 只预览不写入；传 --apply 才原子写入 data/shifts.json（默认 enabled: false 供逐条试跑验收）。
import { existsSync, mkdirSync, readFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import { computeNextRunAtMs, validateSchedule } from "../src/shift/schedule.ts";
import { loadShifts, saveShifts } from "../src/shift/store.ts";
import type { ShiftJob, ShiftSchedule } from "../src/shift/types.ts";
import { DATA } from "../src/util.ts";

export interface LegacyRoleAutomation {
  id: string;
  name: string;
  roleId?: string;
  scope?: string;
  instruction: string;
  model?: string;
  schedule:
    | { kind: "weekly"; days: number[]; time: string; timezone?: string }
    | { kind: "interval"; minutes: number }
    | { kind: "once"; at: string }
    | { kind: "calendar"; instants: string[]; timezone?: string };
  enabled?: boolean;
  updatedAt?: string;
}

export function legacyScheduleToShift(s: LegacyRoleAutomation["schedule"]): ShiftSchedule {
  if (s.kind === "once") {
    return validateSchedule({ kind: "at", at: s.at });
  }
  if (s.kind === "interval") {
    return validateSchedule({ kind: "every", everyMs: Math.max(1, Math.round(Number(s.minutes) || 30)) * 60_000 });
  }
  if (s.kind === "calendar") {
    return validateSchedule({
      kind: "dates",
      dates: Array.isArray(s.instants) ? s.instants : [],
      tz: s.timezone || "Asia/Shanghai",
    });
  }
  // weekly -> standard 5-field cron
  const [hhRaw, mmRaw] = String(s.time || "09:00").split(":");
  const hh = Number(hhRaw);
  const mm = Number(mmRaw);
  if (!Number.isInteger(hh) || hh < 0 || hh > 23 || !Number.isInteger(mm) || mm < 0 || mm > 59) {
    throw new Error(`非法时间格式：${s.time}`);
  }
  const days = [...new Set((Array.isArray(s.days) ? s.days : []).map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort((a, b) => a - b);
  let dow = "*";
  if (days.length > 0 && days.length < 7) {
    if (days.length === 5 && days[0] === 1 && days[4] === 5) dow = "1-5";
    else dow = days.join(",");
  }
  return validateSchedule({
    kind: "cron",
    expr: `${mm} ${hh} * * ${dow}`,
    tz: s.timezone || "Asia/Shanghai",
  });
}

/** 清理 V3 遗留的 read_automation_context 兼容要求，统一改为读取 V4 原生 <ownward-shift-fire> 信封元数据。 */
export function normalizeLegacyPromptForV4(instruction: string): string {
  const header = [
    "【V4 Shift 执行约定】",
    "本任务已统一迁移至 Ownward V4 Shift 调度器；触发来源（trigger=scheduled|manual）、计划时间（scheduledFor）与下一次计划（nextScheduledFor）均由上方 `<ownward-shift-fire>` 信封原生提供，不再调用已下线的 `read_automation_context` 工具。",
    "manual 触发仅做只读或隔离试跑，禁止正式写入或外发；scheduled 触发按下方既有授权范围执行。",
  ].join("\n");

  const cleaned = String(instruction || "")
    .replaceAll("首先read_automation_context取得真实triggerSource、scheduledFor、runId、sessionId（用于协议run_id/thread_id），将凭证写本轮独立目录；不得用旧平台run或模型自填值替代。", "直接以 `<ownward-shift-fire>` 信封中的 trigger / scheduledFor 为准（不再调用旧 `read_automation_context`）。")
    .replaceAll("每轮先取得原生read_automation_context，再按真实scheduledFor及protocol运行report_state.py context", "每轮从 `<ownward-shift-fire>` 信封取得真实 trigger 与 scheduledFor，再按 protocol 运行 report_state.py context")
    .replaceAll("正式运行用read_automation_context.nextScheduledFor核查；若空则报告待续排，不创建/修改自动化。", "正式运行核查 `<ownward-shift-fire>` 的 nextScheduledFor；若空则报告待续排，不创建/修改定时任务。")
    .replaceAll("日期以read_automation_context返回的真实scheduledFor按Asia/Shanghai换算；context.run_id=runId、thread_id=sessionId，并保留原scheduledFor。", "日期以 `<ownward-shift-fire>` 的 scheduledFor 按 Asia/Shanghai 换算。")
    .replaceAll("原生凭证取read_automation_context，context.run_id=runId、thread_id=sessionId、scheduledFor保留原定时间。", "时间与触发来源取 `<ownward-shift-fire>` 信封。")
    .replaceAll("先调用 read_automation_context，按实际返回核对 ruleId=", "直接以 `<ownward-shift-fire>` 信封核对 id=")
    .trim();

  return `${header}\n\n${cleaned}`;
}

export function inferDirForLegacyRule(rule: LegacyRoleAutomation, home = homedir()): string | undefined {
  const text = rule.instruction || "";
  const repoMatch = /在\s+(\/[^\s]+)\s+本地Git/.exec(text);
  if (repoMatch?.[1]) return repoMatch[1];
  const rootMatch = /固定执行根(\/[^\s。，；,;]+)/.exec(text);
  if (rootMatch?.[1]) return rootMatch[1];
  const protocolDirMatch = /(\/[^\s。，；,;]+)\/protocols\/[^\s。，；,;]+\.md/i.exec(text);
  if (protocolDirMatch?.[1]) return protocolDirMatch[1];
  const protocolFileMatch = /(\/[^\s。，；,;]+)\/PROTOCOL\.md/.exec(text);
  if (protocolFileMatch?.[1]) return protocolFileMatch[1];
  if (rule.roleId && /^memory-curator(?:-[a-z0-9_-]+)?$/i.test(rule.roleId)) {
    return join(home, ".ownward", "workspaces", "shifts", rule.roleId);
  }
  return undefined;
}

export interface MigrationPlan {
  existingCount: number;
  legacyCount: number;
  toAdd: ShiftJob[];
  skippedIds: string[];
  notes: string[];
}

export function planLegacyShiftMigration(opts: {
  dataRoot?: string;
  enable?: boolean;
  nowMs?: number;
  home?: string;
} = {}): MigrationPlan {
  const dataRoot = opts.dataRoot ?? DATA;
  const nowMs = opts.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const enable = Boolean(opts.enable);

  const existing = loadShifts(dataRoot);
  const existingIds = new Set(existing.map((j) => j.id));
  const legacyFile = join(dataRoot, "role-automations.json");
  if (!existsSync(legacyFile)) {
    return { existingCount: existing.length, legacyCount: 0, toAdd: [], skippedIds: [], notes: [`未找到 ${legacyFile}`] };
  }

  const raw = JSON.parse(readFileSync(legacyFile, "utf8")) as LegacyRoleAutomation[];
  const legacyList = Array.isArray(raw) ? raw : [];
  const toAdd: ShiftJob[] = [];
  const skippedIds: string[] = [];
  const notes: string[] = [];

  for (const rule of legacyList) {
    if (!rule?.id || !rule.name) continue;
    if (existingIds.has(rule.id)) {
      skippedIds.push(rule.id);
      continue;
    }
    const schedule = legacyScheduleToShift(rule.schedule);
    const dir = inferDirForLegacyRule(rule, opts.home);
    const job: ShiftJob = {
      id: rule.id,
      name: rule.name,
      enabled: enable,
      schedule,
      prompt: normalizeLegacyPromptForV4(rule.instruction),
      ...(rule.roleId ? { roleId: rule.roleId } : {}),
      ...(dir ? { dir } : {}),
      // 统一留空 engine / model / effort，自动继承 V4 当前活跃引擎（或角色自身设置）
      sessionTarget: "isolated",
      delivery: "silent",
      state: {
        nextRunAtMs: enable ? computeNextRunAtMs(schedule, nowMs) : null,
        consecutiveErrors: 0,
      },
      recentRuns: [],
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    toAdd.push(job);
    if (dir && existsSync(join(dir, "ownward_context.py"))) {
      try {
        const py = readFileSync(join(dir, "ownward_context.py"), "utf8");
        if (py.includes("read_automation_context")) {
          notes.push(`${rule.id} 工作目录下的外部脚本 ${join(dir, "ownward_context.py")} 仍调用已下线的 read_automation_context，正式启用前需同步更新该脚本。`);
        }
      } catch { /* ignore unreadable external script */ }
    }
  }

  return {
    existingCount: existing.length,
    legacyCount: legacyList.length,
    toAdd,
    skippedIds,
    notes,
  };
}

export function applyLegacyShiftMigration(opts: {
  dataRoot?: string;
  enable?: boolean;
  nowMs?: number;
  home?: string;
} = {}): MigrationPlan {
  const dataRoot = opts.dataRoot ?? DATA;
  const plan = planLegacyShiftMigration(opts);
  if (plan.toAdd.length === 0) return plan;

  for (const job of plan.toAdd) {
    if (job.dir && job.dir.includes(`${join(".ownward", "workspaces", "shifts")}`)) {
      mkdirSync(job.dir, { recursive: true });
    }
  }

  const existing = loadShifts(dataRoot);
  saveShifts([...existing, ...plan.toAdd], dataRoot);
  return plan;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const apply = args.includes("--apply");
  const enable = args.includes("--enable");
  const rootFlagIdx = args.indexOf("--data-root");
  const dataRoot = rootFlagIdx >= 0 && args[rootFlagIdx + 1] ? args[rootFlagIdx + 1]! : DATA;

  const plan = apply
    ? applyLegacyShiftMigration({ dataRoot, enable })
    : planLegacyShiftMigration({ dataRoot, enable });

  console.log(`Mode: ${apply ? "APPLY" : "DRY-RUN"} | dataRoot: ${dataRoot}`);
  console.log(`Existing shifts: ${plan.existingCount} | Legacy rules: ${plan.legacyCount} | To migrate: ${plan.toAdd.length} | Skipped (already present): ${plan.skippedIds.length}`);
  for (const j of plan.toAdd) {
    const sched = j.schedule.kind === "cron"
      ? `cron(${j.schedule.expr}, ${j.schedule.tz})`
      : j.schedule.kind === "dates"
      ? `dates(${j.schedule.dates.length} instants, next=${computeNextRunAtMs(j.schedule) ? new Date(computeNextRunAtMs(j.schedule)!).toISOString() : "none"})`
      : JSON.stringify(j.schedule);
    console.log(`  + [${j.id}] ${j.name} | role=${j.roleId || "none"} | dir=${j.dir || "-"} | ${sched} | enabled=${j.enabled}`);
  }
  for (const note of plan.notes) {
    console.log(`  ! NOTE: ${note}`);
  }
}
