# ROADMAP — Ownward 演进与边界清单

> **2026-11-29（V4.0.0 状态）**：Ownward V4 已完成核心架构定稿与开源发布准备——身份与会话解耦、Active Engine First 动态引擎路由（原生支持 `agy` / `claude` / `codex` 单 CLI 开箱即用与三引擎同权 MCP 注入）、Topic × Master 多角色操盘与内联双脑推演、统一 `Shift` 定时调度、`~/.ownward/plugins/` 零 IPC 文件约定插件（含 `examples/plugins/oncall-triage` 示例），以及 `clients/{macos,ios,android}` 可选多端工作台（见 [ARCHITECTURE.md](ARCHITECTURE.md) 与 [CHANGELOG.md](CHANGELOG.md)）。
>
> 下方保留最初的「最后一公里」能力清单（已全部在 V3/V4 Web 与可选客户端闭环）与长期坚持的「明确不做」边界，防止范围膨胀。

## P0 每天都痛（先做）

- [x] **GitHub PR 工作台**：`gh pr list/view/diff/checks/review/merge` 做 PR Inspector——
      diff 分文件看、CI 状态、评论、Approve / Request changes / Merge 按钮。
      现在 review_requested 只能跳浏览器，合码是每天的高频决策，必须闭环。
- [x] **今日会议**：今日 tab 加日程列表（lark-cli calendar agenda，heartbeat 已在用）+
      一键入会链接 + 会前 10 分钟提醒进 feed。参会是明确工作项，Ownward 现在没有日程概念。
- [x] **项目启动器 + 派发控制**：常用项目收藏列表（一键派任务/开 VSCode/开 Terminal），
      派任务时可选模型（opus/sonnet）/ effort / 权限模式 / 是否 worktree。现在目录靠手输、参数全写死。
- [x] **Repo 状态栏**：引擎任务会话里直接 `git status / diff / log`、跑测试、commit、
      create PR、清理 worktree。agent 干完活，人的验收和落地不该散在 Terminal/IDE/GitHub。

## P1 一周内量级

- [x] **笔记可编辑**：笔记 tab 新建/编辑/保存 vault 内 markdown + 「追加到今日/项目日志」快捷入口。
      只读阅读器配不上"一日工作入口"。
- [x] **Gmail 补动作**：archive / 已读 / star / 搜索 / 写新邮件（附件只列出、跳 Gmail 打开）。
      ⚠️ 前置：Gmail OAuth 还没配（用户侧跑 scripts/gmail-auth.ts）。
- [x] **飞书文档链接解析**：消息里的 doc/wiki 链接自动拉标题+摘要，可打开/收藏成 Action。
      文档编辑不做（回飞书），但"这文档讲什么、要不要看"应该在 Ownward 里决策。
- [x] **研究沉淀轻量版**：URL/搜索词 → 系统 Chrome 打开；标题+URL+摘录/AI 摘要一键回填 vault。
- [x] **一日总结**：下班时点（18:30）自动聚合 feed+任务+PR+邮件 → 日报落 Obsidian + 飞书推送。
      自动收割已有，人工复盘的"收尾仪式"还没闭环。

## P2 想要再说

- [x] 股票 watchlist UI（先配 watchlist；行情+阈值提醒，接 `stock` CLI 分析）
- [x] 任务会话流式输出 + thinking + 工具结果详情；图片粘贴发给 agent
- [x] iPhone 真机（代码侧就绪：daemon listen=all + token 鉴权 + app 连接设置页；剩签名装机是用户侧动作）（Tailscale 监听 + token 鉴权 + 签名）——只做 Action 处理 + 续聊，不做完整客户端
- [x] 全局搜索（⌘K 扩展：飞书/邮件/笔记/会话跨域搜）

## 明确不做（双方一致的陷阱清单）

- ❌ 完整 IDE——repo 状态/diff/commit/PR 够了，写代码归 agent 和编辑器
- ❌ 重做飞书——群管理、富文本/表格文档编辑、审批流别碰，Action 化就好
- ❌ 重做 Gmail——triage + 少数动作；复杂搜索/规则/附件预览跳 Gmail
- ❌ 浏览器内核——系统 Chrome + 摘录回填，不内嵌半残浏览器
- ❌ 交易系统——看盘提醒可以，下单/风控/券商集成不值得个人工具维护
- ❌ AI 万能 triage——确定性 Action 准入是信任的根基，别让 AI 猜"要不要处理"
