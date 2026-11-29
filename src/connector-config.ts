export const FIRST_PARTY_CONNECTOR_IDS = ["lark", "github"] as const;
export type FirstPartyConnectorId = typeof FIRST_PARTY_CONNECTOR_IDS[number];

/**
 * 在 defaults 合并前保留本机配置的来源语义：只有本机未显式声明该
 * connectors.<id> 时，才把同 id 的 legacy sources 覆盖映射成 canonical overlay。
 */
export function canonicalConnectorOverlay(local: Record<string, any>): Record<string, any> {
  const overlay = structuredClone(local);
  for (const id of FIRST_PARTY_CONNECTOR_IDS) {
    if (local.connectors?.[id] === undefined && local.sources?.[id] !== undefined) {
      overlay.connectors ??= {};
      overlay.connectors[id] = structuredClone(local.sources[id]);
    }
  }
  return overlay;
}

export function connectorConfig(config: Record<string, any>, id: string): Record<string, any> {
  const canonical = config.connectors?.[id];
  if (canonical !== undefined) return canonical;
  return config.sources?.[id] ?? {};
}

export function connectorEnabled(config: Record<string, any>, id: FirstPartyConnectorId): boolean {
  return connectorConfig(config, id).enabled === true;
}

/** /api/state 与前端沿用 sources 响应名，只暴露 V4 保留的一方连接器。 */
export function connectorSourceSnapshot(config: Record<string, any>) {
  return {
    lark: connectorEnabled(config, "lark"),
    github: connectorEnabled(config, "github"),
  };
}

export function setConnectorConfig(config: Record<string, any>, id: FirstPartyConnectorId, value: Record<string, any>): void {
  config.connectors ??= {};
  config.connectors[id] = value;
}
