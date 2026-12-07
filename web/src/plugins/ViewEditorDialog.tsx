// 自定义功能视图新建/编辑弹窗：支持「声明式数据看板（API / MCP 工具数据源）」与「插件/本地 Web 页面嵌入」。
import { useEffect, useRef, useState } from "preact/hooks";
import { DialogCloseButton } from "../dialog.tsx";
import { t } from "../i18n.ts";
import { rawPost } from "../settings/net.ts";
import { applyPinnedViews, viewIconPath, type PinnedViewItem, type ViewIconName } from "../state/pinned-views.ts";
import { toast } from "../state/toast.ts";
import type { CustomViewSpec } from "./DeclarativeView.tsx";

const ICONS: { id: ViewIconName; label: string }[] = [
  { id: "wallet", label: "资产" },
  { id: "chart", label: "图表" },
  { id: "table", label: "表格" },
  { id: "layers", label: "看板" },
  { id: "globe", label: "网页" },
  { id: "terminal", label: "终端" },
  { id: "sparkles", label: "智能" },
  { id: "send", label: "消息" },
];

const DEFAULT_DECLARATIVE_LAYOUT = {
  metrics: [
    { id: "m1", label: "核心指标", path: "totals.netWorthUsd", format: "usd" },
  ],
  sections: [
    {
      id: "main-table",
      title: "数据列表",
      type: "table",
      rowsPath: "items",
      columns: [
        { key: "symbol", label: "名称", path: "symbol", subPath: "name", align: "left", format: "text" },
        { key: "close", label: "数值", path: "close", align: "right", format: "number" },
      ],
    },
  ],
};

