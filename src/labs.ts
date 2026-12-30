// 实验室（Labs）功能开关统一注册表与判定助手。
// 后续新增实验性功能只需：
//   1) 在 config.default.json 的 labs 对象中新增 `<id>: false`；
//   2) 在 LAB_EXPERIMENTS 中补充一条元数据（含前端展示文案与指针）；
//   3) 在对应入口 / 路由 / 工具处调用 isLabEnabled("<id>") 或声明 AgentToolDef.lab。
import { cfg } from "./util.ts";

export type LabFeatureId = "rooms" | "draftModelPage" | "sharedInfoPages";

export interface LabExperimentMeta {
  id: LabFeatureId;
  pointer: `/labs/${LabFeatureId}`;
  title: string;
  desc: string;
  closedHint: string;
  defaultEnabled: boolean;
}

export const LAB_EXPERIMENTS: readonly LabExperimentMeta[] = [
  {
    id: "rooms",
    pointer: "/labs/rooms",
    title: "协作室",
    desc: "多角色协作室（需求 → 研发 → 独立 QA 验收 → 一键交付）。",
    closedHint: "关闭后常规界面不展示协作室入口，主助手也不再自动新建或升级协作室；已有协作室记录会保留，重新开启后可继续。",
    defaultEnabled: false,
  },
  {
    id: "draftModelPage",
    pointer: "/labs/draftModelPage",
    title: "草稿模型对比",
    desc: "在新会话的 Codex 模型列表里试用主机提供的对比页，查看 Fast 支持和思考深度。",
    closedHint: "关闭后仍可用原列表选择模型，不影响草稿或默认设置。",
    defaultEnabled: false,
  },
  {
    id: "sharedInfoPages",
    pointer: "/labs/sharedInfoPages",
    title: "共享只读详情页",
    desc: "在额度与模型选择器里试用主机提供的只读「额度说明」与「模型能力详情」页。",
    closedHint: "关闭后不展示入口并立即撤回接口，原有额度读数与模型列表不受影响。",
    defaultEnabled: false,
  },
] as const;

export type LabsState = Record<LabFeatureId, boolean>;

export function labsSnapshot(config: { labs?: Record<string, unknown> } = cfg): LabsState {
  const raw = config?.labs && typeof config.labs === "object" ? config.labs : {};
  const out = {} as LabsState;
  for (const exp of LAB_EXPERIMENTS) {
    out[exp.id] = raw[exp.id] === true;
  }
  return out;
}

export function labsSignature(config: { labs?: Record<string, unknown> } = cfg): string {
  const snap = labsSnapshot(config);
  return LAB_EXPERIMENTS.map((exp) => `${exp.id}:${snap[exp.id] ? 1 : 0}`).join(",");
}

export function isLabEnabled(id: LabFeatureId, config: { labs?: Record<string, unknown> } = cfg): boolean {
  return labsSnapshot(config)[id] === true;
}

export function isRoomsLabEnabled(config: { labs?: Record<string, unknown> } = cfg): boolean {
  return isLabEnabled("rooms", config);
}

export function labDisabledMessage(id: LabFeatureId): string {
  const meta = LAB_EXPERIMENTS.find((item) => item.id === id);
  const label = meta?.title ?? id;
  return `「${label}」属于实验室功能，当前未开启。请前往「设置 → 实验室」开启后再使用，或改用常规任务办理。`;
}
