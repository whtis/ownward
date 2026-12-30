// 插件中心共享类型定义
import type { DotTone } from "../settings/bits.tsx";

export interface LocalPluginEntry {
  id: string;
  name: string;
  version: string;
  description: string;
  displayDir?: string;
  panelTitle?: string;
  isSymlink?: boolean;
  manifestFormat?: string;
  enabled: boolean;
  state: "ready" | "disabled" | "error";
  error?: string;
  tools: string[];
  larkPrefixes: string[];
  roles: string[];
  allowedCommands: string[];
  hasSkill: boolean;
  shiftsCount: number;
  monitorsCount?: number;
  webUrl?: string;
}

export interface ChannelInspectorItem {
  key: string;
  name: string;
  description: string;
  enabled: boolean;
  healthTone: DotTone;
  healthText: string;
  healthAt?: string;
  credSummary: string;
}
