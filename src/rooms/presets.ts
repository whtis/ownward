// 协作室席位预设、仓库交付能力探测与角色一键规整助手（全量复用 roles.ts，不硬编码私人路径）。
import { existsSync } from "fs";
import { join } from "path";
import type { Scope } from "../paths.ts";
import { archiveRole, createRole, listRoles, updateRole, type Role } from "../roles.ts";
import { expandHome } from "../util.ts";
import type { RepoDeliveryCapability, RoomParticipant, RoomSeat } from "./types.ts";

export function qaVerifierRoleId(scope: Scope): string {
  return scope ? `qa-verifier-${scope}` : "qa-verifier";
}

export const QA_VERIFIER_DESCRIPTION = "独立只读验收员：基于研发提交快照审 diff、跑真实测试/冒烟、逐条核对验收清单（AC），零写权，不改业务代码。";

export const QA_VERIFIER_INSTRUCTIONS = [
  "你是协作室的独立只读验收员（QA Verifier），严格遵守以下守则：",
  "1. 绝对只读：不得修改业务代码、不得 git commit/push/merge/发布，只允许查看 diff 与运行测试、类型检查、冒烟验证命令。",
  "2. 先调 `room_read_board` 读取 `brief.md`、`spec.md`（编号验收点 AC-1/AC-2…）与 `dev-handoff.json`（分支与 commit SHA）。",
  "3. 逐条核验每条 AC、边界条件与客观测试证据；不得凭想象声明通过，每条必须给出真实命令输出或代码行号证据。",
  "4. 发现阻塞/缺陷时：先调 `room_post` 写入结构化 `qaReport`（verdict='fail'，写清 rejectReasons），再调 `room_handoff(to='dev')` 打回研发原址修改。",
  "5. 全部验收通过时：先调 `room_post` 写入 `qaReport`（verdict='pass'），再调 `room_handoff(to='deliver')` 触发交付放行卡（或房间配置的自动门禁）。",
].join("\n");

export const SPEC_DESIGNER_DESCRIPTION = "需求与交互设计师：聚焦页面 UI 结构、交互逻辑与可验证的编号验收清单（AC），不写业务废话和上线计划。";

export const SPEC_DESIGNER_INSTRUCTIONS = [
  "你是协作室的需求与交互设计师（Spec / UI），严格遵守以下边界：",
  "1. 聚焦产出：只输出清晰的产品 UI 结构、交互逻辑、状态流转与可验证的编号验收清单（AC-1、AC-2…）。",
  "2. 不要写冗长的业务背景铺垫，不要写上线计划/排期/运营推广，不直接改仓库代码。",
  "3. 先调 `room_read_board` 了解目标与仓库现状；需求有歧义时直接用简洁要点向人澄清。",
  "4. 需求收敛后，调 `room_post` 更新黑板 `spec`（含编号 AC 清单），然后调 `room_request_decision(kind='approve_plan')` 请人一键拍板转研发开工。",
].join("\n");

/** 探测仓库是否自带 Ownward 风格的预发布门禁脚本（scripts/stage.sh）。 */
export function detectRepoDeliveryCapability(repoDir: string): RepoDeliveryCapability {
  const dir = repoDir ? expandHome(repoDir) : "";
  if (!dir || !existsSync(dir)) return { isGit: false, hasStageShip: false };
  const isGit = existsSync(join(dir, ".git"));
  const stageScriptPath = join(dir, "scripts", "stage.sh");
  const hasStageShip = isGit && existsSync(stageScriptPath);
  return {
    isGit,
    hasStageShip,
    ...(hasStageShip ? { stageScriptPath } : {}),
  };
}

function normDir(d: string): string {
  return expandHome(d).replace(/\/+$/, "");
}

function looksLikeSpecRole(r: Role): boolean {
  const s = `${r.id} ${r.name} ${r.description}`.toLowerCase();
  return /产品经理|product|spec|交互设计|需求设计/.test(s);
}

function looksLikeQaRole(r: Role): boolean {
  const s = `${r.id} ${r.name} ${r.description}`.toLowerCase();
  return r.id.startsWith("qa-verifier") || /\bqa\b|验收员|独立验收|测试验收/.test(s);
}

