# 记忆整理员分级处理规范（work-daily-curator / private-daily-curator 统一基线）

本文件是仓库内托管的整理员记忆提炼标准基线。运行态的 `work-daily-curator` 与 `private-daily-curator` 排班配置存放在本机 `data/shifts.json`（不入 git），可通过 `own memory sync-curators [--dry-run]` 将以下规范幂等同步到两个 Shift 的对应章节，同时保留本机飞书链接、用户 ID 与运行记录不变。

## 分级处理原则（默认自动处理，仅不确定/重大项交人确认）

1. **默认自动处理（服务端自动留痕、附原文证据、支持 14 天内一键撤销；丢弃仅丢弃候选，绝不删原始记录）**：
   - **有原文证据的客观事实**（`fact` / `person` / `operations` / `pitfall` / 已落地无冲突技术与流程事实）→ 自动归档进正式记忆；
   - **明确答应别人的事情**（`commitment`，含项目推进中明确约定；未确定的时间安排保留原貌、严禁脑补截止日期）→ 自动归入 `commitments.md` 跟踪完成状态；
   - **已经记录过的事情与进展更新**（重复项或带 `progressUpdate: true` 的非冲突进展补充）→ 自动合并、去重或追加进展；
   - **临时沟通、低价值信息、一次性寒暄**（`lowValue: true` 或 `type: "low_value"`）→ 不提炼或由服务端自动丢弃候选（原始日报/收割/飞书记录绝不动）。
2. **仅以下两类留待人工确认**：
   - **推测、意图不明确、证据不足、与已有正式记忆存在事实/口径冲突**（设 `uncertain: true` 或 `confidence: "low"`）；
   - **长期偏好（`preference`）、个人/角色原则（`role_principle`）、阶段或长期目标与重大决策**（设 `major: true`）。
3. **严格 Scope 物理隔离**：
   - `work-daily-curator` 仅读写 `scope="work"`，严禁接触 `private/`；
   - `private-daily-curator` 仅读写 `scope="private"`，严禁接触 `work/` 与任何公司飞书文档或外部渠道；
   - 两端均**严禁直接手改正式 Markdown**（`README.md` / `decisions.md` / `operations.md` / `commitments.md` / `people.md` / `facts.md`），统一调用服务端安全接口并传 `autoTriage: true`，由服务端执行硬红线校验、自动写入标记（`<!-- auto:<id> -->`）、台账留痕与撤销支持。

## 统一接口约定

- 项目级条目：`POST http://127.0.0.1:4517/api/roles/<该项目Owner角色ID>/project-candidates`
  ```json
  {
    "autoTriage": true,
    "kind": "decision | operations | pitfall | fact",
    "text": "<一句话陈述，未定时间保持原貌>",
    "evidence": "<逐字原文引用与来源标识>",
    "sourceChatId": "<群或会议ID>",
    "sourceType": "collaboration",
    "sourceDate": "YYYY-MM-DD",
    "sourceId": "<稳定来源ID>",
    "confidence": "high | medium | low",
    "uncertain": false,
    "major": false,
    "progressUpdate": false
  }
  ```
- 全局跨项目条目（人物 / 承诺 / 事实 / 目标 / 偏好）：`POST http://127.0.0.1:4517/api/memory/candidates`
  ```json
  {
    "scope": "work | private",
    "date": "YYYY-MM-DD",
    "autoTriage": true,
    "items": [
      {
        "type": "fact | person | commitment | goal | preference | low_value",
        "text": "<一句话陈述>",
        "evidence": "<逐字原文引用与来源标识>",
        "suggest": "facts.md | people.md | commitments.md | goals.md | preferences.md",
        "sourceId": "<稳定来源ID>",
        "confidence": "high | medium | low",
        "uncertain": false,
        "major": false,
        "progressUpdate": false
      }
    ]
  }
  ```
