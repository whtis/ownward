# 共享只读详情页（额度说明 / 模型能力详情 / 会话分叉说明）验收记录

2026-12-30 · 复现基线与配套文档：[多端架构审计](multi-client-audit-2026-12-30.md)、[草稿模型对比试点](draft-model-results.md)、[会话迁移可行性实测](session-migration-feasibility-2026-12-30.md)。

## 范围与安全边界

在保留首个试点 `labs.draftModelPage`（草稿模型对比）完全独立的前提下，新增独立实验室开关 `labs.sharedInfoPages`（默认 `false`，热生效无需重启），复用「主机生成无脚本 HTML 片段 + 三端严格白名单沙箱承载」边界，接入三张纯只读共享页，并同步拉齐移动端会话分叉 `inheritCodexServiceTier` 能力与默认 Fast 开关：

1. **额度说明**（`GET /api/providers/quota-guide-page?v=1&lang=zh|en[&provider=claude|codex|agy]`）：由主机读取实时订阅额度窗口、时区与账号隔离规则（含 Codex `nonDefaultAccount`、AGY `Gemini` / `Claude/GPT` 分组及按需探测策略、订阅额度与 `ctx` 上下文区分），按 `/api/usage` 可选字段 `quotaGuidePage: "v1"` 协商开启。
2. **模型能力详情**（`GET /api/providers/model-capabilities-page?v=1&lang=zh|en[&provider=claude|codex|agy|codebuddy|pi]`）：由主机读取实时 CLI 探测目录（展示名、slug、思考深度、默认型号/CLI 默认、上下文窗口、Codex `serviceTier` 与 Fast 支持、同引擎就地切换 vs 跨引擎接力说明），按 `/api/providers/catalog` 可选字段 `sharedInfoPages.modelCapabilities: "v1"` 协商开启。
3. **会话分叉说明**（`GET /api/providers/fork-guide-page?v=1&lang=zh|en[&provider=codex|claude|pi][&tier=priority|default]`）：由主机统一生成上下文继承与不打断原会话、共用工作目录文件冲突警示、Codex `inheritCodexServiceTier`（Fast / 标准）继承与 `SESSION_FORK_TIER_CHANGED` 校验、以及不可分叉边界说明，按 `/api/dev/messages` 可选字段 `forkGuidePage: "v1"` 与 `/api/providers/catalog` 的 `sharedInfoPages.forkGuide: "v1"` 协商开启。iOS 与 Android 分叉确认弹窗已同步补齐可选 `inheritCodexServiceTier` 参数，消除此前手机端只传 `id` 的跨端缺口。

安全约束比首个交互试点更窄：
- **零链接、零脚本、零表单、零属性**：只允许固定 `<style>...</style>`（拒绝 `@import`、`url(`、`\`、`<`）与无属性排版标签 `main / h1 / h2 / p / strong / span / small / section`，**拒绝所有 `<a>` 链接**，嵌套深度 ≤ 16，总字节严格 `< 64 KiB`（超限 `422`）。
- **无客户端桥与零跳转**：HTTP `Cache-Control: no-store`、`X-Content-Type-Options: nosniff`；Web 使用 `sandbox="allow-same-origin"`（无 `allow-scripts`）+ `default-src 'none'` CSP，且将 `DraftModelPage` 与 `HostInfoPage` 改为点击时动态 `import()` 懒加载，`main.js` 保持在 `80 KB` 预算以内；iOS 使用 `.nonPersistent()` `WKWebView` 且取消所有非 `about:blank` 导航；Android 使用 `data:` Base64 + `blockNetworkLoads = true` + 拒绝全部 `shouldOverrideUrlLoading`。
- **回退**：在「设置 → 实验室」关闭「共享只读详情页」，接口立刻返回 `404`、能力字段消失，原有额度读数与模型选择器完全不变。

## 契约样例与单元测试

三份生产渲染器生成的共用契约样例：
- [quota_guide_page.json](../test/contract/payloads/quota_guide_page.json)
- [model_capabilities_page.json](../test/contract/payloads/model_capabilities_page.json)
- [fork_guide_page.json](../test/contract/payloads/fork_guide_page.json)

| 端 / 层 | 自动化验证 | 结果 |
| --- | --- | --- |
| 后端路由与鉴权 | `src/shared-info-pages.test.ts`、`src/labs.test.ts`、`src/config/coverage.test.ts` | 通过（三张只读页远程 401 鉴权、404/405/406/400/422、provider/tier 白名单、热启停与 HTML 转义） |
| Web 工作台与 DOM | `web/src/new/shared-info-pages-dom-smoke.test.ts`、`web/src/i18n-coverage.test.ts`、`scripts/shared-pages-smoke.ts` | 通过（真实 Chrome `1280×800` / `375×800` / `320×568` 对三张共享页均完成 `0 → A → A+B → 0`、`bad/off` 降级、`old/v2` 隐藏、零业务写入，`main.js` 保持 `81,542 B`） |
| iOS 单元与合流联调 | `clients/ios/OwnwardTests/`（含 `HostInfoPageTests`、`ForkAndQuotaTests`、`CodexFastTests`、`LangCoverageTests`）+ `clients/ios/pilot-smoke/run.sh` | 通过（合流移动端默认 Fast 后全套 Swift 单测通过，验证三份契约样例解码、`devForkBody` 档位参数、`forkGuide` URL 白名单与双语覆盖） |
| Android 单元与合流联调 | `clients/android/`（340 项 JVM 单测，含 `HostInfoPageTest`、`OwnwardClientHandoffTest`、`SessionForkTest`、`CodexFastTest`、`LangCoverageTest`）+ `:app:assembleDebug` | 通过（合流移动端默认 Fast 后 340 项单测与联合 Debug APK 构建全绿，覆盖三份契约样例解码、`inheritCodexServiceTier` 序列化与 `HostWebViewRuntime` 后台线程预热） |
| Windows Rust 门禁 | `cargo test --no-default-features`、`cargo check --bins`、`cargo test --lib` | 通过 |

## 复跑命令

```sh
bun test --timeout 30000 "$PWD/src/shared-info-pages.test.ts" "$PWD/src/labs.test.ts" "$PWD/src/config/coverage.test.ts"
(cd web && bun test --timeout 30000 src/new/shared-info-pages-dom-smoke.test.ts)
bun run build:web && bun scripts/shared-pages-smoke.ts
(cd clients/ios && bash build.sh --test)
bash clients/ios/pilot-smoke/run.sh
(cd clients/android && ./gradlew :app:testReleaseUnitTest :app:assembleDebug)
python3 clients/android/shared-info-smoke.py emulator-5554 "$TMPDIR/ownward-shared-info-$$"
```