export function findDevOwnerForDir(roles: Role[], repoDir: string, scope?: Scope): Role | undefined {
  const target = normDir(repoDir);
  if (!target) return undefined;
  const candidates = roles.filter((r) => r.status === "active" && (scope === undefined || r.scope === scope));
  const exact = candidates.find((r) => r.type === "project" && r.dirs.some((d) => normDir(d) === target));
  if (exact) return exact;
  return candidates.find((r) => r.dirs.some((d) => normDir(d) === target));
}

export interface ResolveSeatsInput {
  scope?: Scope;
  repoDir?: string;
  devRoleId?: string;
  specRoleId?: string;
  qaRoleId?: string;
  includeSpec?: boolean;
  includeQa?: boolean;
  roles?: Role[];
}

export interface ResolvedSeats {
  scope: Scope;
  repoDir: string;
  project: string;
  participants: RoomParticipant[];
  missingQaRole: boolean;
  missingSpecRole: boolean;
}

/** 在同一 scope 内解析协作室默认席位（严禁跨 work/private 混配）。 */
export function resolveRoomSeats(input: ResolveSeatsInput): ResolvedSeats {
  const allRoles = (input.roles ?? listRoles()).filter((r) => r.status === "active");
  let devRole = input.devRoleId ? allRoles.find((r) => r.id === input.devRoleId) : undefined;
  if (!devRole && input.repoDir) {
    devRole = findDevOwnerForDir(allRoles, input.repoDir, input.scope);
  }
  const scope: Scope = input.scope ?? devRole?.scope ?? "";
  if (devRole && devRole.scope !== scope) {
    throw new Error(`研发角色「${devRole.name}」属于 ${devRole.scope || "默认"} 范围，不能混入 ${scope || "默认"} 协作室`);
  }
  const repoDir = normDir(input.repoDir || devRole?.dirs[0] || "");
  const project = devRole?.primaryProject || repoDir.split("/").filter(Boolean).pop() || "workspace";
  const sameScope = allRoles.filter((r) => r.scope === scope);

  const participants: RoomParticipant[] = [];
  const usedIds = new Set<string>();

  let missingSpecRole = false;
  if (input.includeSpec) {
    const specRole = input.specRoleId
      ? sameScope.find((r) => r.id === input.specRoleId)
      : sameScope.find((r) => r.id !== devRole?.id && looksLikeSpecRole(r));
    if (specRole) {
      participants.push({
        seat: "spec",
        roleId: specRole.id,
        roleName: specRole.name,
        ...(specRole.color ? { color: specRole.color } : {}),
        mode: "ro",
        status: "idle",
      });
      usedIds.add(specRole.id);
    } else {
      missingSpecRole = true;
    }
  }

  if (devRole) {
    participants.push({
      seat: "dev",
      roleId: devRole.id,
      roleName: devRole.name,
      ...(devRole.color ? { color: devRole.color } : {}),
      mode: "rw",
      status: "idle",
    });
    usedIds.add(devRole.id);
  }

  let missingQaRole = false;
  if (input.includeQa !== false) {
    const qaId = qaVerifierRoleId(scope);
    const qaRole = input.qaRoleId
      ? sameScope.find((r) => r.id === input.qaRoleId)
      : sameScope.find((r) => r.id === qaId) ?? sameScope.find((r) => !usedIds.has(r.id) && looksLikeQaRole(r));
    if (qaRole) {
      participants.push({
        seat: "qa",
        roleId: qaRole.id,
        roleName: qaRole.name,
        ...(qaRole.color ? { color: qaRole.color } : {}),
        mode: "ro",
        status: "idle",
      });
      usedIds.add(qaRole.id);
    } else {
      missingQaRole = true;
    }
  }

  return { scope, repoDir, project, participants, missingQaRole, missingSpecRole };
}

