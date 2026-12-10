// 「工作」页几个处处用到的小件：头像、markdown 块、状态一句话、节点条、会话图片。
// 放一起是因为它们没有自己的状态，拆成一堆文件反而难找。
import { Fragment, type ComponentChildren } from "preact";
import { fileMeta, mdHtml, safeTaskImageUrl, splitUserText, type UserFileAttachment, type UserFileKind } from "../conversation/md.ts";
import { t } from "../i18n.ts";
import type { WorkItem, WorkNode } from "../types.ts";
import { avatarChar, roleColor, whoName, type StatusTone } from "./list-model.ts";

/** 角色色头像：淡底 + 色字（角色色只出现在头像和 2px 细条上，不做大色块）；主助手统一使用柴犬掌柜阿柴头像 */
export function Avatar({ item, size = 32, badge, live }: { item: Pick<WorkItem, "kind" | "who">; size?: number; badge?: number; live?: boolean }) {
  const name = whoName(item);
  // 角色表配过颜色的用角色色（服务端已校验成 #rrggbb，这里再校验一次才拼进 style），没配就按名字哈希
  const own = item.who?.color && /^#[0-9a-f]{6}$/i.test(item.who.color) ? item.who.color : "";
  const style = `--c:${own || roleColor(item.who?.roleName, item.who?.project)};width:${size}px;height:${size}px;font-size:${Math.round(size * 0.42)}px`;
  const cls = item.kind === "ask" ? "nx-av assistant" : item.kind === "pr" ? "nx-av pr" : "nx-av";
  return (
    <span class={cls} style={style} aria-hidden="true">
      {item.kind === "ask" ? <img class="nx-av-img" src="/achai.png" alt="" width={size} height={size} /> : item.kind === "pr" ? "PR" : avatarChar(name)}
      {badge ? <span class="nx-av-badge">{badge}</span> : live ? <span class="nx-av-dot" /> : null}
    </span>
  );
}

/** 对话流的 22px 方头像（DESIGN §6）：我 = 墨底反色「我」；主助手 Ownward = 柴犬掌柜阿柴头像；角色 = 角色色淡底色字（角色色只做头像淡底，不做大色块） */
export function Sq({ me, assistant, name, color }: { me?: boolean; assistant?: boolean; name: string; color?: string }) {
  const solid = me || assistant;
  return (
    <span class={me ? "nx-cv-av me" : assistant ? "nx-cv-av assistant" : "nx-cv-av"} style={solid ? undefined : `--c:${color || roleColor(name)}`} aria-hidden="true">
      {me ? t("我") : assistant ? <img class="nx-av-img" src="/achai.png" alt="" width="22" height="22" /> : avatarChar(name)}
    </span>
  );
}

/** markdown 块：mdHtml 先转义再组装，所以这里可以 innerHTML（全前端只有这一处这么做） */
export function Md({ text, class: cls = "", dataClamp }: { text: string; class?: string; dataClamp?: boolean }) {
  return <div class={`nx-md ${cls}`.trim()} data-clamp={dataClamp ? "true" : undefined} dangerouslySetInnerHTML={{ __html: mdHtml(text) }} />;
}

/** 克制的文件类型线框 SVG（1.5px 描边，不用 emoji，对齐 DESIGN.md §4 / §13） */
function FileTypeIcon({ kind }: { kind: UserFileKind }) {
  switch (kind) {
    case "doc":
      return <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M6 2.75h5.5L15.25 6.5v10a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V3.75a1 1 0 0 1 1-1Z" /><path d="M11.5 2.75V6.5h3.75M7.5 10.5h5M7.5 13.5h3.5" /></svg>;
    case "sheet":
      return <svg viewBox="0 0 20 20" aria-hidden="true"><rect x="3.25" y="4.25" width="13.5" height="11.5" rx="1.5" /><path d="M3.25 8.25h13.5M8.25 8.25v7.5" /></svg>;
    case "slide":
      return <svg viewBox="0 0 20 20" aria-hidden="true"><rect x="3" y="4" width="14" height="9.5" rx="1.5" /><path d="M10 13.5v3M7 16.5h6" /></svg>;
    case "code":
      return <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M7.25 6.5 3.75 10l3.5 3.5M12.75 6.5 16.25 10l-3.5 3.5M11.25 5.25 8.75 14.75" /></svg>;
    case "archive":
      return <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M4 4.5h12a1 1 0 0 1 1 1v2H3v-2a1 1 0 0 1 1-1ZM4.5 7.5h11v7.5a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1V7.5ZM8.5 10.75h3" /></svg>;
    case "image":
      return <svg viewBox="0 0 20 20" aria-hidden="true"><rect x="3.25" y="4.25" width="13.5" height="11.5" rx="1.5" /><path d="M3.5 13.5 7.5 9.75l3 2.75 2-1.75 4 3.25" /><circle cx="7.25" cy="7.5" r=".75" fill="currentColor" stroke="none" /></svg>;
    case "media":
      return <svg viewBox="0 0 20 20" aria-hidden="true"><rect x="3.25" y="4.25" width="13.5" height="11.5" rx="1.5" /><path d="M8.5 7.75 13.25 10 8.5 12.25V7.75Z" /></svg>;
    default:
      return <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M6 2.75h5.5L15.25 6.5v10a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V3.75a1 1 0 0 1 1-1Z" /><path d="M11.5 2.75V6.5h3.75" /></svg>;
  }
}

