// 列表首屏骨架（DESIGN §11.3：加载用同尺寸骨架，不转圈、不闪烁）：来源 / 笔记 / 设置等按需页共用。样式在 app.css（.nx-skel），随主 CSS 走。
/** 列表首屏骨架（DESIGN §11.3：同尺寸、不转圈、不闪）：rows 行，每行三段灰条，宽度错落 */
export function ListSkeleton({ rows, label, variant }: { rows: number; label: string; variant?: "row" | "two" }) {
  return (
    <div class="nx-skel" role="status" aria-label={label} data-variant={variant || "row"}>
      {Array.from({ length: rows }, (_, i) => <div key={i} class="nx-skel-row"><i /><i style={`width:${[62, 48, 74, 55, 68, 40, 58, 70][i % 8]}%`} /><i /></div>)}
    </div>
  );
}
