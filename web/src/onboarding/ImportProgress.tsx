import { t } from "../i18n.ts";
import { navigate } from "../router.ts";
import { onboardingJob } from "./progress.ts";

export function ImportProgress() {
  const job = onboardingJob.value;
  if (!job || (job.status !== "running" && job.status !== "error")) return null;
  const ready = job.rolesCreated + job.rolesExisting;
  const distilling = ready === job.totalProjects && job.depth !== "roles-only";
  const value = distilling ? job.doneProjects : ready;
  const text = distilling ? t("正在提炼项目记忆 {0}/{1}", value, job.totalProjects) : t("正在导入角色与历史会话 {0}/{1}", value, job.totalProjects);
  return <div class="nx-import-progress" data-import-progress={job.status} role="status">
    {job.status === "running" ? <>
      <span title={job.currentProject}>{text}</span>
      <progress aria-label={text} max={job.totalProjects} value={value} />
    </> : <>
      <span>{t("导入未完成")} · {job.message}</span>
      <button type="button" class="nx-link" onClick={() => navigate({ tab: "roles", item: "onboarding" })}>{t("重新导入")}</button>
    </>}
  </div>;
}
