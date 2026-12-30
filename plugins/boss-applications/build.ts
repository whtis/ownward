// 单独执行，不属于 Ownward 的 Web、daemon 或桌面端打包步骤。
import { copyFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import manifest from "./manifest.json";

const base = import.meta.dir;
const outdir = join(base, "dist", manifest.localPanel.id);
mkdirSync(outdir, { recursive: true });

for (const [source, name, target] of [
  ["src/runtime.ts", "index.js", "bun"],
  ["web/panel.tsx", "panel.js", "browser"],
] as const) {
  const result = await Bun.build({
    entrypoints: [join(base, source)], outdir, target, naming: name, format: "esm",
    ...(target === "browser" ? { jsx: { runtime: "automatic", importSource: "preact" } } : {}),
  });
  if (!result.success) throw new AggregateError(result.logs, "插件构建失败");
}
copyFileSync(join(base, "web/index.html"), join(outdir, "index.html"));
copyFileSync(join(base, "web/boss.css"), join(outdir, "panel.css"));
copyFileSync(join(base, "manifest.json"), join(outdir, "plugin.json"));
