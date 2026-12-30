#!/bin/bash
# 单独验证可选插件，不把插件源码和产物放进宿主的构建流程。
set -euo pipefail
cd "$(dirname "$0")/../.."
plugin="$PWD/plugins/boss-applications"
node_modules/.bin/tsc --noEmit -p "$plugin/tsconfig.json"
node_modules/.bin/tsc --noEmit -p "$plugin/web/tsconfig.json"
bun test "$plugin"/src/*.test.ts "$plugin/web/boss-model.test.ts"
(cd "$plugin/web" && bun test "$plugin/web/boss-dom-smoke.test.ts")
bun "$plugin/build.ts"
bun run build:web >/dev/null
bun "$plugin/smoke.ts"
