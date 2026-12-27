// 配置按语义编辑，所有修改只写一条叶子草稿，服务端校验和审阅继续走统一入口。
// 保留参数的原始次序、重复项与空格。已保存的参数和环境变量只携带服务端引用。
import { useState } from "preact/hooks";
import { t } from "../i18n.ts";

type InputProps = { id: string; value: unknown; disabled: boolean; change: (value: unknown) => void };
type ListProps<T> = { id: string; rows: T[]; change: (rows: T[]) => void };
type Env = { name: string; value: string };
type Server = { name: string; command: string; args?: string[]; env?: Env[] };
type Project = { project: string; label?: string; about: string; scope?: string };

const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((item) => typeof item === "string");
const record = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const servers = (v: unknown[]): v is Server[] => v.every((s) => record(s) && typeof s.name === "string" && typeof s.command === "string"
  && (s.args === undefined || strings(s.args)) && (s.env === undefined || (Array.isArray(s.env)
    && s.env.every((e: Env) => e && typeof e.name === "string" && typeof e.value === "string"))));
const projects = (v: unknown[]): v is Project[] => v.every((p) => record(p) && typeof p.project === "string" && typeof p.about === "string"
  && (p.label === undefined || typeof p.label === "string") && (p.scope === undefined || p.scope === "" || p.scope === "work" || p.scope === "private"));
const replace = <T,>(rows: T[], index: number, row: T) => rows.map((item, i) => i === index ? row : item);
const without = <T,>(rows: T[], index: number) => rows.filter((_, i) => i !== index);

export function DurationInput({ id, value, change, disabled, milliseconds }: InputProps & { milliseconds: boolean }) {
  // 毫秒整除时优先展示分钟。小数和非整秒的旧值保持原始精度，换单位不会修改草稿。
  const [preferred, setPreferred] = useState(60000);
  const unit = milliseconds && typeof value === "number" && value % preferred !== 0 ? 1 : milliseconds ? preferred : 1;
  const shown = typeof value === "number" ? value / unit : "";
  return <>
    <div class="nx-set-line">
      <input id={id} type="number" class="nx-set-input" inputMode="numeric" min={milliseconds ? 0 : 1} disabled={disabled} value={shown}
        onInput={(e) => change(e.currentTarget.value === "" ? "" : e.currentTarget.valueAsNumber * unit)} />
      {milliseconds && <select class="nx-select" aria-label={t("时间单位")} value={String(unit)} disabled={disabled} onChange={(e) => setPreferred(Number(e.currentTarget.value))}>
        {[[60000, t("分钟")], [1000, t("秒")], [1, t("毫秒")]].map(([scale, label]) =>
          <option key={scale} value={String(scale)} disabled={typeof value === "number" && value % Number(scale) !== 0}>{label}</option>)}
      </select>}
    </div>
    <small class="nx-set-help">{milliseconds ? t("填 0 关闭空闲回收。") : t("调用时会额外预留 30 秒等待返回。")}</small>
  </>;
}

