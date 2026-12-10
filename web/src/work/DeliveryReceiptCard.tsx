// 会话内交付 / 拍板回执卡（纯展示投影，不进模型上下文；遵循 web/DESIGN.md 纸墨 / 石墨克制规范）。
// 一眼回答两个问题：① 我在请求坞点了什么、什么时候点的；② 现在跑到哪一步 / 最终到底有没有上线（分支、SHA、推送/生产、PR、失败阶段）。
import { safeUrl } from "../conversation/md.ts";
import type { SessionReceipt, SessionReceiptStatus } from "../conversation/fold.ts";
import { t } from "../i18n.ts";
import { formatTime } from "../time.ts";

export type ReceiptTone = "run" | "ok" | "bad" | "muted";

export function isActiveReceiptStatus(status?: string): boolean {
  return status === "running" || status === "waiting_idle";
}

export function receiptToneOf(status: SessionReceiptStatus): ReceiptTone {
  if (status === "running" || status === "waiting_idle") return "run";
  if (status === "shipped" || status === "staged" || status === "pr_opened" || status === "pushed") return "ok";
  if (status === "failed") return "bad";
  return "muted";
}

export function receiptStatusLabel(r: Pick<SessionReceipt, "status" | "kind">): string {
  switch (r.status) {
    case "running": return t("交付执行中");
    case "waiting_idle": return t("等待 Runner 空闲升级生产");
    case "shipped": return t("已上线生产");
    case "staged": return t("已放预发布");
    case "pr_opened": return t("已开 PR");
    case "pushed": return t("已推送分支");
    case "skipped": return t("已暂不发布");
    case "shelved": return r.kind === "delivery" ? t("已暂不交付") : t("已搁置");
    case "decided": return t("已拍板");
    case "failed": return t("交付失败");
  }
}

export function receiptViaLabel(via?: string): string {
  if (via === "web") return "Web";
  if (via === "mobile") return t("手机");
  if (via === "lark") return t("飞书");
  return "";
}

export function receiptTimeRange(actedAt?: string, endedAt?: string): string {
  const start = formatTime(actedAt, "short");
  if (!start) return "";
  if (!endedAt) return start;
  const endShort = formatTime(endedAt, "short");
  if (!endShort || endShort === start) return start;
  const startDay = start.slice(0, 5);
  const endDay = endShort.slice(0, 5);
  return startDay === endDay ? `${start} → ${endShort.slice(6)}` : `${start} → ${endShort}`;
}

export function prLinkLabel(url: string): string {
  const m = /\/(?:pull|merge_requests)\/(\d+)\b/i.exec(url);
  return m ? `PR #${m[1]}` : t("打开 PR");
}

function previewHostLabel(url: string): string {
  try {
    const u = new URL(url);
    return u.host || url;
  } catch {
    return url;
  }
}

function StatusGlyph({ status }: { status: SessionReceiptStatus }) {
  if (status === "running") return <span class="nx-receipt-dot" data-pulse="true" aria-hidden="true" />;
  if (status === "waiting_idle") return <span class="nx-receipt-dot" aria-hidden="true" />;
  if (status === "shipped" || status === "staged" || status === "pr_opened" || status === "pushed" || status === "decided") {
    return (
      <svg class="nx-receipt-ic" viewBox="0 0 20 20" aria-hidden="true">
        <path d="m4.5 10.5 3.8 3.8 7.4-8.4" />
      </svg>
    );
  }
  if (status === "failed") {
    return (
      <svg class="nx-receipt-ic" viewBox="0 0 20 20" aria-hidden="true">
        <path d="M5.5 5.5 14.5 14.5M14.5 5.5 5.5 14.5" />
      </svg>
    );
  }
  return (
    <svg class="nx-receipt-ic" viewBox="0 0 20 20" aria-hidden="true">
      <circle cx="10" cy="10" r="6.5" />
      <path d="M7 10h6" />
    </svg>
  );
}

