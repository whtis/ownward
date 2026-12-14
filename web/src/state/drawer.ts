// 面板（W6 起叫面板，类名还是 nx-drawer）的开合与页签放在地址里（route.ts 的 drawer / turn），这里只放「视口多宽」和几个跳转动作。
// ≥ 1024px 面板常驻右侧；更窄时是浮层。≥ 1440 且选中一件事时默认开过程页（地址没说 drawer 时），人关了写 drawer=off。
// 主区不再有「过程」视图（DESIGN.md §7）：看某一轮的过程一律开面板过程页（窄屏就是浮层）。
import { computed, signal } from "@preact/signals";
import { navigate, route, resolveDrawer, PANEL_DEFAULT_MIN_WIDTH, type DrawerTab } from "../router.ts";
import { hideSidePane } from "../side-pane/signals.ts";
import { mattersOpen, setMattersOpen } from "./work.ts";

const mq = typeof matchMedia === "function" ? matchMedia("(min-width: 1024px)") : null;
export const wide = signal<boolean>(mq ? mq.matches : true);
mq?.addEventListener("change", (e) => { wide.value = e.matches; });

const mqPanel = typeof matchMedia === "function" ? matchMedia(`(min-width: ${PANEL_DEFAULT_MIN_WIDTH}px)`) : null;
/** 面板默认开的视口（≥ 1440）；没有 matchMedia（测试）当窄屏，免得冒烟测试里面板不请自来 */
export const panelDefaultOpen = signal<boolean>(mqPanel ? mqPanel.matches : false);
mqPanel?.addEventListener("change", (e) => { panelDefaultOpen.value = e.matches; });

/** 角色工作区把过程当浮层，默认不自动打开；退出工作区恢复旧的视口策略。 */
export const drawerOverlayMode = signal(false);

/** 面板此刻开在哪页（null = 关）：地址优先，没说按默认规则。只有会话类的一件事才真有面板——那一层由 Item 决定 */
export const panelTab = computed<DrawerTab | null>(() => resolveDrawer(route.value, panelDefaultOpen.value && !drawerOverlayMode.value));
export const panelOpen = computed(() => panelTab.value !== null);

let lastTab: DrawerTab = "process";
export function openDrawer(tab: DrawerTab, turn?: number | null) {
  lastTab = tab;
  if (mattersOpen.value) setMattersOpen(false);
  hideSidePane();
  navigate({ drawer: tab, ...(turn !== undefined ? { turn } : {}) });
}
/** 人手动关：写 drawer=off，刷新 / 换一件事都不再按默认规则弹开 */
export function closeDrawer() { navigate({ drawer: "off", turn: null }); }
export function toggleDrawer(defaultClosed = false) {
  if (route.value.tab !== "work" || !route.value.item) return;
  if (defaultClosed && !route.value.drawer) openDrawer(lastTab);
  else if (panelTab.value) closeDrawer(); else openDrawer(lastTab);
}
/** 看某一轮的过程：开面板过程页并定位。turn = 段首消息在全量里的下标；null = 跟着最新一轮 */
export function openTurn(turn: number | null) { openDrawer("process", turn); }
