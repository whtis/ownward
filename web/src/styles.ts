// 全站样式的唯一清单：只有入口 main.tsx 引它，打包出一份 main.css，index.html 直接 <link>。
//
// 为什么集中在这里、组件里不许 import CSS：Bun 的 --splitting 会把「按需 chunk 里 import 的 CSS」另拆成 chunk-*.css，
// 运行时没有任何东西去加载它（壳只 <link> main.css），页面就缺样式（2026-11-04 dock.css 实撞）。
// 页面和组件按路由拆成 chunk 以后，几乎每个组件都在某个 chunk 里，所以样式一律从入口带出；styles.test.ts 守这条。
//
// 顺序就是层叠顺序（后写的同权重规则赢）：照拆分前 main.css 里的先后排，新增样式加在末尾或紧跟它的同类后面。
import "./app.css";
import "./work/panel.css";
import "./share/share.css";
import "./work/work.css";
import "./work/conversation.css";
import "./work/local-file.css";
import "./side-pane/side-pane.css";
import "./work/dock.css";
import "./work/gaps.css";
import "./work/collaboration.css";
import "./new/new.css";
import "./today/today.css";
import "./today/compare.css";
import "./today/memory-review.css";
import "./calendar/calendar.css";
import "./settings/settings.css";
import "./settings/structured.css";
import "./settings/boss.css";
import "./palette/palette.css";
import "./notify/notify.css";
import "./sources/sources.css";
import "./notes/notes.css";
import "./library/library.css";
import "./pr/pr.css";
import "./roles/roles.css";

import "./role-workspace/workspace.css";
import "./assistant/assistant-today.css";
import "./plugins/plugins.css";
import "./rooms/rooms.css";
import "./lark/lark-bots.css";
import "./layout/split.css";
import "./v4-polish.css";
