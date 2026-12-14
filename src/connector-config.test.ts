import { describe, expect, test } from "bun:test";
import { connectorConfig, connectorSourceSnapshot, setConnectorConfig } from "./connector-config.ts";
import { mergeDeep } from "./util.ts";

describe("canonical Connector config", () => {
  test("reads exclusively from canonical connectors namespace", () => {
    const config = {
      connectors: { lark: { enabled: true, pollMin: 2 } },
      sources: { lark: { enabled: false, pollMin: 9 }, github: { enabled: true } },
    };
    expect(connectorConfig(config, "lark")).toEqual({ enabled: true, pollMin: 2 });
    expect(connectorConfig(config, "github")).toEqual({});
    expect(connectorSourceSnapshot(config)).toEqual({ lark: true, github: false });
  });

  test("writes canonical namespace and deep-merges partial overrides over defaults", () => {
    const defaults = { connectors: { lark: { enabled: false, pollMin: 3, groupPolicy: "unmuted" } } };
    const local: any = {};
    setConnectorConfig(local, "lark", { enabled: true });
    expect(mergeDeep(defaults, local).connectors.lark)
      .toEqual({ enabled: true, pollMin: 3, groupPolicy: "unmuted" });
  });
});
