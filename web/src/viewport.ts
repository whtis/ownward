// 窄屏软键盘（W5）：iOS Safari / 安卓 Chrome 弹键盘时布局视口不缩，贴底的输入框（Composer）会被键盘盖住。
// 用 visualViewport 算出被键盘占掉的高度写进 --kb-inset，壳的高度减掉它（app.css），键盘开着时底部导航收起，输入框贴着键盘上沿。
// 纯函数 keyboardInset 有单测（viewport.test.ts）。
/** 手机（≤ 640）：列表页就是列表页，不自动跳进一件事；Esc / 返回从一件事回列表（router.ts backPlace、app.tsx escBack、WorkPage 默认选中都看它） */
export const isPhone = () => typeof matchMedia === "function" && matchMedia("(max-width: 640px)").matches;
export function keyboardInset(layoutH: number, vv: { height: number; offsetTop: number } | null | undefined): number {
  if (!vv) return 0;
  const inset = Math.round(layoutH - vv.height - vv.offsetTop);
  // 小于 80px 的差是地址栏伸缩 / 缩放误差，不当键盘
  return inset >= 80 ? inset : 0;
}

let bound = false;
export function bindViewport(win: Window = window) {
  const vv = (win as Window & { visualViewport?: VisualViewport }).visualViewport;
  if (bound || !vv) return;
  bound = true;
  const root = win.document.documentElement;
  const sync = () => {
    const inset = keyboardInset(win.innerHeight, vv);
    root.style.setProperty("--kb-inset", `${inset}px`);
    if (inset) root.setAttribute("data-kb", "open"); else root.removeAttribute("data-kb");
  };
  vv.addEventListener("resize", sync);
  vv.addEventListener("scroll", sync);
  sync();
}