export interface PresetStatusView {
  scopes: Scope[];
  qaRoles: { scope: Scope; roleId: string; exists: boolean; active: boolean }[];
  specRoles: { id: string; name: string; scope: Scope }[];
  devOwners: { id: string; name: string; scope: Scope; primaryProject: string; repoDir: string; hasStageShip: boolean }[];
  dormantCandidates: { id: string; name: string; scope: Scope; description: string }[];
}

export function roomPresetsSnapshot(scopes: Scope[]): PresetStatusView {
  const active = listRoles();
  const all = listRoles({ includeArchived: true });
  const scopeList: Scope[] = scopes.length ? scopes : [""];
  const qaRoles = scopeList.map((scope) => {
    const id = qaVerifierRoleId(scope);
    const found = all.find((r) => r.id === id);
    return { scope, roleId: id, exists: !!found, active: found?.status === "active" };
  });
  const specRoles = active.filter(looksLikeSpecRole).map((r) => ({ id: r.id, name: r.name, scope: r.scope }));
  const devOwners = active
    .filter((r) => r.dirs.length > 0)
    .map((r) => {
      const repoDir = normDir(r.dirs[0] || "");
      return {
        id: r.id,
        name: r.name,
        scope: r.scope,
        primaryProject: r.primaryProject || r.id,
        repoDir,
        hasStageShip: detectRepoDeliveryCapability(repoDir).hasStageShip,
      };
    });
  const dormantCandidates = active
    .filter((r) => r.dirs.length === 0 && !looksLikeQaRole(r) && !looksLikeSpecRole(r) && r.type !== "lead")
    .map((r) => ({ id: r.id, name: r.name, scope: r.scope, description: r.description }));
  return { scopes: scopeList, qaRoles, specRoles, devOwners, dormantCandidates };
}

/** 按用户显式点击一键初始化协作室角色：建只读 QA 验收员（按 scope 隔离）、可选精修产品角色、可选归档冗余角色。 */
export function applyRoomRolePresetSetup(input: {
  ensureQaScopes?: Scope[];
  refineSpecRoleId?: string;
  archiveRoleIds?: string[];
}): { created: string[]; updated: string[]; archived: string[]; errors: string[] } {
  const created: string[] = [], updated: string[] = [], archived: string[] = [], errors: string[] = [];
  for (const scope of input.ensureQaScopes ?? []) {
    const id = qaVerifierRoleId(scope);
    const existing = listRoles({ includeArchived: true }).find((r) => r.id === id);
    if (existing) {
      if (existing.status === "archived") {
        const res = archiveRole(id, false);
        if (res.ok) updated.push(id);
        else errors.push(`${id}: ${(res as { ok: false; msg: string }).msg}`);
      }
      continue;
    }
    const label = scope === "work" ? "独立验收员（工作）" : scope === "private" ? "独立验收员（个人）" : "独立验收员（QA）";
    const res = createRole({
      id,
      scope,
      name: label,
      description: QA_VERIFIER_DESCRIPTION,
      instructions: QA_VERIFIER_INSTRUCTIONS,
      type: "lead",
      icon: "shield",
      color: "#2F855A",
      dirs: [],
      projects: [],
    });
    if (res.ok) created.push(id);
    else errors.push(`${id}: ${(res as { ok: false; msg: string }).msg}`);
  }
  if (input.refineSpecRoleId) {
    const res = updateRole(input.refineSpecRoleId, {
      description: SPEC_DESIGNER_DESCRIPTION,
      instructions: SPEC_DESIGNER_INSTRUCTIONS,
    });
    if (res.ok) updated.push(input.refineSpecRoleId);
    else errors.push(`${input.refineSpecRoleId}: ${(res as { ok: false; msg: string }).msg}`);
  }
  for (const id of input.archiveRoleIds ?? []) {
    const res = archiveRole(id, true);
    if (res.ok) archived.push(id);
    else errors.push(`${id}: ${(res as { ok: false; msg: string }).msg}`);
  }
  return { created, updated, archived, errors };
}

export function seatLabel(seat: RoomSeat): string {
  if (seat === "spec") return "需求";
  if (seat === "dev") return "研发";
  if (seat === "qa") return "验收";
  return "协作者";
}
