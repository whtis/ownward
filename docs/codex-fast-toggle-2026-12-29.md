# Codex Fast 直接开关交付记录

本次为独立任务，分支 `ownward/20261229-w828`。交付止于本地提交与交付放行卡，由用户选择预发布、上线或开 PR。

## 交互与修改位置

- `web/src/work/Composer.tsx`：Codex 新会话、主助手和已有会话输入区的模型旁常驻「默认 Fast」。单击开启/关闭，不打开设置或弹窗。
- `web/src/new/CodexFastToggle.tsx`、`codex-fast.ts`：共用开关与保存逻辑。开启使用强调色、浅色背景和勾号，关闭恢复中性色；悬停保持开启色。支持键盘 Enter/Space、`role="switch"`、`aria-checked`、焦点框与状态描述。手机目标高 44px。
- `web/src/EngineTuplePicker.tsx`：原跳转设置入口也换成同一个直接开关。设置页仍保留「跟随 CLI / 标准 / Fast」。
- `web/src/new/catalog.ts`：共享保存后的真实状态，拒绝保存前发起的旧目录回包覆盖新状态。
- 设置草稿跨页面保留；快捷开关保存后沿用 digest 冲突保护，旧草稿不会自动覆盖新配置。保存中所有 Codex 输入区暂缓发送，包含分叉首句；失败保持真实值并提示。

## 核实的作用范围与参数

沿用 `providers.codex.serviceTier` 的全局新会话与分叉默认语义。开写入 `priority`，关明确写入 `default`，均通过现有 `POST /api/config` 原子持久化，不写 CLI 配置。设置页可恢复 `auto`。模型能力未知或不支持时不允许开启；已开启可关闭。CLI 档位未知但目录确认模型支持时，可明确开启。

配置 schema 的生效范围仍为 `next-session`。Codex adapter 在新线程传 `--service-tier priority/default`，分叉首轮使用既有兼容参数 `--config service_tier=…`；续聊不覆盖线程档位，显式继承父档位的分叉保持原优先级。已有线程的 Fast 标识仍读取线程原生记录，与默认开关独立。

## 验证证据

- `./verify.sh`：通过，3364 项测试；根与 Web 类型检查通过；daemon 冷启动 167ms；核心 API、静态路由、缓存和路径越界探测通过。
- 构建预算：main.js 81,910 B / gzip 28,260 B；首屏 JS gzip 78,876 B，均在现有预算内。
- 专项 `web/src/new/codex-fast-dom-smoke.test.ts`：最终 16 项通过、168 个断言。覆盖真实请求体、CLI 默认、失败、重复点击、同步、设置旧草稿、乱序回包、配置冲突、主界面入口及新会话/分叉首句的保存等待。
- 设置 DOM 回归 6 项通过；最后布局调整后再次运行开关 DOM 16 项、主助手 DOM 25 项，均通过。
- 现有配置、目录、线程档位与 Codex adapter 契约测试随完整验证通过，覆盖新线程、续聊、分叉和父档位继承的参数行为。
- 本机 Google Chrome 28/28 检查通过：点击不导航/不弹窗、悬停开启色、键盘、设置双向同步、保存失败与禁发、线程档位独立、深色、320/375/390/760/1040/1440px、英文超长型号。模型与按钮间距 4px，手机触控高 44px，无横向溢出或 console error。
- 独立评审通过。评审发现的未知档位不可开启、分叉首句抢先发送，以及 Chrome 发现的悬停色覆盖、按钮间距问题均已修复并复测。

Chrome 使用真实 Composer、SettingsPage 和全站 CSS，API 使用隔离模拟，未修改生产配置。当前机器的临时证据在 `/tmp/ownward-fast-browser-w828/`（`results.json`、截图及复跑脚本），完整验证输出在 `/tmp/ownward-w828-verify.log`。

## 未验证项

未发起真实付费模型请求，未验证服务端实际加速、速度或计费；既有 Runner 配置文件热重载含 80ms 防抖，未对保存后首轮的跨进程加载时序作实测保证。本次仅改 Web 与使用同一前端的桌面壳，未给原生 iOS/Android 增加开关，也未做原生客户端安装验收。尚未运行 `:4519` 预发布或生产发布，留待交付放行。
