// 新用户开箱向导与历史项目导入卡片：
// 1. 选择 / 一键安装 CLI 工具并设为主力引擎；
// 2. 自动聚合本机 ~/.claude / ~/.codex / ~/.gemini/antigravity-cli 历史会话对应的 Git 项目；
// 3. 用户可选三档沉淀深度（仅建角色与索引 / 提炼核心记忆 / 完整归档日志），支持后台异步提炼进度追踪。
import { useEffect, useState } from "preact/hooks";
import { getJSON, postJSON, postResult } from "../api.ts";
import { t } from "../i18n.ts";
import { loadRoles } from "../roles/store.ts";
import { navigate } from "../router.ts";
import { daemonState } from "../state.ts";
import { toast } from "../state/toast.ts";

export type OnboardingDepth = "roles-only" | "distill" | "full";

export interface OnboardingCli {
  id: "agy" | "claude" | "codex" | "codebuddy";
  label: string;
  installed: boolean;
  bin: string | null;
  canAutoInstall: boolean;
  installCmd: string;
  loginCmd: string;
}

export interface OnboardingProject {
  key: string;
  slug: string;
  scope: string;
  label: string;
  dir: string;
  sessionCount: number;
  providers: string[];
  lastActiveAt: number;
  sampleTitles: string[];
  existingRoleId: string | null;
  recommended: boolean;
}

export interface OnboardingJob {
  id: string;
  status: "idle" | "running" | "done" | "error";
  depth: OnboardingDepth;
  totalProjects: number;
  doneProjects: number;
  rolesCreated: number;
  rolesExisting: number;
  candidatesCreated: number;
  logsWritten: number;
  currentProject: string;
  message: string;
}

export interface OnboardingPayload {
  ok?: boolean;
  state?: { completedAt: string | null; dismissedAt: string | null };
  activeEngine?: { provider: string; model: string; effort: string };
  clis?: OnboardingCli[];
  projects?: OnboardingProject[];
  totalSessions?: number;
  existingRolesCount?: number;
  job?: OnboardingJob;
}

const DEPTH_OPTS: ReadonlyArray<{ id: OnboardingDepth; label: string; hint: string }> = [
  { id: "roles-only", label: "仅建角色与索引", hint: "0 Token · 秒级建好项目角色与目录授权，历史对话直接可搜可接管" },
  { id: "distill", label: "提炼核心记忆（推荐）", hint: "每项目精选最近 5 条核心对话，后台生成初始项目画像与候选记忆（经人工确认后入库）" },
  { id: "full", label: "完整归档日志", hint: "提炼核心记忆，并将近期最多 8 条代表性历史对话整理写入项目工作日志" },
];

function shortDir(dir: string): string {
  return dir.replace(/^\/Users\/[^/]+/, "~").replace(/^\/home\/[^/]+/, "~");
}