function Secret({ label, value, change, offset = 0 }: { label: string; value: string; offset?: number; change: (value: string) => void }) {
  const saved = /^••••••••(?:#(\d+))?$/.exec(value);
  const hint = saved ? (saved[1] ? t("保留原值 #{0}", Number(saved[1]) + offset) : t("保留原值")) : label;
  return <input type="password" class="nx-set-input mono" autoComplete="new-password" spellcheck={false}
    aria-label={label} placeholder={hint} value={saved ? "" : value} onInput={(e) => change(e.currentTarget.value)} />;
}

function Arguments({ rows, change, mcp }: Omit<ListProps<string>, "id"> & { mcp?: boolean }) {
  const move = (i: number, j: number) => {
    const next = rows.slice();
    [next[i], next[j]] = [next[j], next[i]];
    change(next);
  };
  return <>
    {rows.map((arg, i) => <div class="nx-set-line" key={i}>
      <span class="mono">{i + 1}</span>
      <Secret offset={mcp ? 1 : 0} label={t("参数 {0}", i + 1)} value={arg} change={(v) => change(replace(rows, i, v))} />
      <button type="button" class="nx-btn ghost" disabled={i === 0} aria-label={t("上移参数 {0}", i + 1)} onClick={() => move(i, i - 1)}>↑</button>
      <button type="button" class="nx-btn ghost" disabled={i === rows.length - 1} aria-label={t("下移参数 {0}", i + 1)} onClick={() => move(i, i + 1)}>↓</button>
      <button type="button" class="nx-btn ghost" aria-label={t("删除参数 {0}", i + 1)} onClick={() => change(without(rows, i))}>×</button>
    </div>)}
    <button type="button" class="nx-btn" onClick={() => change([...rows, ""])}>{t("添加参数")}</button>
  </>;
}

function Command({ id, rows, change }: ListProps<string>) {
  const [program = "", ...args] = rows;
  return <>
    <input class="nx-set-input mono" id={id} placeholder={t("可执行文件路径")} spellcheck={false} value={program}
      onInput={(e) => change([e.currentTarget.value, ...args])} />
    <Arguments rows={args} change={(v) => change([program, ...v])} />
    {!!args.length && <small class="nx-set-help">{t("每行一个参数，保留顺序和空格。更换程序后请重新输入参数。")}</small>}
  </>;
}

function McpServers({ id, rows, change }: ListProps<Server>) {
  return <>
    {rows.map((s, i) => {
      const update = (patch: Partial<Server>) => change(replace(rows, i, { ...s, ...patch }));
      const env = s.env || [];
      return <div class="nx-set-record" key={i}>
        <div class="nx-set-line">
          <b>{t("服务 {0}", i + 1)}</b>
          <button type="button" class="nx-btn ghost" aria-label={t("删除服务 {0}", i + 1)} onClick={() => change(without(rows, i))}>{t("删除")}</button>
        </div>
        <div class="nx-set-cols">
          <label>{t("服务名称")}<input class="nx-set-input mono" id={i === 0 ? id : undefined} spellcheck={false} value={s.name} onInput={(e) => update({ name: e.currentTarget.value })} /></label>
          <label>{t("可执行文件路径")}<input class="nx-set-input mono" spellcheck={false} value={s.command} onInput={(e) => update({ command: e.currentTarget.value })} /></label>
        </div>
        <Arguments mcp rows={s.args || []} change={(args) => update({ args })} />
        {env.map((item, j) => <div class="nx-set-line" key={j}>
          <input class="nx-set-input mono" placeholder={t("变量名")} aria-label={t("变量名 {0}", j + 1)} spellcheck={false} value={item.name}
            onInput={(e) => update({ env: replace(env, j, { ...item, name: e.currentTarget.value }) })} />
          <Secret label={t("变量值 {0}", j + 1)} value={item.value} change={(value) => update({ env: replace(env, j, { ...item, value }) })} />
          <button type="button" class="nx-btn ghost" aria-label={t("删除变量 {0}", j + 1)} onClick={() => update({ env: without(env, j) })}>×</button>
        </div>)}
        <button type="button" class="nx-btn" onClick={() => update({ env: [...env, { name: "", value: "" }] })}>{t("添加环境变量")}</button>
      </div>;
    })}
    <button type="button" id={rows.length ? undefined : id} class="nx-btn" onClick={() => change([...rows, { name: "", command: "", args: [], env: [] }])}>{t("添加 MCP 服务")}</button>
    <small class="nx-set-help">{t("仅支持本地 stdio 服务。更换程序或服务名称后，请重新输入参数和变量值。删除变量行即可清除。")}</small>
  </>;
}

function ProjectRoutes({ id, rows, change }: ListProps<Project>) {
  return <>
    {rows.map((p, i) => {
      const update = (patch: Partial<Project>) => change(replace(rows, i, { ...p, ...patch }));
      const invalidId = !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(p.project) || rows.some((row, j) => i !== j && row.project === p.project);
      return <div class="nx-set-record" key={i}>
        <div class="nx-set-cols">
          <label>{t("项目标识")}<input class="nx-set-input mono" id={i === 0 ? id : undefined} value={p.project} spellcheck={false} maxLength={64} aria-invalid={invalidId}
            onInput={(e) => update({ project: e.currentTarget.value })} /></label>
          <label>{t("显示名")}<input class="nx-set-input" value={p.label ?? ""} maxLength={40} placeholder={p.project} onInput={(e) => update({ label: e.currentTarget.value })} /></label>
          <label>{t("适用范围")}<select class="nx-select" value={p.scope || ""} onChange={(e) => update({ scope: e.currentTarget.value })}>
            <option value="">{t("不限")}</option><option value="work">{t("工作")}</option><option value="private">{t("私人")}</option>
          </select></label>
        </div>
        {invalidId && <span class="nx-set-issue">{t("使用唯一的小写项目标识，以字母或数字开头，可含点、短横线和下划线。")}</span>}
        <label>{t("归属说明")}<input class="nx-set-input" value={p.about} maxLength={400} required placeholder={t("哪些工作归入这个项目？")} onInput={(e) => update({ about: e.currentTarget.value })} /></label>
        <button type="button" class="nx-btn ghost" onClick={() => change(without(rows, i))}>{t("删除规则 {0}", i + 1)}</button>
      </div>;
    })}
    <button type="button" id={rows.length ? undefined : id} class="nx-btn" onClick={() => change([...rows, { project: "", label: "", about: "", scope: "" }])}>{t("添加归类规则")}</button>
  </>;
}

function Repositories({ id, rows, change }: ListProps<string>) {
  const [previous, setPrevious] = useState<string[]>([""]);
  return <>
    <select id={id} class="nx-select" value={rows.length ? "some" : "all"} onChange={(e) => {
      if (e.currentTarget.value === "all") { setPrevious(rows); change([]); }
      else change(previous);
    }}>
      <option value="all">{t("全部仓库")}</option>
      <option value="some">{t("指定仓库")}</option>
    </select>
    {rows.length ? <>
      {rows.map((name, i) => <div class="nx-set-line" key={i}>
        <input class="nx-set-input mono" aria-label={t("仓库 {0}", i + 1)} placeholder="owner/repo" spellcheck={false} value={name}
          onInput={(e) => change(replace(rows, i, e.currentTarget.value.trim()))} />
        <button type="button" class="nx-btn ghost" aria-label={t("删除仓库 {0}", i + 1)} disabled={rows.length === 1} onClick={() => change(without(rows, i))}>×</button>
      </div>)}
      <button type="button" class="nx-btn" disabled={rows.length >= 20} onClick={() => change([...rows, ""])}>{t("添加仓库")}</button>
      <small class="nx-set-help">{t("填写 1 至 20 个仓库。切换到全部仓库会扩大监听范围。")}</small>
    </> : <small class="nx-set-help">{t("读取当前 GitHub 账号的全部仓库通知。")}</small>}
  </>;
}

export function ListInput({ id, pointer, value, disabled, change }: InputProps & { pointer: string }) {
  const rows = Array.isArray(value) ? value : null;
  const content = pointer === "/connectors/github/repositories" && strings(rows) ? <Repositories id={id} rows={rows} change={change} />
    : pointer.endsWith("/command") && strings(rows) ? <Command id={id} rows={rows} change={change} />
    : pointer === "/providers/agy/mcpServers" && rows && servers(rows) ? <McpServers id={id} rows={rows} change={change} />
    : pointer === "/vault/projectRoutes" && rows && projects(rows) ? <ProjectRoutes id={id} rows={rows} change={change} />
    : <span class="nx-set-issue" role="alert">{t("当前值的结构无法编辑，已保留原配置。")}</span>;
  return <fieldset class="nx-set-editor" disabled={disabled} aria-labelledby={id + "-l"}>{content}</fieldset>;
}
