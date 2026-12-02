// V4 极简跨引擎 Skills 纳管与符号链接同步（远程连接器、本地插件与自定义功能已统一收口至左侧「插件」中心）。
import { useEffect, useState } from "preact/hooks";
import { t } from "../i18n.ts";
import { navigate } from "../router.ts";
import { toast } from "../state/toast.ts";
import { Panel } from "./bits.tsx";
import { rawGet, rawPost } from "./net.ts";

type SkillTarget = "claude" | "codex" | "agents";
interface SkillEntry {
  name: string;
  description: string;
  managed: boolean;
  canonicalPath: string;
  displayPath: string;
  sources: { engine: "ownward" | SkillTarget; path: string; displayPath: string; isSymlink: boolean }[];
  syncedTo: SkillTarget[];
}
interface SkillScanPayload {
  managedRoot: string;
  roots: Record<"ownward" | SkillTarget, string>;
  skills: SkillEntry[];
  scannedAt: string;
}

const TARGETS: readonly SkillTarget[] = ["claude", "codex", "agents"];

export function SkillsSection() {
  const [data, setData] = useState<SkillScanPayload | null>(null);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState("");
  const [q, setQ] = useState("");

  const load = async (scan = false) => {
    setBusy(scan ? "scan" : "load");
    const r = scan ? await rawPost<SkillScanPayload>("/api/skills/scan", {}) : await rawGet<SkillScanPayload>("/api/skills");
    setBusy("");
    if (!r.ok) { setErr(r.message || t("Skills 读取失败")); return; }
    setErr("");
    setData(r.body);
  };

  useEffect(() => {
    void load(false);
  }, []);

  const syncOne = async (name: string) => {
    setBusy(`sync:${name}`);
    const r = await rawPost<SkillScanPayload>("/api/skills/sync", { name });
    setBusy("");
    if (!r.ok) { toast(r.message || t("同步失败"), "bad"); return; }
    setData(r.body);
    toast(t("已同步 {0}", name));
  };

  const unlinkOne = async (name: string) => {
    setBusy(`unlink:${name}`);
    const r = await rawPost<SkillScanPayload>("/api/skills/unlink", { name });
    setBusy("");
    if (!r.ok) { toast(r.message || t("解除链接失败"), "bad"); return; }
    setData(r.body);
    toast(t("已解除 {0} 的符号链接", name));
  };

  const syncAll = async () => {
    if (!data?.skills.length) return;
    setBusy("sync-all");
    let failed = 0;
    for (const s of data.skills) {
      const r = await rawPost<SkillScanPayload>("/api/skills/sync", { name: s.name });
      if (r.ok) setData(r.body);
      else failed++;
    }
    setBusy("");
    toast(failed ? t("{0} 个 Skill 同步失败", failed) : t("全部 Skill 已同步"), failed ? "bad" : "info");
  };

  const list = (data?.skills || []).filter((s) => {
    const k = q.trim().toLowerCase();
    return !k || s.name.toLowerCase().includes(k) || s.description.toLowerCase().includes(k) || s.displayPath.toLowerCase().includes(k);
  });

  return (
    <>
      <Panel title="插件与连接器已迁至「插件」中心" desc="飞书 / GitHub / Gmail、IBKR / 长桥远程 MCP 连接器、本地标准插件及自定义功能视图均已收口至左侧「插件」一级入口统一管理。">
        <div class="nx-f-row">
          <button type="button" class="nx-btn sm primary" onClick={() => navigate({ tab: "plugins", item: null })}>
            {t("前往「插件」中心")}
          </button>
        </div>
      </Panel>

      <Panel title="Skills 跨引擎同步" desc="统一纳管到 ~/.ownward/skills 并以符号链接同步至 Claude / Codex / Antigravity (.agents)">
        <div class="nx-f-row" style={{ marginBottom: "12px" }}>
          <input class="nx-search" type="search" value={q} placeholder={t("搜索 Skill 名称或描述…")} onInput={(e) => setQ((e.currentTarget as HTMLInputElement).value)} />
          <button type="button" class="nx-btn sm" disabled={!!busy} onClick={() => void load(true)}>{busy === "scan" ? t("扫描中…") : t("重新扫描")}</button>
          <button type="button" class="nx-btn sm primary" disabled={!!busy || !data?.skills.length} onClick={() => void syncAll()}>{busy === "sync-all" ? t("同步中…") : t("一键全量同步")}</button>
        </div>
        {data && (
          <p class="nx-dim" style={{ marginBottom: "12px" }}>
            {t("受管根目录")}：<code class="mono">{data.managedRoot}</code> · {t("共发现 {0} 个 Skill", data.skills.length)}
          </p>
        )}
        {err && <div class="nx-state" data-state="error">{err}</div>}
        {!data && !err && <div class="nx-state" data-state="loading">{t("正在扫描本机 Skills…")}</div>}
        {data && !list.length && <div class="nx-state" data-state="empty">{t("没有匹配的 Skill")}</div>}
        {list.length > 0 && (
          <div class="nx-set-groups">
            {list.map((s) => (
              <div key={s.name} class="nx-set-field">
                <div class="nx-set-field-l">
                  <b class="mono">{s.name}</b>
                  {s.description && <div class="nx-dim">{s.description}</div>}
                  <span class="nx-set-badges">
                    <span class="mono nx-set-ptr">{s.displayPath}</span>
                    {s.managed && <b>{t("已纳管")}</b>}
                    {TARGETS.map((tg) => (
                      <span key={tg} class="nx-tag" data-tone={s.syncedTo.includes(tg) ? "ok" : undefined}>{tg}</span>
                    ))}
                  </span>
                </div>
                <div class="nx-set-field-r">
                  <span class="nx-set-field-acts">
                    <button type="button" class="nx-btn sm" disabled={!!busy} onClick={() => void syncOne(s.name)}>
                      {busy === `sync:${s.name}` ? t("同步中…") : t("同步纳管")}
                    </button>
                    {s.syncedTo.length > 0 && (
                      <button type="button" class="nx-btn sm ghost" disabled={!!busy} onClick={() => void unlinkOne(s.name)}>
                        {t("解除链接")}
                      </button>
                    )}
                  </span>
                </div>
              </div>
            ))}
          </div>
        )}
      </Panel>
    </>
  );
}