export function ViewEditorDialog({
  initial,
  onClose,
  onSaved,
}: {
  initial?: CustomViewSpec | null;
  onClose: () => void;
  onSaved: (views: CustomViewSpec[], savedId: string) => void;
}) {
  const isEdit = !!initial;
  const [id, setId] = useState(initial?.id || "");
  const [name, setName] = useState(initial?.name || "");
  const [shortName, setShortName] = useState(initial?.shortName || "");
  const [description, setDescription] = useState(initial?.description || "");
  const [icon, setIcon] = useState<ViewIconName>((initial?.icon as ViewIconName) || "layers");
  const [kind, setKind] = useState<"declarative" | "iframe">(initial?.kind === "iframe" ? "iframe" : "declarative");
  const [pinned, setPinned] = useState(initial?.pinned ?? false);
  const [iframeUrl, setIframeUrl] = useState(initial?.iframeUrl || "http://127.0.0.1:4521");
  const [dsType, setDsType] = useState<"http" | "mcp">(initial?.dataSource?.type === "mcp" ? "mcp" : "http");
  const [httpPath, setHttpPath] = useState(initial?.dataSource?.path || "/api/portfolio");
  const [mcpAppId, setMcpAppId] = useState(initial?.dataSource?.appId || "local");
  const [mcpToolName, setMcpToolName] = useState(initial?.dataSource?.toolName || "ownup_signals");
  const [connectorsText, setConnectorsText] = useState((initial?.connectors || []).join(", "));
  const [layoutJson, setLayoutJson] = useState(() =>
    JSON.stringify(
      {
        ...(initial?.controls?.length ? { controls: initial.controls } : {}),
        ...(initial?.actions?.length ? { actions: initial.actions } : {}),
        metrics: initial?.metrics ?? DEFAULT_DECLARATIVE_LAYOUT.metrics,
        sections: initial?.sections ?? DEFAULT_DECLARATIVE_LAYOUT.sections,
      },
      null,
      2,
    ),
  );
  const [busy, setBusy] = useState(false);
  const dlg = useRef<HTMLDivElement>(null);

  useEffect(() => {
    dlg.current?.focus({ preventScroll: true });
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [onClose]);

  const applyPreset = (preset: "signals" | "strategies") => {
    if (preset === "signals") {
      if (!isEdit) {
        setId("quant-signals");
        setName("盘中异动雷达");
        setShortName("异动");
      }
      setIcon("chart");
      setDescription("基于 Ownup 只读引擎合并扫描 IBKR + 长桥持仓与自选池的今日技术信号。");
      setKind("declarative");
      setDsType("mcp");
      setMcpAppId("local");
      setMcpToolName("ownup_signals");
      setLayoutJson(JSON.stringify({
        metrics: [],
        sections: [
          {
            id: "sig-table",
            title: "今日触发技术信号标的",
            type: "table",
            rowsPath: "items",
            emptyText: "今日暂无标的触发均线/RSI/突破异动信号",
            columns: [
              { key: "sym", label: "标的", path: "symbol", subPath: "name", align: "left", format: "text" },
              { key: "close", label: "最新收盘", path: "close", align: "right", format: "number" },
              { key: "trend", label: "趋势结构", path: "trend", align: "left", format: "text" },
              { key: "rsi", label: "RSI(14)", path: "rsi14", align: "right", format: "number" },
              { key: "ev", label: "触发信号", path: "events", align: "left", format: "text" },
            ],
          },
        ],
      }, null, 2));
    } else {
      if (!isEdit) {
        setId("quant-strategies");
        setName("量化策略库");
        setShortName("策略");
      }
      setIcon("table");
      setDescription("查看本地内置与自定义量化回测策略目录。");
      setKind("declarative");
      setDsType("mcp");
      setMcpAppId("local");
      setMcpToolName("ownup_list_strategies");
      setLayoutJson(JSON.stringify({
        metrics: [],
        sections: [{ id: "raw", title: "策略列表", type: "json", rowsPath: "" }],
      }, null, 2));
    }
  };

  const submit = async (e: Event) => {
    e.preventDefault();
    let parsedLayout: { controls?: unknown[]; actions?: unknown[]; metrics?: unknown[]; sections?: unknown[] } = {};
    if (kind === "declarative") {
      try {
        parsedLayout = JSON.parse(layoutJson);
      } catch {
        toast(t("布局 JSON 格式有误，请检查括号与引号"), "bad");
        return;
      }
    }
    const body: Record<string, unknown> = {
      id: id.trim().toLowerCase(),
      name: name.trim(),
      shortName: (shortName.trim() || name.trim()).slice(0, 6),
      description: description.trim(),
      icon,
      kind,
      enabled: initial ? initial.enabled : true,
      pinned,
    };
    if (kind === "iframe") {
      body.iframeUrl = iframeUrl.trim();
    } else {
      body.connectors = connectorsText.split(",").map((x) => x.trim()).filter(Boolean);
      body.dataSource = dsType === "mcp"
        ? { type: "mcp", appId: mcpAppId.trim(), toolName: mcpToolName.trim() }
        : { type: "http", path: httpPath.trim() };
      if (Array.isArray(parsedLayout.controls)) body.controls = parsedLayout.controls;
      if (Array.isArray(parsedLayout.actions)) body.actions = parsedLayout.actions;
      body.metrics = Array.isArray(parsedLayout.metrics) ? parsedLayout.metrics : [];
      body.sections = Array.isArray(parsedLayout.sections) ? parsedLayout.sections : [];
    }

    setBusy(true);
    const r = await rawPost<{ ok: boolean; msg?: string; views?: CustomViewSpec[]; pinned?: PinnedViewItem[]; saved?: CustomViewSpec }>("/api/plugins/views", body);
    setBusy(false);
    if (!r.ok || !r.body?.ok) {
      toast(r.message || r.body?.msg || t("保存自定义视图失败"), "bad");
      return;
    }
    if (Array.isArray(r.body.pinned)) applyPinnedViews(r.body.pinned);
    toast(isEdit ? t("已更新自定义视图") : t("已创建自定义视图"));
    onSaved(r.body.views || [], r.body.saved?.id || String(body.id));
  };

  return (
    <div class="nx-overlay" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div ref={dlg} tabIndex={-1} class="nx-picker nx-plg-modal" role="dialog" aria-modal="true" aria-labelledby="nx-ve-title">
        <div class="nx-picker-h nx-plg-modal-h">
          <b id="nx-ve-title">{isEdit ? t("编辑自定义功能") : t("新建自定义功能")}</b>
          <span class="nx-spacer" />
          <DialogCloseButton onClick={onClose} />
        </div>

        <form class="nx-plg-form" onSubmit={(e) => void submit(e)}>
          <div class="nx-plg-form-body">
            {!isEdit && (
              <div class="nx-plg-presets">
                <span class="nx-dim">{t("快速模板：")}</span>
                <button type="button" class="nx-btn sm" onClick={() => applyPreset("signals")}>{t("盘中异动雷达")}</button>
                <button type="button" class="nx-btn sm" onClick={() => applyPreset("strategies")}>{t("量化策略库")}</button>
              </div>
            )}
            <div class="nx-plg-form-grid">
            <label>
              <span>{t("功能 ID（英文/连字符）")}</span>
              <input type="text" class="nx-plg-input mono" required disabled={isEdit} placeholder="例如 option-radar" value={id} onInput={(e) => setId((e.currentTarget as HTMLInputElement).value)} />
            </label>
            <label>
              <span>{t("功能名称")}</span>
              <input type="text" class="nx-plg-input" required placeholder="例如 期权异动看板" value={name} onInput={(e) => setName((e.currentTarget as HTMLInputElement).value)} />
            </label>
            <label>
              <span>{t("侧栏简称（≤6字）")}</span>
              <input type="text" class="nx-plg-input" maxLength={6} placeholder="例如 期权" value={shortName} onInput={(e) => setShortName((e.currentTarget as HTMLInputElement).value)} />
            </label>
          </div>

          <div class="nx-plg-icon-field">
            <span class="nx-plg-field-lbl">{t("图标")}</span>
            <div class="nx-plg-icon-grid" role="radiogroup" aria-label={t("图标")}>
              {ICONS.map((ic) => (
                <button
                  key={ic.id}
                  type="button"
                  role="radio"
                  aria-checked={icon === ic.id}
                  class="nx-plg-icon-opt"
                  data-on={icon === ic.id ? "true" : undefined}
                  onClick={() => setIcon(ic.id)}
                >
                  <svg class="nx-nav-ic" viewBox="0 0 20 20" aria-hidden="true">
                    <path d={viewIconPath(ic.id)} />
                  </svg>
                  <span>{t(ic.label)}</span>
                </button>
              ))}
            </div>
          </div>

          <label>
            <span>{t("一句话说明")}</span>
            <input type="text" class="nx-plg-input" value={description} placeholder={t("说明这个自定义功能的数据来源与用途")} onInput={(e) => setDescription((e.currentTarget as HTMLInputElement).value)} />
          </label>

          <div class="nx-plg-form-row">
            <div class="nx-segctl" role="tablist">
              <button type="button" role="tab" aria-selected={kind === "declarative"} data-on={kind === "declarative" ? "true" : undefined} onClick={() => setKind("declarative")}>
                {t("声明式数据看板")}
              </button>
              <button type="button" role="tab" aria-selected={kind === "iframe"} data-on={kind === "iframe" ? "true" : undefined} onClick={() => setKind("iframe")}>
                {t("嵌入 Web 页面")}
              </button>
            </div>
            <label class="nx-plg-chk">
              <input type="checkbox" checked={pinned} onChange={(e) => setPinned((e.currentTarget as HTMLInputElement).checked)} />
              <span>{t("固定到左侧导航栏")}</span>
            </label>
          </div>

          {kind === "iframe" ? (
            <label>
              <span>{t("页面地址（本地插件 Web 端口或 /api/plugins/...）")}</span>
              <input type="text" class="nx-plg-input mono" required value={iframeUrl} placeholder="http://127.0.0.1:4521" onInput={(e) => setIframeUrl((e.currentTarget as HTMLInputElement).value)} />
            </label>
          ) : (
            <>
              <div class="nx-plg-form-grid">
                <label>
                  <span>{t("数据源类型")}</span>
                  <select class="nx-plg-input" value={dsType} onChange={(e) => setDsType((e.currentTarget as HTMLSelectElement).value as "http" | "mcp")}>
                    <option value="http">{t("站内只读 API (/api/...)")}</option>
                    <option value="mcp">{t("MCP 只读工具 (连接器或本地插件)")}</option>
                  </select>
                </label>
                {dsType === "http" ? (
                  <label>
                    <span>{t("API 路径")}</span>
                    <input type="text" class="nx-plg-input mono" required value={httpPath} placeholder="/api/portfolio" onInput={(e) => setHttpPath((e.currentTarget as HTMLInputElement).value)} />
                  </label>
                ) : (
                  <>
                    <label>
                      <span>{t("连接器 ID（本地插件填 local）")}</span>
                      <input type="text" class="nx-plg-input mono" required value={mcpAppId} placeholder="local / ibkr / longbridge" onInput={(e) => setMcpAppId((e.currentTarget as HTMLInputElement).value)} />
                    </label>
                    <label>
                      <span>{t("只读工具名")}</span>
                      <input type="text" class="nx-plg-input mono" required value={mcpToolName} placeholder="ownup_signals" onInput={(e) => setMcpToolName((e.currentTarget as HTMLInputElement).value)} />
                    </label>
                  </>
                )}
                <label>
                  <span>{t("关联 OAuth 连接器（可选，逗号分隔）")}</span>
                  <input type="text" class="nx-plg-input mono" value={connectorsText} placeholder="ibkr, longbridge" onInput={(e) => setConnectorsText((e.currentTarget as HTMLInputElement).value)} />
                </label>
              </div>
              <label>
                <span>{t("看板指标与区块定义（JSON）")}</span>
                <textarea class="nx-plg-input nx-plg-code" rows={9} value={layoutJson} onInput={(e) => setLayoutJson((e.currentTarget as HTMLTextAreaElement).value)} />
              </label>
            </>
          )}

          </div>

          <div class="nx-dialog-foot nx-plg-form-foot">
            <button type="button" class="nx-btn ghost" onClick={onClose}>{t("取消")}</button>
            <button type="submit" class="nx-btn primary" disabled={busy}>{busy ? t("保存中…") : t("保存功能")}</button>
          </div>
        </form>
      </div>
    </div>
  );
}
