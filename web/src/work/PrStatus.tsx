import { useNow } from "../calendar/store.ts";
import { t } from "../i18n.ts";
import { formatTime } from "../time.ts";
import type { PrTracking } from "../types.ts";
import { safeUrl } from "../conversation/md.ts";

const labels = {
  ci: "等 CI", review: "等评审", failed: "CI 未通过", passed: "CI 通过", changes: "评审要求修改",
  checking: "等待首次检查", untracked: "尚未跟踪", open: "跟踪中", closed: "PR 已关闭", merged: "PR 已合并",
};

export function prLabel(p: PrTracking, busy = false, now = Date.now()) {
  if (p.staleAt && now >= p.staleAt) return t("状态已过期");
  if (busy && p.state === "ci") return t("CI 进行中");
  if (busy && p.state === "review") return t("已请求评审");
  return t(labels[p.state]);
}

/** 展示订阅游标中的原始证据。查看记录只打开 GitHub，不运行订阅投递或审批流程。 */
export function PrStatus({ rows, prUrl, busy }: { rows?: PrTracking[]; prUrl?: string; busy?: boolean }) {
  const list = rows ?? [];
  const pr = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)(?:[/?#]|$)/i.exec(prUrl || "");
  const missing = pr && !list.some(p => p.repo.toLowerCase() === pr[1].toLowerCase() && p.number === pr[2]);
  if (!list.length && !missing) return null;
  return <Evidence rows={missing ? [...list, { repo: pr[1], number: pr[2], state: "untracked" }] : list} busy={busy} />;
}

function Evidence({ rows, busy }: { rows: PrTracking[]; busy?: boolean }) {
  const now = useNow();
  return <div class="nx-pr-tracking">
    {rows.map(p => {
      const root = "https://github.com/" + p.repo;
      const stale = !!p.staleAt && now >= p.staleAt;
      const run = p.runId && /^\d+$/.test(p.runId) ? p.runId : "";
      return <div key={p.repo + "#" + p.number} data-pr-status={stale ? "stale" : p.state}>
        <span>{prLabel(p, busy, now)}</span>
        <a href={safeUrl(root + "/pull/" + p.number)} title={t("查看 PR")} target="_blank" rel="noopener noreferrer">
          {p.repo}#{p.number}{stale && " · " + t("到 GitHub 刷新核对")} ↗
        </a>
        {p.check && <span>{p.check}</span>}
        {run && <a href={safeUrl(root + "/actions/runs/" + run)} target="_blank" rel="noopener noreferrer">{t("构建 #{0}", run)} ↗</a>}
        {p.checkedAt && <span title={formatTime(p.checkedAt)}>{t("{0} 已检查", formatTime(p.checkedAt, "short"))}</span>}
        {!busy && !stale && (p.state === "ci" || p.state === "review") && <span>{t("本会话自动更新状态")}</span>}
      </div>;
    })}
  </div>;
}
