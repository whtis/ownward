import { settingEffect } from "./schema.ts";

// 两个进程各自记录启动时取值。只报告需重载的字段路径，不让参数、环境变量进入健康接口。
export function trackStartupSettings(config: Record<string, unknown>, process: "runner" | "daemon") {
  function capture() {
    const values = new Map<string, string>();
    function visit(group: Record<string, unknown>, path: string) {
      for (const [key, child] of Object.entries(group)) {
        const pointer = path + "/" + key.replaceAll("~", "~0").replaceAll("/", "~1");
        if (settingEffect(pointer) === "restart") values.set(pointer, JSON.stringify(child));
        else if (child && typeof child === "object" && !Array.isArray(child)) visit(child as Record<string, unknown>, pointer);
      }
    }
    for (const key of process === "runner" ? ["providers"] : ["dashboard", "vault", "triage", "heartbeat", "dispatch"]) {
      const group = config[key];
      if (group && typeof group === "object") visit(group as Record<string, unknown>, "/" + key);
    }
    return values;
  }
  const initial = capture();
  return () => {
    const current = capture();
    return [...new Set([...initial.keys(), ...current.keys()])].filter(key => initial.get(key) !== current.get(key));
  };
}
