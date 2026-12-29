type Box = Pick<DOMRect, "left" | "right" | "top" | "bottom">;
type Point = { left: number; top: number };

const gap = 8;
const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(n, max));

// 触控按钮上下各扩 8px，保留 44×44 的点击范围，底色不用盖住下一行。
export function selectionSize(quote: boolean, touch: boolean) {
  return { width: (touch ? 44 : 30) * (quote ? 2 : 1) + 2, height: 30, hitPad: touch ? 8 : 0 };
}

/** 固定跟随阅读顺序的选区末尾。行尾放不下才贴在选字右下方。 */
export function selectionPosition(
  bounds: Box, selection: Box[], trailingRects: () => Box[], { width, height, hitPad }: ReturnType<typeof selectionSize>,
): Point | null {
  const left = bounds.left + gap, right = bounds.right - gap, top = bounds.top + gap, bottom = bounds.bottom - gap;
  if (right - left < width || bottom - top < height) return null;
  const visible = (r: Box) => r.right > r.left && r.bottom > r.top && r.bottom > bounds.top &&
    r.top < bounds.bottom && r.right > bounds.left && r.left < bounds.right;
  const lines = selection.filter(visible);
  const last = lines.at(-1);
  if (!last) return null;

  // 工具栏比一行字高。只沿末行中线量到行尾，避免相邻列表项把它推远。
  const mid = (last.top + last.bottom) / 2;
  let end = last.right;
  for (const r of trailingRects()) {
    if (r.top <= mid && mid < r.bottom && r.right > r.left) end = Math.max(end, r.right);
  }

  function atEnd(line: Box, x: number): Point | null {
    if (x + width > right) return null;
    let y = clamp((line.top + line.bottom - height) / 2, top, bottom - height);
    // 折行时，选区起点左侧还有未选的正文，不能把按钮挤回上一行。
    for (const r of lines) {
      if (r.right <= x) continue;
      if (r.bottom <= line.top) y = Math.max(y, r.bottom + Math.max(2, hitPad));
      else if (r.left < x + width && r.top < y + height + hitPad) return null;
    }
    return y + height <= bottom ? { left: x, top: y } : null;
  }
  const beside = atEnd(last, end + gap);
  if (beside) return beside;

  const align = (r: Box) => clamp(r.right + gap, left, right - width);
  const below = lines.reduce((y, r) => Math.max(y, r.bottom), last.bottom) + gap;
  if (below + height <= bottom) return { left: align(last), top: below };

  // 仅在贴底时翻到选区右上方。选区高过视口时取最近能放下的选中行尾。
  const above = lines.reduce((y, r) => Math.min(y, r.top), last.top) - gap - height;
  if (above >= top) return { left: align(lines[0]), top: above };
  for (let i = lines.length - 2; i >= 0; i--) {
    const line = lines[i];
    const pos = atEnd(line, line.right + gap);
    if (pos) return pos;
  }
  return null;
}
