export const FIRST_PARTY_CONNECTOR_IDS = ["lark", "github"] as const;
export type FirstPartyConnectorId = typeof FIRST_PARTY_CONNECTOR_IDS[number];

export function connectorConfig(config: Record<string, any>, id: string): Record<string, any> {
  return config.connectors?.[id] ?? {};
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