export type FileCardItem = Pick<UserFileAttachment, "name" | "size" | "ext" | "kind"> & { path?: string };

/** 结构化文件附件卡片列表：只展文件名、类型图标与弱化格式/大小，完整路径收在 hover tooltip */
export function FileAttachmentCards({ files, containerClass = "nx-file-cards", itemClass = "nx-file-card", afterBody = false }: {
  files: readonly FileCardItem[];
  containerClass?: string;
  itemClass?: string;
  afterBody?: boolean;
}) {
  if (!files.length) return null;
  return (
    <div class={containerClass} data-after-body={afterBody ? "true" : undefined} aria-label={t("附件")}>
      {files.map((f, i) => (
        <div key={`${f.path || f.name}-${i}`} class={itemClass} data-kind={f.kind} title={f.path || f.name}>
          <span class="nx-file-card-ico" aria-hidden="true"><FileTypeIcon kind={f.kind} /></span>
          <span class="nx-file-card-meta">
            <span class="nx-file-card-name">{f.name}</span>
            <span class="nx-file-card-sub mono">{f.ext ? `${f.ext} · ${f.size}` : f.size}</span>
          </span>
        </div>
      ))}
    </div>
  );
}

export function uploadFileCards(uploads: readonly { name: string; bytes: number }[], formatSize: (bytes: number) => string): FileCardItem[] {
  return uploads.map((f) => {
    const { ext, kind } = fileMeta(f.name);
    return { name: f.name, size: formatSize(f.bytes), ext, kind };
  });
}

/** 用户 / 派发指令正文：拆出开头图片附件计数与末尾文件附件卡片独立展示，正文按安全 Markdown 渲染 */
export function UserText({ text, clamp }: { text?: string; clamp?: boolean }) {
  const { attachments, body, files } = splitUserText(text);
  const hasBody = body.trim().length > 0;
  return (
    <>
      {attachments > 0 && (
        <div class="nx-msg-att mono" aria-label={`${t("附件")} ×${attachments}`}>
          <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M13.5 6.5 8 12a2 2 0 0 0 3 3l6-6a4 4 0 0 0-6-6L5 9a6 6 0 0 0 8.5 8.5" /></svg>
          <span>{t("附件")} ×{attachments}</span>
        </div>
      )}
      {hasBody ? <Md text={body} class="nx-doc nx-user-md" dataClamp={clamp} /> : null}
      {files.length > 0 ? <FileAttachmentCards files={files} afterBody={hasBody} /> : null}
    </>
  );
}

/** 状态一句话：只有「要你做」才铺暖底；其余是色点 + 文字（照 board.css .bdd-status） */
export function StatusLine({ tone, text, children, onClick }: { tone: StatusTone; text: string; children?: ComponentChildren; onClick?: () => void }) {
  return <div class="nx-status" data-tone={tone}>{onClick ? <button type="button" class="nx-status-text nx-status-go" onClick={onClick}>{text} ›</button> : <span class="nx-status-text">{text}</span>}{children}</div>;
}

export const NODE_STATE: Record<string, string> = { pending: "未开始", running: "进行中", done: "完成", failed: "没过", waiting: "等你", skipped: "跳过" };

/** 节点条（列表行、详情都用）：跳过的不画；compact = 列表里那种小字 */
export function Nodes({ nodes, selected, onPick, canPick }: { nodes: WorkNode[]; selected?: string; onPick?: (stage: string) => void; canPick?: (n: WorkNode) => boolean }) {
  const shown = nodes.filter((n) => n.state !== "skipped");
  if (!shown.length) return null;
  return (
    <div class="nx-nodes" role={onPick ? "tablist" : undefined}>
      {shown.map((n, i) => {
        const label = n.stage === "ship" ? "PR" : n.label;
        const pickable = !!onPick && !!n.stage && (!canPick || canPick(n));
        const title = `${t(label)} · ${t(NODE_STATE[n.state] || n.state)}${n.model ? ` · ${n.model}` : ""}`;
        return (
          <Fragment key={`${n.stage || n.label}-${i}`}>
            {i > 0 && <span class="nx-node-arrow" aria-hidden="true">›</span>}
            {onPick
              ? <button type="button" class="nx-node" data-state={n.state} data-on={selected === n.stage ? "true" : undefined} disabled={!pickable} title={title} onClick={() => n.stage && onPick(n.stage)}><i />{t(label)}{(n.n || 0) > 1 && <span class="nx-node-n">×{n.n}</span>}</button>
              : <span class="nx-node" data-state={n.state} title={title}><i />{t(label)}</span>}
          </Fragment>
        );
      })}
    </div>
  );
}

/** 会话里的图片：只放行 daemon 自己的两个只读图片仓；点开看原图（新窗口，同源接口） */
export function MsgImages({ urls }: { urls?: string[] }) {
  const safe = (urls || []).map(safeTaskImageUrl).filter(Boolean);
  if (!safe.length) return null;
  return (
    <div class="nx-imgs">
      {safe.map((u) => <a class="nx-img" href={u} target="_blank" rel="noopener" key={u}><img src={u} alt={t("任务图片")} loading="lazy" /></a>)}
    </div>
  );
}

/** 一行小字的出错数：标红，常驻（规则 12：折叠省的是过程不是结果） */
export function ErrCount({ n }: { n: number }) {
  return n ? <span class="nx-err">⚠ {t("{0} 出错", n)}</span> : null;
}
