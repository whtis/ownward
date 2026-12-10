// V4 Topic × 双脑推演聚合进展卡（挂在 TIS.ME 原话下方）：
// 把多角色协作（Master + Workers + Watcher 核验 + Debate 推演）收敛成一条可展开的进展摘要，普通单任务保持简洁。
import { useEffect, useState } from "preact/hooks";
import { getJSON } from "../api.ts";
import { lang, t } from "../i18n.ts";
import { roleById } from "../roles/store.ts";
import { workItems } from "../state/work.ts";
import { headlineOf, itemStatus } from "../work/list-model.ts";

export interface DebateView {
  id: string;
  question: string;
  verdict: "proceed" | "revise" | "hold";
  criticEngine: string;
  risks: string[];
  improvements: string[];
  finalPlan: string;
  at: string;
}

export interface VerificationView {
  taskId: string;
  passed: boolean;
  gitClean: boolean;
  commitsAhead: number;
  changedFiles: number;
  notes: string[];
  verifiedAt: string;
}

export interface TopicView {
  id: string;
  title: string;
  goal: string;
  status: "open" | "verifying" | "blocked" | "done";
  masterTaskId: string;
  masterRoleId?: string;
  workerTaskIds: string[];
  summary?: string;
  debates: DebateView[];
  verifications: VerificationView[];
  updatedAt: string;
}

let cachedTopics: TopicView[] = [];
let lastFetchAt = 0;

export function useTopics(refreshKey: unknown): TopicView[] {
  const [topics, setTopics] = useState<TopicView[]>(cachedTopics);
  useEffect(() => {
    const now = Date.now();
    if (now - lastFetchAt < 2500 && cachedTopics.length) return;
    lastFetchAt = now;
    let alive = true;
    void getJSON<{ ok?: boolean; topics?: TopicView[] }>("/api/orchestrator/topics")
      .then((res) => {
        const next = Array.isArray(res?.topics) ? res.topics : [];
        cachedTopics = next;
        if (alive) setTopics(next);
      })
      .catch(() => {});
    return () => { alive = false; };
  }, [refreshKey]);
  return topics;
}

const joinParts = (parts: string[]) => parts.join(lang === "en" ? ", " : "，");

function verdictLabel(v: DebateView["verdict"]): string {
  if (v === "proceed") return t("建议推进");
  if (v === "revise") return t("建议修订");
  return t("建议暂缓");
}

export function TopicCard({ topic, roleFallback, go }: {
  topic: TopicView;
  roleFallback?: string;
  go: (taskId: string) => void;
}) {
  const board = workItems.value?.items || [];
  const findCard = (id: string) => board.find((x) => x.id === id || x.links?.sessionId === id);
  const masterCard = findCard(topic.masterTaskId);
  const workers = topic.workerTaskIds.map((id) => {
    const card = findCard(id);
    const receipt = [...(topic.verifications || [])].reverse().find((v) => v.taskId === id);
    const roleName = card?.who?.roleName || card?.who?.project || id.slice(0, 12);
    return { id, card, receipt, roleName };
  });

  const needsYou = topic.status === "blocked"
    || masterCard?.column === "needs-you"
    || workers.some((w) => w.card?.column === "needs-you");
  const running = topic.status === "open" || topic.status === "verifying"
    || masterCard?.column === "running"
    || workers.some((w) => w.card?.column === "running");

  const [manual, setManual] = useState<boolean | null>(null);
  const open = manual ?? needsYou;

  const masterName = (topic.masterRoleId && topic.masterRoleId !== "none" ? roleById(topic.masterRoleId)?.name : "")
    || masterCard?.who?.roleName
    || roleFallback
    || t("统筹角色");

  const workerDigest = (() => {
    if (!workers.length) {
      if (topic.status === "verifying") return t("{0} 核验中", masterName);
      if (topic.status === "blocked") return t("受阻待拍板");
      if (topic.status === "done") return t("{0} 已收口", masterName);
      return t("{0} 统筹推进中", masterName);
    }
    const phrases = workers.slice(0, 3).map((w) => {
      if (w.card?.column === "needs-you") return t("{0} 等你决定", w.roleName);
      if (w.receipt) return w.receipt.passed ? t("{0} 已核验", w.roleName) : t("{0} 核验未过", w.roleName);
      if (w.card?.column === "done") return t("{0} 已回报", w.roleName);
      return t("{0} 推进中", w.roleName);
    });
    return joinParts(phrases);
  })();

  const latestDebate = topic.debates?.length ? topic.debates[topic.debates.length - 1] : null;
  const tone = needsYou ? "attention" : running ? "running" : "done";

  return (
    <div class="nx-as-card nx-topic-card" data-tone={tone} data-open={open ? "true" : undefined}>
      <button type="button" class="nx-topic-head" aria-expanded={open} onClick={() => setManual(!open)}>
        <span class="nx-topic-dot" data-tone={tone} aria-hidden="true" />
        <span class="nx-topic-main">
          <strong>{topic.title}</strong>
          <span class="nx-topic-sep" aria-hidden="true">·</span>
          <span class="nx-topic-digest">{workerDigest}</span>
        </span>
        {latestDebate && <span class="nx-chip nx-topic-debate-tag">{t("推演")} · {verdictLabel(latestDebate.verdict)}</span>}
        {needsYou && <span class="nx-topic-attn">{t("需要你")}</span>}
        <span class="nx-topic-chev" aria-hidden="true">{open ? "▾" : "›"}</span>
      </button>
      {open && (
        <div class="nx-topic-body">
          {topic.summary && <p class="nx-topic-sum">{topic.summary}</p>}
          {latestDebate && (
            <div class="nx-topic-debate" data-verdict={latestDebate.verdict}>
              <div class="nx-topic-debate-hd">
                <strong>{t("双脑推演")} · {verdictLabel(latestDebate.verdict)}</strong>
                {latestDebate.criticEngine && <span class="mono nx-dim">{latestDebate.criticEngine}</span>}
              </div>
              {latestDebate.finalPlan && <p class="nx-topic-debate-plan">{latestDebate.finalPlan}</p>}
              {latestDebate.risks?.length > 0 && (
                <ul class="nx-topic-risks">
                  {latestDebate.risks.slice(0, 3).map((r, i) => <li key={i}>{r}</li>)}
                </ul>
              )}
            </div>
          )}
          <div class="nx-topic-rows">
            <button type="button" class="nx-topic-row" onClick={() => go(topic.masterTaskId)}>
              <span class="nx-chip">{t("统筹")}</span>
              <b>{masterName}</b>
              <span class="nx-topic-row-t">{masterCard ? headlineOf(masterCard) : topic.goal}</span>
              <span class="nx-chev" aria-hidden="true">›</span>
            </button>
            {workers.map((w) => {
              const st = w.card ? itemStatus(w.card) : null;
              return (
                <button key={w.id} type="button" class="nx-topic-row" onClick={() => go(w.id)}>
                  <span class="nx-chip">{w.roleName}</span>
                  <span class="nx-topic-row-t">{w.card ? headlineOf(w.card) : w.id}</span>
                  {w.receipt
                    ? <span class="nx-topic-ver" data-ok={w.receipt.passed ? "true" : undefined}>{t(w.receipt.passed ? "核验通过" : "核验未过")}</span>
                    : st && <span class="nx-dim">{t(st.text)}</span>}
                  <span class="nx-chev" aria-hidden="true">›</span>
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