export function OnboardingCard({
  initial,
  mode = "inline",
  onDismiss,
  onImported,
}: {
  initial?: OnboardingPayload | null;
  mode?: "inline" | "page";
  onDismiss?: () => void;
  onImported?: () => void;
}) {
  const [data, setData] = useState<OnboardingPayload | null>(initial ?? null);
  const [loading, setLoading] = useState(!initial?.clis);
  const [installingCli, setInstallingCli] = useState("");
  const [settingEngine, setSettingEngine] = useState("");
  const [selectedDirs, setSelectedDirs] = useState<Set<string>>(() => {
    const projs = initial?.projects || [];
    const rec = projs.filter((p) => p.recommended).map((p) => p.dir);
    return new Set(rec.length ? rec : projs.filter((p) => !p.existingRoleId).slice(0, 5).map((p) => p.dir));
  });
  const [depth, setDepth] = useState<OnboardingDepth>("distill");
  const [submitting, setSubmitting] = useState(false);
  const [touchedSelection, setTouchedSelection] = useState(false);

  const refresh = async (syncSelection = false) => {
    try {
      const res = await getJSON<OnboardingPayload>("/api/onboarding/state");
      if (res && Array.isArray(res.clis)) {
        setData(res);
        if (syncSelection || !touchedSelection) {
          const projs = res.projects || [];
          const rec = projs.filter((p) => p.recommended).map((p) => p.dir);
          if (rec.length || !selectedDirs.size) {
            setSelectedDirs(new Set(rec.length ? rec : projs.filter((p) => !p.existingRoleId).slice(0, 5).map((p) => p.dir)));
          }
        }
      }
    } catch {
      /* ignore transient fetch error */
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!initial?.clis) void refresh(true);
  }, []);

  useEffect(() => {
    if (data?.job?.status !== "running") return;
    const timer = setInterval(() => { void refresh(false); }, 2000);
    return () => clearInterval(timer);
  }, [data?.job?.status]);

  const pickPrimaryCli = async (cliId: string) => {
    setSettingEngine(cliId);
    try {
      const res = await postJSON<{ ok?: boolean; activeEngine?: { provider: string; model: string; effort?: string }; msg?: string }>(
        "/api/engine/active",
        { provider: cliId, model: "", effort: "" },
      );
      if (res?.ok === false) {
        toast(res.msg || t("切换主力引擎失败"), "bad");
        return;
      }
      if (daemonState.value && res?.activeEngine) {
        daemonState.value = { ...daemonState.value, activeEngine: { provider: res.activeEngine.provider, model: res.activeEngine.model, effort: res.activeEngine.effort || "" } };
      }
      setData((prev) => prev ? { ...prev, activeEngine: { provider: cliId, model: "", effort: "" } } : prev);
      toast(t("已将 {0} 设为默认主力引擎", cliId));
    } catch (e) {
      toast(String((e as Error)?.message || t("切换主力引擎失败")), "bad");
    } finally {
      setSettingEngine("");
    }
  };

  const installCli = async (cli: OnboardingCli) => {
    setInstallingCli(cli.id);
    toast(t("正在后台安装 {0}…", cli.label));
    try {
      const r = await postResult<{ clis?: OnboardingCli[]; msg?: string }>("/api/onboarding/install-cli", { cli: cli.id });
      if (!r.ok) {
        toast(r.msg || t("安装失败，可复制命令在终端手动执行"), "bad");
        return;
      }
      toast(r.msg || t("{0} 已安装完成", cli.label));
      await refresh(false);
    } finally {
      setInstallingCli("");
    }
  };

  const copyCmd = (cmd: string) => {
    void navigator.clipboard?.writeText(cmd).then(
      () => toast(t("命令已复制：{0}", cmd)),
      () => toast(t("复制失败，请手动复制：{0}", cmd), "bad"),
    );
  };

  const toggleDir = (dir: string) => {
    setTouchedSelection(true);
    setSelectedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(dir)) next.delete(dir); else next.add(dir);
      return next;
    });
  };

  const submitImport = async () => {
    const dirs = [...selectedDirs];
    if (!dirs.length) {
      toast(t("请至少勾选一个要导入的项目"), "bad");
      return;
    }
    setSubmitting(true);
    try {
      const r = await postResult<{ rolesCreated?: number; rolesExisting?: number; job?: OnboardingJob; msg?: string }>(
        "/api/onboarding/import",
        { dirs, depth },
      );
      if (!r.ok) {
        toast(r.msg || t("导入项目失败"), "bad");
        return;
      }
      if (r.job) setData((prev) => prev ? { ...prev, job: r.job } : prev);
      void loadRoles();
      onImported?.();
      toast(depth === "roles-only"
        ? t("已导入 {0} 个项目角色", dirs.length)
        : t("角色已就绪，正在后台提炼核心记忆…"));
      await refresh(false);
    } finally {
      setSubmitting(false);
    }
  };

  const clis = data?.clis || [];
  const projects = data?.projects || [];
  const activeProv = data?.activeEngine?.provider || (daemonState.value?.activeEngine as { provider?: string } | undefined)?.provider || "";
  const job = data?.job;
  const anyCliInstalled = clis.some((c) => c.installed);
  const depthMeta = DEPTH_OPTS.find((d) => d.id === depth) || DEPTH_OPTS[1]!;

  return (
    <div class="nx-ob-card" data-mode={mode}>
      <div class="nx-ob-head">
        <div>
          <h2 class="nx-ob-title">{t("快速接入开发环境与历史记忆")}</h2>
          <p class="nx-dim nx-ob-sub">{t("选定本机 CLI 引擎，并将过往终端会话按项目沉淀为长期角色与记忆。")}</p>
        </div>
        <div class="nx-ob-head-acts">
          <button type="button" class="nx-btn sm ghost" onClick={() => void refresh(false)}>{t("重新检测")}</button>
          {onDismiss && (
            <button type="button" class="nx-btn sm ghost" data-act="dismiss-onboarding" onClick={onDismiss}>
              {t(mode === "page" ? "返回" : "跳过，直接开始")}
            </button>
          )}
        </div>
      </div>

      {loading ? (
        <div class="nx-dim nx-ob-loading">{t("正在扫描本机 CLI 与历史会话…")}</div>
      ) : (
        <>
          <section class="nx-ob-sec" aria-label={t("第 1 步 · 选择或安装 CLI 引擎")}>
            <div class="nx-ob-sec-hd">
              <span class="nx-ob-step">1</span>
              <strong>{t("选择或安装主力 CLI 引擎")}</strong>
              {!anyCliInstalled && <span class="nx-ob-warn">{t("尚未检出可用 CLI，请先安装并登录任一工具")}</span>}
            </div>
            <div class="nx-ob-clis">
              {clis.map((c) => {
                const isPrimary = activeProv === c.id;
                const installing = installingCli === c.id;
                return (
                  <div key={c.id} class="nx-ob-cli" data-installed={c.installed ? "true" : undefined} data-primary={isPrimary ? "true" : undefined}>
                    <div class="nx-ob-cli-top">
                      <span class="nx-ob-cli-name">
                        <span class="nx-ob-dot" data-ok={c.installed ? "true" : undefined} aria-hidden="true" />
                        <b>{c.label}</b>
                      </span>
                      <span class="nx-ob-cli-st">{c.installed ? (isPrimary ? t("当前主力") : t("已就绪")) : t("未安装")}</span>
                    </div>
                    <div class="nx-ob-cli-acts">
                      {c.installed ? (
                        <>
                          <button
                            type="button"
                            class="nx-btn sm"
                            disabled={isPrimary || settingEngine === c.id}
                            onClick={() => void pickPrimaryCli(c.id)}
                          >
                            {isPrimary ? t("已选为主力") : t("设为主力")}
                          </button>
                          <button type="button" class="nx-btn sm ghost" title={c.loginCmd} onClick={() => copyCmd(c.loginCmd)}>
                            {t("登录命令")}
                          </button>
                        </>
                      ) : (
                        <>
                          {c.canAutoInstall && (
                            <button
                              type="button"
                              class="nx-btn sm"
                              disabled={!!installingCli}
                              onClick={() => void installCli(c)}
                            >
                              {installing ? t("安装中…") : t("一键安装")}
                            </button>
                          )}
                          <button type="button" class="nx-btn sm ghost" title={c.installCmd} onClick={() => copyCmd(c.installCmd)}>
                            {t("复制命令")}
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </section>

          <section class="nx-ob-sec" aria-label={t("第 2 步 · 导入历史对话与项目")}>
            <div class="nx-ob-sec-hd">
              <span class="nx-ob-step">2</span>
              <strong>{t("从历史对话导入项目与记忆")}</strong>
              {projects.length > 0 && (
                <span class="nx-dim nx-ob-stat">
                  {t("检出 {0} 个仓库 · {1} 条会话", projects.length, data?.totalSessions || 0)}
                </span>
              )}
              {projects.length > 1 && (
                <div class="nx-ob-sel-acts">
                  <button
                    type="button"
                    class="nx-sb-sec-link"
                    onClick={() => { setTouchedSelection(true); setSelectedDirs(new Set(projects.map((p) => p.dir))); }}
                  >
                    {t("全选")}
                  </button>
                  <button
                    type="button"
                    class="nx-sb-sec-link"
                    onClick={() => { setTouchedSelection(true); setSelectedDirs(new Set()); }}
                  >
                    {t("清空")}
                  </button>
                </div>
              )}
            </div>

            {!projects.length ? (
              <div class="nx-ob-empty">
                <span class="nx-dim">{t("暂未在本机 ~/.claude、~/.codex 或 ~/.gemini/antigravity-cli 中检出带 Git 仓库的历史对话。")}</span>
                <button type="button" class="nx-btn sm" onClick={() => navigate({ tab: "work", item: "new:dir" })}>
                  {t("直接指定项目目录开跑")}
                </button>
              </div>
            ) : (
              <>
                <div class="nx-ob-projs" role="group" aria-label={t("发现的本地项目")}>
                  {projects.map((p) => {
                    const checked = selectedDirs.has(p.dir);
                    return (
                      <label key={p.key} class="nx-ob-proj" data-checked={checked ? "true" : undefined}>
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleDir(p.dir)}
                        />
                        <div class="nx-ob-proj-body">
                          <div class="nx-ob-proj-row1">
                            <b>{p.label}</b>
                            <span class="nx-ob-proj-meta mono">{p.providers.join("/")} · {t("{0} 条会话", p.sessionCount)}</span>
                            {p.existingRoleId && <span class="nx-ob-proj-badge">{t("已有角色")}</span>}
                          </div>
                          <div class="nx-ob-proj-row2">
                            <span class="mono">{shortDir(p.dir)}</span>
                            {p.sampleTitles.length > 0 && <span> · {p.sampleTitles.slice(0, 2).join(" / ")}</span>}
                          </div>
                        </div>
                      </label>
                    );
                  })}
                </div>

                <div class="nx-ob-depth">
                  <div class="nx-ob-depth-row">
                    <span class="nx-ob-depth-lbl">{t("沉淀深度")}</span>
                    <div class="nx-segctl" role="group" aria-label={t("沉淀深度")}>
                      {DEPTH_OPTS.map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          data-depth={opt.id}
                          data-on={depth === opt.id ? "true" : undefined}
                          onClick={() => setDepth(opt.id)}
                        >
                          {t(opt.label)}
                        </button>
                      ))}
                    </div>
                  </div>
                  <p class="nx-dim nx-ob-depth-hint">{t(depthMeta.hint)}</p>
                </div>

                <div class="nx-ob-foot">
                  <div class="nx-ob-job">
                    {job && job.status === "running" && (
                      <span class="nx-ob-job-run">
                        <span class="nx-sb-dot" data-tone="accent" aria-hidden="true" />
                        <span>{t("正在后台提炼 ({0}/{1})：{2}", job.doneProjects, job.totalProjects, job.currentProject || "…")}</span>
                      </span>
                    )}
                    {job && job.status === "done" && job.totalProjects > 0 && (
                      <span class="nx-ob-job-done">
                        <span>✓ {job.message}</span>
                        <button type="button" class="nx-link" onClick={() => navigate({ tab: "roles", item: null })}>{t("查看角色")}</button>
                        {job.candidatesCreated > 0 && (
                          <button type="button" class="nx-link" onClick={() => navigate({ tab: "today", item: null })}>{t("审阅候选记忆")}</button>
                        )}
                      </span>
                    )}
                  </div>
                  <button
                    type="button"
                    class="nx-btn primary"
                    data-act="submit-onboarding-import"
                    disabled={submitting || selectedDirs.size === 0 || (depth !== "roles-only" && !anyCliInstalled)}
                    onClick={() => void submitImport()}
                  >
                    {submitting ? t("正在导入…") : t("导入选中的 {0} 个项目", selectedDirs.size)}
                  </button>
                </div>
              </>
            )}
          </section>
        </>
      )}
    </div>
  );
}
