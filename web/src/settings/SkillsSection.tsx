// V4 极简跨引擎 Skills 纳管与符号链接同步 + 外部文件约定插件（~/.ownward/plugins）管理面板。
import { useEffect, useState } from "preact/hooks";
import { safeUrl } from "../conversation/md.ts";
import { t } from "../i18n.ts";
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

interface PluginEntry {
  id: string;
  name: string;
  version: string;
  description: string;
  displayDir?: string;
  enabled: boolean;
  state: "ready" | "disabled" | "error";
  error?: string;
  tools: string[];
  larkPrefixes: string[];
  roles: string[];
  allowedCommands: string[];
  hasSkill: boolean;
  shiftsCount: number;
  webUrl?: string;
}
interface PluginListPayload {
  ok: boolean;
  pluginsRoot: string;
  plugins: PluginEntry[];
}

const TARGETS: readonly SkillTarget[] = ["claude", "codex", "agents"];

export function SkillsSection() {
  const [data, setData] = useState<SkillScanPayload | null>(null);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState("");
  const [q, setQ] = useState("");

  const [pluginData, setPluginData] = useState<PluginListPayload | null>(null);
  const [pluginErr, setPluginErr] = useState("");
  const [pluginBusy, setPluginBusy] = useState("");

  const load = async (scan = false) => {
    setBusy(scan ? "scan" : "load");
    const r = scan ? await rawPost<SkillScanPayload>("/api/skills/scan", {}) : await rawGet<SkillScanPayload>("/api/skills");
    setBusy("");
    if (!r.ok) { setErr(r.message || t("Skills 读取失败")); return; }
    setErr("");
    setData(r.body);
  };

  const loadPlugins = async (refresh = false) => {
    setPluginBusy(refresh ? "refresh" : "load");
    const r = await rawGet<PluginListPayload>(refresh ? "/api/plugins?refresh=1" : "/api/plugins");
    setPluginBusy("");
    if (!r.ok) { setPluginErr(r.message || t("插件读取失败")); return; }
    setPluginErr("");
    setPluginData({
      ok: true,
      pluginsRoot: r.body?.pluginsRoot || "~/.ownward/plugins",
      plugins: Array.isArray(r.body?.plugins) ? r.body.plugins : [],
    });
    if (refresh) toast(t("插件已刷新"));
  };

  useEffect(() => {
    void load(false);
    void loadPlugins(false);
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

  const togglePluginItem = async (p: PluginEntry) => {
    const nextEnabled = p.state === "disabled" || !p.enabled;
    setPluginBusy(`toggle:${p.id}`);
    const r = await rawPost<PluginListPayload>(`/api/plugins/${encodeURIComponent(p.id)}/toggle`, { enabled: nextEnabled });
    setPluginBusy("");
    if (!r.ok) { toast(r.message || t("插件操作失败"), "bad"); return; }
    setPluginData({
      ok: true,
      pluginsRoot: r.body?.pluginsRoot || pluginData?.pluginsRoot || "~/.ownward/plugins",
      plugins: Array.isArray(r.body?.plugins) ? r.body.plugins : [],
    });
    toast(nextEnabled ? t("已启用插件 {0}", p.name) : t("已停用插件 {0}", p.name));
  };

  const list = (data?.skills || []).filter((s) => {
    const k = q.trim().toLowerCase();
    return !k || s.name.toLowerCase().includes(k) || s.description.toLowerCase().includes(k) || s.displayPath.toLowerCase().includes(k);
  });
  const plugins = pluginData?.plugins || [];

  return (
    <>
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

      <Panel title="外部插件" desc="扫描 ~/.ownward/plugins 下的文件约定插件（MCP 工具、飞书指令前缀、角色 Skill 注入）">
        <div class="nx-f-row" style={{ marginBottom: "12px" }}>
          {pluginData && (
            <span class="nx-dim">
              {t("插件目录")}：<code class="mono">{pluginData.pluginsRoot}</code> · {t("共发现 {0} 个插件", plugins.length)}
            </span>
          )}
          <button type="button" class="nx-btn sm" disabled={!!pluginBusy} onClick={() => void loadPlugins(true)}>
            {pluginBusy === "refresh" ? t("扫描中…") : t("刷新插件")}
          </button>
        </div>
        {pluginErr && <div class="nx-state" data-state="error">{pluginErr}</div>}
        {!pluginData && !pluginErr && <div class="nx-state" data-state="loading">{t("正在加载外部插件…")}</div>}
        {pluginData && !plugins.length && <div class="nx-state" data-state="empty">{t("尚未安装外部插件（可将插件目录放入 ~/.ownward/plugins）")}</div>}
        {plugins.length > 0 && (
          <div class="nx-set-groups">
            {plugins.map((p) => (
              <div key={p.id} class="nx-set-field" data-plugin-id={p.id}>
                <div class="nx-set-field-l">
                  <div>
                    <b>{p.name}</b> <span class="mono nx-dim">({p.id} v{p.version})</span>
                  </div>
                  {p.description && <div class="nx-dim">{p.description}</div>}
                  {p.error && <div class="nx-dim" style={{ color: "var(--bad)" }}>{p.error}</div>}
                  <span class="nx-set-badges">
                    <span class="nx-tag" data-tone={p.state === "ready" ? "ok" : p.state === "error" ? "bad" : undefined}>
                      {p.state === "ready" ? t("插件已就绪") : p.state === "error" ? t("插件异常") : t("插件已停用")}
                    </span>
                    {p.hasSkill && <span class="nx-tag" data-tone="ok">{t("含 SKILL.md")}</span>}
                    {p.tools.length > 0 && <span class="nx-tag">{t("MCP 工具：{0}", p.tools.join(", "))}</span>}
                    {p.larkPrefixes.length > 0 && <span class="nx-tag">{t("飞书前缀：{0}", p.larkPrefixes.join(" / "))}</span>}
                    {p.roles.length > 0 && <span class="nx-tag">{t("绑定角色：{0}", p.roles.join(", "))}</span>}
                    {p.allowedCommands.length > 0 && <span class="nx-tag">{t("命令白名单：{0}", p.allowedCommands.join(", "))}</span>}
                    {p.shiftsCount > 0 && <span class="nx-tag">{t("定时钩子：{0}", p.shiftsCount)}</span>}
                  </span>
                </div>
                <div class="nx-set-field-r">
                  <span class="nx-set-field-acts">
                    {safeUrl(p.webUrl) && (
                      <a class="nx-btn sm ghost" href={safeUrl(p.webUrl)} target="_blank" rel="noopener noreferrer">
                        {t("打开面板")}
                      </a>
                    )}
                    <button type="button" class="nx-btn sm" disabled={!!pluginBusy} onClick={() => void togglePluginItem(p)}>
                      {pluginBusy === `toggle:${p.id}` ? t("处理中…") : p.state === "disabled" || !p.enabled ? t("启用插件") : t("停用插件")}
                    </button>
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
