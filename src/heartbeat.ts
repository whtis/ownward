// 心跳：定时收集上下文包（日历/GitHub/队列/最近通知），让 LLM 按 prompts/heartbeat.md 判断是否主动提醒。
// daemon 预先收集数据，codex 只做推理——这样 codex 保持 read-only 沙箱，不需要网络。
import { connectorEnabled } from "./connector-config.ts";
import { heartbeatGithubCommands, parseGithubNotifications } from "./github-notifications.ts";
import { readFileSync } from "fs";
import { join } from "path";
import { breaker } from "./heartbeat-breaker.ts";
import { llmJson } from "./llm.ts";
import { notify, recentNotifications } from "./notify.ts";
import { appendNotification } from "./obsidian.ts";
import { queueSize } from "./spool.ts";
import { ROOT, TZ, cfg, fmt, inQuietHours, loadState, log, run, saveState, workbenchUrl } from "./util.ts";

export async function runHeartbeat(): Promise<void> {
  if (!cfg.heartbeat?.enabled) return;
  // 熔断守卫放在最前：暂停期间连上下文包都不收集，更不新拉 provider 会话。
  // 上游组织停用 / 认证失效时，Heartbeat 曾每 10 分钟硬拉一次、连败 22 次堆无效 session。
  const startedAt = Date.now();
  const gate = breaker.gate("heartbeat", startedAt);
  if (gate !== "go") { log(`heartbeat: breaker ${gate}，本轮跳过`); return; }
  const st = loadState();
  st.lastHeartbeatAt = new Date().toISOString();
  saveState(st);
  if (inQuietHours()) { log("heartbeat: quiet hours, skip"); return; }

  const context = await gatherContext();
  const checklist = readFileSync(join(ROOT, "prompts", "heartbeat.md"), "utf8");

  const prompt = [
    "执行 Heartbeat 任务（规则见系统提示的决策规则）。",
    `当前时间：${fmt(new Date(), "datetime")}（${TZ}）`,
    "",
    "=== 检查清单 ===",
    checklist,
    "",
    "=== 上下文包 ===",
    context,
  ].join("\n");

  const res = await llmJson(prompt, {
    onFailure: (raw) => { breaker.noteFailure("heartbeat", raw); }, // 暂停通知由 daemon 统一按已落盘的 incident 发出
  });
  if (res === null) return;   // onFailure 已留痕；不写状态、不发提醒
  if (breaker.state().heartbeat?.resumeAfter) breaker.noteSuccess("heartbeat", startedAt);
  if (res?.message) {
    const todayUrl = workbenchUrl("/?tab=today");
    await notify(`💓 ${res.message}`, {
      source: "heartbeat",
      level: "act",
      route: "/?tab=today",
      link: todayUrl,
      actions: [{ text: "打开工作台", url: todayUrl, primary: true }],
    });
    appendNotification(res.message);   // 归档与推送解耦：被前台/冷却压住的提醒也要留在笔记里
  } else {
    log("heartbeat: OK, nothing to report");
  }
}

async function gatherContext(): Promise<string> {
  const parts: string[] = [];

  if (connectorEnabled(cfg, "lark")) {
    const agenda = await run(
      ["lark-cli", "calendar", "+agenda", "--as", "user", "--format", "json"],
      { timeoutMs: 30_000 },
    );
    parts.push(`## 今日日历\n${agenda.code === 0 ? agenda.stdout.slice(0, 4000) : "(获取失败)"}`);
  }

  const githubCommands = heartbeatGithubCommands(cfg);
  if (githubCommands.length) {
    try {
      const { isPrIgnored } = await import("./github-pr.ts"), all: any[] = [];
      for (const command of githubCommands) {
        const gh = await run(command, { timeoutMs: 30_000 });
        if (gh.code !== 0) throw new Error("GitHub notifications unavailable");
        all.push(...parseGithubNotifications(gh.stdout));
      }
      const threads = all.filter((t) => {
        const repo = t.repository?.full_name, num = String(t.subject?.url || "").match(/\/pulls\/(\d+)/)?.[1];
        return !(repo && num && isPrIgnored(repo, parseInt(num, 10)));
      }).map((t) => ({ reason: t.reason, repo: t.repository?.full_name, title: t.subject?.title, type: t.subject?.type }));
      parts.push(`## GitHub 未读通知\n${JSON.stringify(threads).slice(0, 3000)}`);
    } catch { parts.push("## GitHub 未读通知\n(获取失败)"); }
  }

  // 挂着的行动队列：心跳的催办依据（之前只有通知一次性提醒，搁置的事没人再吭声）
  const { todayActionView } = await import("./today/action-view.ts");
  const open = todayActionView(false).map((a) => ({
    id: a.id, kind: a.kind, title: a.title, state: a.state,
    挂了多久: `${Math.round((Date.now() - Date.parse(a.createdAt)) / 360_000) / 10}h`,
  }));
  parts.push(`## 待处理的行动（收件箱挂着的）\n${JSON.stringify(open).slice(0, 2500)}`);

  parts.push(`## 待 triage 队列\n${queueSize()} 个事件`);
  parts.push(`## 最近已发通知（去重用）\n${JSON.stringify(recentNotifications())}`);

  const { memoryPack } = await import("./memory.ts");
  const mem = memoryPack("heartbeat");
  if (mem) parts.push(mem);
  return parts.join("\n\n");
}
