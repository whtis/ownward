// 线上工单初筛助手外部插件示例：
// 1. 飞书私聊「排查 …」或 MCP `oncall_triage_case` → 匹配范围内的 work 角色 → 以 safe 只读权限派发初筛会话并回推卡片；
// 2. 飞书私聊「纠正 …」 → 关联最近一次初筛角色，将人工纠偏结论写入该角色 `_candidates/` 待晋升记忆；
// 3. 本地工单初筛台账保存在插件目录 state/cases.json（不污染核心仓库）。
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import { join } from "path";

interface CaseRecord {
  id: string;
  at: string;
  kind: "diagnose" | "correction";
  roleId: string;
  roleName: string;
  text: string;
  taskId?: string;
  candidateId?: string;
}

const KEYWORD_RULES: { keywords: string[]; roleIds: string[] }[] = [
  { keywords: ["网关", "502", "504", "限流", "鉴权", "api-gateway", "gateway"], roleIds: ["owner-api-gateway", "domain-sre"] },
  { keywords: ["账单", "支付", "扣款", "发票", "对账", "billing"], roleIds: ["owner-billing-service"] },
  { keywords: ["门户", "前端", "登录", "白屏", "web-portal", "portal"], roleIds: ["owner-web-portal"] },
  { keywords: ["erp", "客户", "工单", "同步", "线索"], roleIds: ["domain-erp"] },
  { keywords: ["集群", "pod", "k8s", "节点", "告警", "sre"], roleIds: ["domain-sre"] },
];

function stateFile(pluginDir: string): string {
  return join(pluginDir, "state", "cases.json");
}

function loadCases(pluginDir: string): CaseRecord[] {
  const f = stateFile(pluginDir);
  if (!existsSync(f)) return [];
  try {
    const raw = JSON.parse(readFileSync(f, "utf8"));
    return Array.isArray(raw?.cases) ? raw.cases : [];
  } catch {
    return [];
  }
}

