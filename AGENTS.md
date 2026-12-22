# Ownward 开发与配置

Ownward 是 macOS 上事件驱动的个人工作台。Bun / TypeScript daemon 将事件分流为 Action，将过程记录写入 Markdown vault；Runner 管理引擎会话。工作台默认位于 `http://127.0.0.1:4517/`。飞书、GitHub、Gmail 与股票源默认关闭。

## 开发与验证

- 改 Ownward 代码前先读 [SELF.md](SELF.md) 的架构、修改守则与已知陷阱。各层接口见 [ARCHITECTURE.md](ARCHITECTURE.md)。
- 生产 Runner 与 daemon 直接运行主仓库的 `master`。每个改动使用独立 git worktree 和分支，在其中改代码、补单测、运行 `./verify.sh` 并提交。
- 改前端先读 [web/DESIGN.md](web/DESIGN.md)，派前端任务时把这条要求写在首句。验证包括 Web 单测、在 `web/` 下独立进程运行的 DOM 冒烟、根与前端类型检查、构建预算、daemon 冷启动与路由探活。
- iOS / Android 版本号、检查更新、设置页署名与仓库链接遵循[客户端约定](docs/app-guidelines.md)。公开导出保留 Tis Wu 的署名和链接。

## 配置与参考

个性化配置写入本机 `config.json`，只覆盖需要的键。它由顶层 `install.sh` 生成，优先于进 git 的 `config.default.json`。部署指定的 `OWNWARD_V4_OVERLAY` / `OWNWARD_CONFIG_OVERLAY` 为第三层。对象递归合并，数组和标量整体替换。

- 改通知、审批、角色、派发或流水线，查[配置键](docs/configuration.md#配置键)。引擎可选型号、思考深度与额度来源见[模型目录](docs/configuration.md#模型目录与思考深度)。
- 接入飞书、GitHub、Gmail 或行情，查[开启事件源](docs/configuration.md#开启事件源)。开放远程访问前读[远程访问指南](docs/remote-access.md)。
- 调整提示词、vault 目录、Skill 提升或 Shift 排班，查[配置与运维手册](docs/configuration.md)。vault 路径以 `src/paths.ts` 为准。启用工作 / 私人分流时，公司文档草稿只能从 work 取材。
- 角色之间派工和回报见[角色协作流程](docs/collaboration-workflow.md)。服务状态、日志、安装与签名见[运维](docs/configuration.md#运维)。

## 改代码与发布流程

默认在隔离分支提交并验证后运行 `own stage --ship --ref <分支>`。若修改的是 `scripts/stage.sh` 本身，用当前 worktree 的 `bash scripts/stage.sh --ship --ref <分支>`。命令串行使用 `../dev`，运行 `./verify.sh`，生成隔离配置和 staging vault，启动 `:4519` 的 Runner 与 daemon，检查核心 API、Runner socket 以及无头 Chrome 真页面。全部通过后才快进 `master`、推送并事务化升级生产服务。

按用户指定的交付范围收尾。仅要求分支验收时停在本地提交；要求预发布点检时执行 `own stage --ref <分支>`，待用户确认后再 `own stage promote`。并行发布会自动排队，已有预览与 `--reset` 的语义见[多分支并发发布](docs/configuration.md#多分支并发发布)。

仅改配置或手工重装时，在主仓库根目录运行顶层 `bash install.sh`，由它配对升级 Runner 与 daemon。单独执行 `launchd/install.sh` 或只 kickstart daemon 会导致两者版本不一致。

## Agent 作业红线（改配置也要遵守）

1. `config.json`、`prompts/owner.md`、`data/secrets/` 永不提交进 git
2. `server.ts` 的 Host+Origin 校验是 localhost API 仅有的 CSRF/DNS-rebinding 防线，不能移除
3. vault 写入越界校验必须用 `startsWith(VAULT_ROOT + "/")`（带斜杠），不能放松
4. 四道人工审批门不能自动化掉：evolve 上线 / routine 草稿写入 / memory 候选合并 / staged 预制草稿外发（发送永远需要人工点击）
   - 例外一（2026-10-25 用户拍板，2026-12-16 扩展至 `work` 与 `private` 双侧并收紧证据门）：每日提取中证据能在当天**单条同项目**本人会话收割/任务里逐字找到、未改写数值/极性且与已有决策无冲突的**项目决策**——即我自己开发时做的决定——
     直接记入 `projects/<slug>/decisions.md`（带 `<!-- auto:id -->` 标记、精确判重、相似冲突一律退回候选、角色页「最近自动记入」14 天内可一键撤销）。
     别人消息里的、对话里存的、排查纠正、角色原则、冲突决策、memory/ 下的人物承诺目标，仍然只能走候选
   - 例外二（2026-12-16 用户拍板）：项目自动现状快照写入独立的 `projects/<slug>/status.md`（`managed: true`，仅基于可验证的主干已合入提交与已完成收割/任务记录确定性生成，可重建、可按全局 `memory.autoStatus.enabled` 或单项目暂停关闭；笔记接口服务端只读拦截、检测到外部 Obsidian 手改自动暂停覆写；绝不改动人工维护的 `README.md` / `decisions.md` / `operations.md` 与未审候选）
   - 候选晋升/丢弃/批量记入、自动决策撤销与自动现状刷新/开关接口均纳入 `server.ts` 的 `isHumanOnlyRoute` 服务端人工门禁
   - evolve 存量卡带「上线 / 不上线」，进那件事的请求坞；处理器（`src/choice-handlers.ts`）仍只认 web / lark / mobile 入口（`api` / `vertical` 来源一律 403），V4 移除自演进快照后「上线」显式拒绝且不关卡，「不上线」记 notice 并正常关卡
5. `verify.sh` 的 `tsc --noEmit` 不能删（bun 不做类型检查）
6. 代码发布必须走上述发布流程。只有隔离分支提交通过 `:4519` 预发布与无头 Chrome 冒烟验证后才可上生产。
