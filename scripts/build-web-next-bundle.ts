// Bun.build 打包器子进程脚本：将完整 V4 工作台（web/src/*）与 /next 外壳按标准 React 19 编译进暂存目录。
import { existsSync, writeFileSync } from "fs";
import { dirname, join, resolve } from "path";

const [rootArg, stageDirArg, metaFileArg] = process.argv.slice(2);
if (!rootArg || !stageDirArg || !metaFileArg) {
  console.error("Usage: bun scripts/build-web-next-bundle.ts <root> <stageDir> <metaFile>");
  process.exit(1);
}

const root = resolve(rootArg);
const stageDir = resolve(stageDirArg);
const metaFile = resolve(metaFileArg);
const compatDir = join(root, "web-next", "src", "compat");
const nestedSignalsCore = join(root, "node_modules", "@preact", "signals-react", "node_modules", "@preact", "signals-core", "dist", "signals-core.mjs");
const signalsCoreEntry = existsSync(nestedSignalsCore)
  ? nestedSignalsCore
  : join(root, "node_modules", "@preact", "signals-core", "dist", "signals-core.mjs");

const reactNextBridgePlugin: import("bun").BunPlugin = {
  name: "ownward-react19-bridge",
  setup(build) {
    const isFromCompat = (importer?: string) => {
      if (!importer) return false;
      const norm = resolve(importer);
      return norm.startsWith(compatDir + "/") || norm.startsWith(compatDir + "\\") || dirname(norm) === compatDir;
    };

    build.onResolve({ filter: /^preact$/ }, () => ({
      path: join(compatDir, "preact.ts"),
    }));
    build.onResolve({ filter: /^preact\/hooks$/ }, () => ({
      path: join(compatDir, "hooks.ts"),
    }));
    build.onResolve({ filter: /^preact\/compat$/ }, () => ({
      path: join(compatDir, "compat.ts"),
    }));
    build.onResolve({ filter: /^@preact\/signals$/ }, () => ({
      path: join(compatDir, "signals.ts"),
    }));
    build.onResolve({ filter: /^@preact\/signals-core$/ }, () => ({
      path: signalsCoreEntry,
    }));
    build.onResolve({ filter: /^(?:preact|react)\/jsx(?:-dev)?-runtime$/ }, (args) => {
      if (isFromCompat(args.importer) || args.importer?.includes("node_modules")) {
        return undefined;
      }
      return { path: join(compatDir, "jsx-runtime.ts") };
    });
  },
};

const PROD_DEFINE = {
  "process.env.NODE_ENV": '"production"',
};

const bootBuild = await Bun.build({
  entrypoints: [join(root, "web-next", "src", "boot.ts")],
  outdir: stageDir,
  target: "browser",
  format: "iife",
  minify: true,
  define: PROD_DEFINE,
  naming: { entry: "[name].[ext]", asset: "[name].[ext]" },
});
if (!bootBuild.success) {
  console.error(bootBuild.logs.map((l) => l.message).join("\n"));
  process.exit(1);
}

const appBuild = await Bun.build({
  entrypoints: [
    join(root, "web-next", "src", "main.tsx"),
    join(root, "web-next", "src", "framework.ts"),
  ],
  outdir: stageDir,
  target: "browser",
  format: "esm",
  splitting: true,
  minify: true,
  metafile: true,
  define: PROD_DEFINE,
  plugins: [reactNextBridgePlugin],
  naming: {
    entry: "[name].[ext]",
    chunk: "chunk-[hash].[ext]",
    asset: "[name].[ext]",
  },
});
if (!appBuild.success) {
  console.error(appBuild.logs.map((l) => l.message).join("\n"));
  process.exit(1);
}

writeFileSync(metaFile, JSON.stringify(appBuild.metafile));
