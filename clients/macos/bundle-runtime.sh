#!/bin/bash
# Pack the committed release tree, its locked runtime dependencies and fresh web
# assets. No files from a user's data, local configuration or working dist.
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
app="$1"
stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT
git -C "$root" archive HEAD -- src prompts launchd install.sh scripts bin web web-next package.json bun.lock config.default.json examples LICENSE | tar -xf - -C "$stage"
cd "$stage"
bun install --frozen-lockfile --ignore-scripts
bun run build:web >/dev/null
rm -rf node_modules web/src web-next/src
bun install --frozen-lockfile --production --ignore-scripts
find src scripts -name '*.test.ts' -delete
rm -rf src/testing
mkdir -p "$app/Contents/Helpers"
cp -L "$(command -v bun)" "$app/Contents/Helpers/bun"
revision="$(bun --revision)"
version="$(bun --version)"
curl --fail --silent --show-error --location --retry 2 "https://raw.githubusercontent.com/oven-sh/bun/bun-v$version/LICENSE.md" -o BUN-LICENSE.md
cat > BUN-NOTICES.txt <<EOF
Bun runtime $revision
Bun is MIT licensed. JavaScriptCore, WebKit and other dependencies have additional licenses.
Source and build instructions: https://github.com/oven-sh/bun/tree/${revision##*+}
Third-party licenses and relinking: https://bun.com/docs/project/license
EOF
COPYFILE_DISABLE=1 tar -czf "$app/Contents/Resources/runtime.tar.gz" .