export function DeliveryReceiptCard({
  receipt,
  fallbackText,
  ts,
}: {
  receipt?: SessionReceipt;
  fallbackText?: string;
  ts?: string;
}) {
  if (!receipt) {
    return (
      <div class="nx-receipt" data-tone="muted" data-status="decided" role="status">
        <div class="nx-receipt-head">
          <span class="nx-receipt-st">{t("交付回执")}</span>
          {ts && <span class="nx-receipt-when mono">{formatTime(ts, "short")}</span>}
        </div>
        {fallbackText && <div class="nx-receipt-phase">{fallbackText}</div>}
      </div>
    );
  }

  const tone = receiptToneOf(receipt.status);
  const statusText = receiptStatusLabel(receipt);
  const localizedChoice = receipt.choiceLabel ? t(receipt.choiceLabel) : "";
  const showChoice = Boolean(localizedChoice) && !(
    (receipt.status === "skipped" && receipt.choiceLabel === "暂不发布")
    || (receipt.status === "shelved" && (receipt.choiceLabel === "暂不交付" || receipt.choiceLabel === "搁置"))
  );
  const via = receiptViaLabel(receipt.via);
  const when = receiptTimeRange(receipt.actedAt || ts, receipt.endedAt);
  const metaRight = [via, when].filter(Boolean).join(" · ");

  const branchFlow = receipt.branch && receipt.targetBranch && receipt.targetBranch !== receipt.branch
    ? `${receipt.branch} → ${receipt.targetBranch}`
    : (receipt.branch || receipt.targetBranch || "");
  const prHref = receipt.prUrl ? safeUrl(receipt.prUrl) : "";
  const previewHref = receipt.previewUrl ? safeUrl(receipt.previewUrl) : "";

  const facts: string[] = [];
  if (receipt.kind === "signoff" && receipt.title) {
    facts.push(receipt.title);
  }
  if (receipt.pushed === true) {
    facts.push(receipt.targetBranch === "master" ? t("已推送 origin/master") : t("已推送远端"));
  } else if (receipt.pushed === false && receipt.targetBranch === "master") {
    facts.push(t("仅本地合入"));
  }
  if (receipt.status === "shipped" && receipt.deployed !== false) {
    facts.push(t("生产服务已升级"));
  } else if (receipt.status === "staged") {
    facts.push(t("未合入主干（仅预发布）"));
  } else if (receipt.status === "failed" && receipt.targetBranch === "master" && receipt.deployed === false) {
    facts.push(t("尚未升级生产"));
  } else if (receipt.status === "skipped" || (receipt.status === "shelved" && receipt.kind === "delivery")) {
    facts.push(t("分支与工作区保留"));
  } else if (receipt.status === "decided" && receipt.kind === "delivery" && receipt.summary) {
    facts.push(receipt.summary);
  }

  const hasFactRow = Boolean(branchFlow || receipt.commitSha || facts.length || prHref || previewHref);

  return (
    <article
      class="nx-receipt"
      data-kind={receipt.kind}
      data-status={receipt.status}
      data-tone={tone}
      aria-label={t("交付回执：{0}", statusText)}
    >
      <div class="nx-receipt-head">
        <div class="nx-receipt-main">
          <span class="nx-receipt-st">
            <StatusGlyph status={receipt.status} />
            <span>{statusText}</span>
          </span>
          {showChoice && <span class="nx-receipt-choice">{t("点选「{0}」", localizedChoice)}</span>}
        </div>
        {metaRight && <span class="nx-receipt-when mono">{metaRight}</span>}
      </div>

      {hasFactRow && (
        <div class="nx-receipt-facts">
          {branchFlow && <code class="nx-receipt-code">{branchFlow}</code>}
          {receipt.commitSha && <code class="nx-receipt-code">{receipt.commitSha}</code>}
          {facts.map((fact, idx) => (
            <span class="nx-receipt-fact" key={idx}>{fact}</span>
          ))}
          {prHref && (
            <a class="nx-receipt-link" href={safeUrl(prHref)} target="_blank" rel="noopener">
              {prLinkLabel(prHref)} ↗
            </a>
          )}
          {previewHref && (
            <a class="nx-receipt-link" href={safeUrl(previewHref)} target="_blank" rel="noopener">
              {t("打开预发布")} ({previewHostLabel(previewHref)}) ↗
            </a>
          )}
        </div>
      )}

      {(receipt.status === "running" || receipt.status === "waiting_idle") && receipt.phase && (
        <div class="nx-receipt-phase" role="status">{receipt.phase}</div>
      )}

      {receipt.status === "failed" && (receipt.failureStage || receipt.errorSummary) && (
        <div class="nx-receipt-fail" role="alert">
          {receipt.failureStage && <div class="nx-receipt-stage">{t("失败阶段：{0}", receipt.failureStage)}</div>}
          {receipt.errorSummary && <div class="nx-receipt-err">{receipt.errorSummary}</div>}
        </div>
      )}

      {receipt.status === "shelved" && receipt.reason && (
        <div class="nx-receipt-reason">{t("理由：{0}", receipt.reason)}</div>
      )}
    </article>
  );
}