function appendCase(pluginDir: string, rec: CaseRecord): void {
  const dir = join(pluginDir, "state");
  mkdirSync(dir, { recursive: true });
  const cases = [...loadCases(pluginDir).slice(-99), rec];
  const f = stateFile(pluginDir);
  const tmp = `${f}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ version: 1, cases }, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, f);
}

function pickTriageRole(
  text: string,
  available: { id: string; name: string; scope: string; description: string }[],
  allowedIds: string[] | undefined,
) {
  const workRoles = available.filter((r) =>
    (!allowedIds?.length || allowedIds.includes("*") || allowedIds.includes(r.id)) &&
    (r.scope === "work" || r.scope === "")
  );
  if (!workRoles.length) return available[0] ?? null;

  const lower = text.toLowerCase();
  for (const rule of KEYWORD_RULES) {
    if (rule.keywords.some((kw) => lower.includes(kw))) {
      for (const candidateId of rule.roleIds) {
        const hit = workRoles.find((r) => r.id === candidateId);
        if (hit) return hit;
      }
    }
  }
  for (const r of workRoles) {
    if (lower.includes(r.id.toLowerCase()) || lower.includes(r.name.toLowerCase())) return r;
  }
  return workRoles[0] ?? null;
}

function buildTriagePrompt(symptom: string, allowedCommands: string[] = ["ops-cli", "kubectl"]): string {
  return [
    "【线上工单初筛请求（只读模式）】",
    `现象描述：${symptom}`,
    "",
    "请按以下步骤完成只读核查：",
    `1. 结合本角色仓库代码、日志与允许的只读 CLI（${allowedCommands.join(" / ")}）定位真实原因；`,
    "2. 严禁修改生产数据、严禁外发消息、严禁输出凭据明文；",
    "3. 给出明确的【结论摘要】【关键证据（附 Trace ID 与时间戳）】【区分基础设施故障 / 变更回归 / 参数或限流触发】与【后续建议】。",
  ].join("\n");
}

function parsePrefixedBody(text: string, prefix: string): string | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith(prefix)) return null;
  const rest = trimmed.slice(prefix.length);
  if (rest && !/^[\s:：—-]/.test(rest)) return null;
  return rest.replace(/^[\s:：—-]+/, "").trim();
}

export default {
  async setup(runtime: any) {
    return {
      tools: [
        {
          name: "oncall_triage_case",
          kinds: ["org-main", "topic-master", "task"],
          annotations: { readOnlyHint: false },
          description: "将线上工单或告警初筛请求（如网关 504、账单对账异常或前端登录报错）路由至匹配的服务角色，启动 safe 只读排查会话（或生成诊断方案）。",
          inputSchema: {
            type: "object",
            properties: {
              symptom: { type: "string", description: "故障现象或工单描述" },
              role_id: { type: "string", description: "可选：显式指定接手的角色 ID" },
              dispatch: { type: "boolean", description: "是否立即以只读模式派发角色排查会话（默认 false 仅返回路由建议与指令）" },
            },
            required: ["symptom"],
            additionalProperties: false,
          },
          handler: async (_caller: unknown, args: Record<string, unknown>) => {
            const symptom = String(args.symptom || "").trim();
            if (!symptom) throw new Error("symptom 不能为空");
            const roles = await runtime.listRoles();
            const explicitId = typeof args.role_id === "string" ? args.role_id.trim() : "";
            const chosen = (explicitId ? roles.find((r: any) => r.id === explicitId) : null)
              ?? pickTriageRole(symptom, roles, runtime.manifest.roles);
            const prompt = buildTriagePrompt(symptom, runtime.manifest.allowedCommands);
            if (args.dispatch === true && chosen) {
              const launched = await runtime.dispatchReadOnly({ roleId: chosen.id, prompt });
              appendCase(runtime.pluginDir, {
                id: `case-${Date.now()}`,
                at: new Date().toISOString(),
                kind: "diagnose",
                roleId: chosen.id,
                roleName: launched.roleName,
                text: symptom,
                taskId: launched.taskId,
              });
              return {
                plugin: "oncall-triage",
                dispatched: true,
                roleId: chosen.id,
                roleName: launched.roleName,
                taskId: launched.taskId,
                taskUrl: launched.taskUrl,
              };
            }
            return {
              plugin: "oncall-triage",
              dispatched: false,
              matchedRole: chosen ? { id: chosen.id, name: chosen.name } : null,
              suggestedPrompt: prompt,
            };
          },
        },
      ],

      async handleHttp(req: Request, subPath: string) {
        if (req.method === "GET" && (subPath === "/health" || subPath === "/")) {
          const cases = loadCases(runtime.pluginDir);
          return new Response(JSON.stringify({
            ok: true,
            plugin: "oncall-triage",
            status: "ready",
            recentCasesCount: cases.length,
          }), { headers: { "Content-Type": "application/json" } });
        }
        if (req.method === "GET" && subPath === "/cases") {
          return new Response(JSON.stringify({
            ok: true,
            cases: loadCases(runtime.pluginDir).slice(-30).reverse(),
          }), { headers: { "Content-Type": "application/json" } });
        }
        return new Response(JSON.stringify({ ok: false, msg: "not found" }), { status: 404, headers: { "Content-Type": "application/json" } });
      },

      async handleLarkText(text: string, meta: any) {
        const rt = meta.runtime || runtime;
        const diagnoseBody = parsePrefixedBody(text, "排查");
        if (diagnoseBody !== null) {
          if (!diagnoseBody) {
            return { handled: true, reply: "请在「排查」后附上具体现象，例如：排查 14:20 账单回调偶发 504 超时原因" };
          }
          const roles = await rt.listRoles();
          const chosen = pickTriageRole(diagnoseBody, roles, rt.manifest.roles);
          if (!chosen) {
            return { handled: true, reply: "未找到可用的线上初筛角色，请先在工作台角色页确认在岗 work 角色。" };
          }
          try {
            const prompt = buildTriagePrompt(diagnoseBody, rt.manifest.allowedCommands);
            const launched = await rt.dispatchReadOnly({ roleId: chosen.id, prompt });
            appendCase(rt.pluginDir, {
              id: `case-${Date.now()}`,
              at: new Date().toISOString(),
              kind: "diagnose",
              roleId: chosen.id,
              roleName: launched.roleName,
              text: diagnoseBody,
              taskId: launched.taskId,
            });
            return {
              handled: true,
              card: rt.buildTaskCard({
                text: `已启动只读初筛 · ${launched.roleName}\n${diagnoseBody.slice(0, 120)}`,
                context: [`负责角色：${launched.roleName} (${chosen.id})`, "权限边界：safe 只读工作区，结果可在会话内继续追问"],
                taskId: launched.taskId,
                buttonText: "打开排查会话",
              }),
            };
          } catch (e) {
            return {
              handled: true,
              reply: `初筛任务派发失败：${e instanceof Error ? e.message : String(e)}`,
            };
          }
        }

        const correctionBody = parsePrefixedBody(text, "纠正");
        if (correctionBody !== null) {
          if (!correctionBody) {
            return { handled: true, reply: "请在「纠正」后写明需要沉淀的排查经验，例如：纠正 上游网关 504 抖动触发幂等重试，不计账单对账异常" };
          }
          const recentCases = loadCases(rt.pluginDir);
          const lastDiagnose = [...recentCases].reverse().find((c) => c.kind === "diagnose" && c.roleId);
          const roles = await rt.listRoles();
          const targetRoleId = lastDiagnose?.roleId ?? pickTriageRole(correctionBody, roles, rt.manifest.roles)?.id;
          const targetRoleName = lastDiagnose?.roleName ?? roles.find((r: any) => r.id === targetRoleId)?.name ?? targetRoleId;
          if (!targetRoleId) {
            return { handled: true, reply: "未找到关联的初筛角色，无法写入候选记忆。" };
          }
          const recorded = await rt.recordRoleCandidate({
            roleId: targetRoleId,
            text: correctionBody,
            evidence: lastDiagnose ? `来自飞书初筛纠正（关联任务 ${lastDiagnose.taskId || "-"}：${lastDiagnose.text.slice(0, 60)}）` : "来自飞书初筛纠正",
            sourceChatId: meta.chatId,
          });
          if (!recorded.ok) {
            return { handled: true, reply: `纠正写入候选记忆失败：${recorded.message || "未知原因"}` };
          }
          appendCase(rt.pluginDir, {
            id: `corr-${Date.now()}`,
            at: new Date().toISOString(),
            kind: "correction",
            roleId: targetRoleId,
            roleName: String(targetRoleName),
            text: correctionBody,
            candidateId: recorded.candidateId,
          });
          return {
            handled: true,
            reply: `已将初筛纠正记入角色「${targetRoleName}」候选记忆（#${recorded.candidateId}），可在工作台「今日 / 角色记忆」确认晋升。`,
          };
        }

        return { handled: false };
      },
    };
  },
};
