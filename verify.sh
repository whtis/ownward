#!/bin/bash
# V4 验证门（6 步精简版）：TS 打包 → TS 类型检查 → 全量单测 → <3s 空目录冷启动 → 核心 API 探活 → Web 构建与类型检查。
set -uo pipefail
cd "$(dirname "$0")"
FAIL=0
VERIFY_DATA_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/ownward-verify-data.XXXXXX")"
VERIFY_TMP="$(mktemp -d "${TMPDIR:-/tmp}/ownward-verify-run.XXXXXX")"
DPID=""
cleanup() {
  [ -n "${DPID:-}" ] && kill "$DPID" 2>/dev/null || true
  rm -rf "$VERIFY_DATA_ROOT"
}
trap cleanup EXIT

unset OWNWARD_SOURCE_ROOT OWNWARD_CONFIG_ROOT OWNWARD_BUILD_IDENTITY OWNWARD_RELEASE_ROOT OWNWARD_RUNNER_BUILD_IDENTITY OWNWARD_V4_OVERLAY OWNWARD_COMPAT_V3 OWNWARD_PLUGINS_ROOT
export OWNWARD_DATA_ROOT="$VERIFY_DATA_ROOT"
export OWNWARD_PLUGINS_ROOT="$VERIFY_DATA_ROOT/plugins"

step() { printf "\n== %s\n" "$1"; }
ok()   { echo "   ✅ $1"; }
bad()  { echo "   ❌ $1"; FAIL=1; }

step "1/6 TS 语法与打包检查"
if bun build src/daemon.ts src/cli.ts src/runner/entry.ts src/runner/health.ts --target bun --outdir "$VERIFY_TMP/build" >/dev/null 2>&1; then
  ok "bun build"
else
  bun build src/daemon.ts src/cli.ts --target bun --outdir "$VERIFY_TMP/build" 2>&1 | tail -5
  bad "bun build 失败"
fi
rm -rf "$VERIFY_TMP/build"

step "2/6 TS 类型检查（根 tsconfig）"
{ [ -x node_modules/.bin/tsc ] && [ -f node_modules/preact/package.json ] && [ -f node_modules/@preact/signals/package.json ] && [ -f node_modules/react/package.json ] && [ -f node_modules/@preact/signals-react/package.json ]; } || bun install >/dev/null 2>&1
if ./node_modules/.bin/tsc --noEmit >"$VERIFY_TMP/tsc.log" 2>&1; then
  ok "tsc --noEmit"
else
  head -20 "$VERIFY_TMP/tsc.log"
  bad "tsc 类型检查失败"
fi

step "3/6 单元测试（src、web/src 与 web-next/src 下全部 *.test.ts(x)）"
TEST_FILES=()
WEB_DOM_TEST_FILES=()
WEB_NEXT_DOM_TEST_FILES=()
while IFS= read -r -d '' f; do
  [ -f "$f" ] || continue
  case "$f" in
    web/*dom-smoke.test.ts|web/*.test.tsx) WEB_DOM_TEST_FILES+=("$PWD/$f"); continue;;
    web-next/*dom-smoke.test.ts|web-next/*.test.tsx) WEB_NEXT_DOM_TEST_FILES+=("$PWD/$f"); continue;;
  esac
  TEST_FILES+=("$PWD/$f")
done \
  < <(git ls-files -zco --exclude-standard -- 'src/**/*.test.ts' 'src/*.test.ts' 'scripts/*.test.ts' 'web/src/**/*.test.ts' 'web/src/*.test.ts' 'web/src/**/*.test.tsx' 'web/src/*.test.tsx' 'web-next/src/**/*.test.ts' 'web-next/src/*.test.ts' 'web-next/src/**/*.test.tsx' 'web-next/src/*.test.tsx' 2>/dev/null)

web_dom_tests() {
  local f
  if [ "${#WEB_DOM_TEST_FILES[@]}" -gt 0 ]; then
    for f in "${WEB_DOM_TEST_FILES[@]}"; do
      (cd web && bun test --timeout 30000 "$f") >>"$VERIFY_TMP/test.log" 2>&1 || return 1
    done
  fi
  if [ "${#WEB_NEXT_DOM_TEST_FILES[@]}" -gt 0 ]; then
    for f in "${WEB_NEXT_DOM_TEST_FILES[@]}"; do
      (cd web-next && bun test --timeout 30000 "$f") >>"$VERIFY_TMP/test.log" 2>&1 || return 1
    done
  fi
}
if [ "${#TEST_FILES[@]}" -eq 0 ]; then
  bad "找不到任何测试文件"
elif bun test --timeout 30000 "${TEST_FILES[@]}" >"$VERIFY_TMP/test.log" 2>&1 \
  && { [ "${#WEB_DOM_TEST_FILES[@]}" -eq 0 ] && [ "${#WEB_NEXT_DOM_TEST_FILES[@]}" -eq 0 ] || web_dom_tests; }; then
  ok "$(grep -oE '[0-9]+ pass' "$VERIFY_TMP/test.log" | paste -sd+ -) bun test"
else
  awk '/^(::group::)?[^ #].*\.test\.tsx?:$/ { f = $0; sub(/^::group::/, "", f); sub(/:$/, "", f); next }
       /^[0-9]+ tests? (failed|skipped):$/ { f = ""; next }
       f && (/^\(fail\) |^# Unhandled error/) { print f "  " $0 }' "$VERIFY_TMP/test.log" >"$VERIFY_TMP/test-failures.txt"
  echo "   失败用例（$(wc -l <"$VERIFY_TMP/test-failures.txt" | tr -d ' ') 条）："
  sed 's/^/   /' "$VERIFY_TMP/test-failures.txt"
  echo "   ---- 失败详情 ----"
  awk '
    /^(::group::)?[^ #].*\.test\.tsx?:$/ {
      if (had_fail && buf != "") printf "%s\n", buf
      buf = $0; sub(/^::group::/, "", buf); had_fail = 0; next
    }
    /^[0-9]+ tests? (failed|skipped):$/ {
      if (had_fail && buf != "") printf "%s\n", buf
      buf = ""; had_fail = 0; next
    }
    buf != "" {
      if ($0 == "::endgroup::") next
      if (/^\(pass\) / || /^\(skip\) /) next
      buf = buf "\n" $0
      if (/^\(fail\) |^# Unhandled error/) had_fail = 1
    }
    END { if (had_fail && buf != "") printf "%s\n", buf }
  ' "$VERIFY_TMP/test.log" | head -120
  echo "   ---- test.log 尾 40 行 ----"
  tail -40 "$VERIFY_TMP/test.log"
  echo "   完整 test.log：$VERIFY_TMP/test.log"
  bad "bun test 失败"
fi

step "4/6 daemon 空目录冷启动冒烟（随机空闲端口，<3s）"
BOOT_OK=0
PORT=""
MISMATCH=""
START_MS=$(python3 -c 'import time; print(int(time.time()*1000))')
for try in 1 2 3; do
  P=$(( 45000 + RANDOM % 2000 ))
  START_MS=$(python3 -c 'import time; print(int(time.time()*1000))')
  OWNWARD_TEST=1 OWNWARD_TEST_PORT=$P bun src/daemon.ts >"$VERIFY_TMP/daemon.log" 2>&1 &
  DPID=$!
  for i in $(seq 1 30); do
    kill -0 "$DPID" 2>/dev/null || break
    GOT=$(curl -sf "http://127.0.0.1:$P/api/state" | grep -o '"pid":[0-9]*' | head -1 | cut -d: -f2)
    [ -z "$GOT" ] && { sleep 0.1; continue; }
    if [ "$GOT" = "$DPID" ]; then BOOT_OK=1; PORT=$P; else MISMATCH="$GOT"; fi
    break
  done
  [ "$BOOT_OK" = 1 ] && break
  kill "$DPID" 2>/dev/null; wait "$DPID" 2>/dev/null
done
END_MS=$(python3 -c 'import time; print(int(time.time()*1000))')
BOOT_MS=$(( END_MS - START_MS ))
if [ "$BOOT_OK" = 1 ]; then
  if [ "$BOOT_MS" -le 3000 ]; then
    ok "daemon 冷启动 + /api/state 探活（pid $DPID @ :${PORT}，耗时 ${BOOT_MS}ms ≤ 3000ms）"
  else
    bad "daemon 冷启动超时（${BOOT_MS}ms > 3000ms）"
  fi
elif [ -n "$MISMATCH" ]; then
  bad "探活应答来自别的实例（pid=$MISMATCH）"
else
  tail -10 "$VERIFY_TMP/daemon.log"
  bad "daemon 启动或探活失败"
fi

step "5/6 核心 API 探活"
if [ "$BOOT_OK" = 1 ]; then
  for ep in "api/feed?limit=1" "api/tasks" "api/config" "api/skills" "api/vault/list" "api/logs?lines=1" "style.css"; do
    if curl -sf "http://127.0.0.1:$PORT/$ep" >/dev/null 2>&1; then ok "$ep"; else bad "$ep"; fi
  done
fi

step "6/6 Web 前端（构建 + 类型检查 + 静态路由探活）"
if bun scripts/build-web.ts >"$VERIFY_TMP/web.log" 2>&1; then
  JS_BYTES=$(wc -c < web/dist/main.js | tr -d ' '); JS_GZ=$(gzip -c web/dist/main.js | wc -c | tr -d ' ')
  if [ "$JS_BYTES" -lt 81920 ] && [ "$JS_GZ" -lt 30720 ]; then ok "web bun build（main.js ${JS_BYTES} B，gzip ${JS_GZ} B）"; else bad "web main.js ${JS_BYTES} B / gzip ${JS_GZ} B 超过预算（原始 80KB、gzip 30KB）"; fi
  FIRST_GZ=0; FIRST_N=0
  for f in main.js $(grep -o 'rel="modulepreload" href="/[^"]*"' web/dist/index.html | sed 's#.*href="/##; s#"$##'); do
    if [ -f "web/dist/$f" ]; then FIRST_GZ=$((FIRST_GZ + $(gzip -c "web/dist/$f" | wc -c | tr -d ' '))); FIRST_N=$((FIRST_N + 1)); else FIRST_GZ=999999999; fi
  done
  if [ "$FIRST_N" -gt 1 ] && [ "$FIRST_GZ" -lt 90112 ]; then ok "首屏 JS ${FIRST_N} 个文件，gzip ${FIRST_GZ} B"; else bad "首屏 JS ${FIRST_N} 个文件 gzip ${FIRST_GZ} B：超过 88KB"; fi
  CSS_CHUNKS=$(ls web/dist | grep -c '^chunk-.*\.css$' || true)
  if [ "$CSS_CHUNKS" = 0 ]; then ok "dist 里没有 chunk-*.css（样式全在 main.css）"; else bad "dist 里有 ${CSS_CHUNKS} 个 chunk-*.css"; fi
  if [ -f web-next/dist/index.html ] && [ -f web-next/dist/main.js ]; then
    NEXT_CSS_CHUNKS=$(ls web-next/dist | grep -c '^chunk-.*\.css$' || true)
    if [ "$NEXT_CSS_CHUNKS" = 0 ]; then ok "web-next bun build（/next 统一工作台产物齐备）"; else bad "web-next/dist 里有 ${NEXT_CSS_CHUNKS} 个 chunk-*.css"; fi
  else
    bad "web-next/dist 产物缺失"
  fi
else
  tail -15 "$VERIFY_TMP/web.log"
  bad "web bun build 失败"
fi
if ./node_modules/.bin/tsc -p web/tsconfig.json --noEmit >"$VERIFY_TMP/web-tsc.log" 2>&1; then
  ok "tsc -p web/tsconfig.json --noEmit"
else
  head -20 "$VERIFY_TMP/web-tsc.log"
  bad "web 类型检查失败"
fi
if ./node_modules/.bin/tsc -p web-next/tsconfig.json --noEmit >"$VERIFY_TMP/web-next-tsc.log" 2>&1; then
  ok "tsc -p web-next/tsconfig.json --noEmit"
else
  head -20 "$VERIFY_TMP/web-next-tsc.log"
  bad "web-next 类型检查失败"
fi
if [ "$BOOT_OK" = 1 ]; then
  for ep in "" "?tab=today&item=x&view=chat" "index.html" "?tab=tasks&session=x"; do
    if curl -sf "http://127.0.0.1:$PORT/$ep" 2>/dev/null | grep -q 'src="/main.js"'; then ok "/$ep 是前端壳"; else bad "/$ep 没回壳"; fi
  done
  for ep in "main.js" "boot.js" "main.css" "style.css" "i18n-en.js" "i18n.js" "manifest.webmanifest" "icon.svg" "favicon.ico" "apple-touch-icon.png" "icon-192.png" "icon-512.png"; do
    if curl -sf "http://127.0.0.1:$PORT/$ep" >/dev/null 2>&1; then ok "$ep"; else bad "$ep"; fi
  done
  PRE1=$(grep -o 'rel="modulepreload" href="/[^"]*"' web/dist/index.html | head -1 | sed 's#.*href="/##; s#"$##')
  if [ -n "$PRE1" ] && curl -sfI "http://127.0.0.1:$PORT/$PRE1" 2>/dev/null | grep -qi '^cache-control:.*immutable'; then ok "$PRE1 immutable 缓存"; else bad "预加载的 chunk（${PRE1:-无}）没有 immutable 缓存头"; fi
  MAIN_ETAG=$(curl -sfI "http://127.0.0.1:$PORT/main.js" 2>/dev/null | grep -i '^etag:' | sed 's/^[^:]*: *//' | tr -d '\r')
  MAIN_304=$(curl -s -o /dev/null -w '%{http_code}' -H "If-None-Match: $MAIN_ETAG" "http://127.0.0.1:$PORT/main.js" 2>/dev/null)
  if [ -n "$MAIN_ETAG" ] && [ "$MAIN_304" = 304 ]; then ok "main.js no-cache + ETag 回 304"; else bad "main.js 校验器不对：ETag=${MAIN_ETAG:-无}，回 ${MAIN_304}"; fi
  for ep in "next" "next/" "next?tab=work&shell=ios"; do
    if curl -sf "http://127.0.0.1:$PORT/$ep" 2>/dev/null | grep -q 'src="/next/main.js"'; then ok "/$ep 是 /next React 统一工作台壳"; else bad "/$ep 没回 /next 壳"; fi
  done
  for ep in "next/main.js" "next/boot.js" "next/main.css"; do
    if curl -sf "http://127.0.0.1:$PORT/$ep" >/dev/null 2>&1; then ok "$ep"; else bad "$ep"; fi
  done
  for ep in "tasks.js" "app.js" "legacy" "legacy/" "legacy/app.js" "legacy-banner.js" "public/style.css" "dist/main.js" "web/public/style.css"; do
    CODE=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/$ep")
    if [ "$CODE" = 404 ]; then ok "/$ep → 404"; else bad "/$ep 应该 404，实际 $CODE"; fi
  done
  for ep in "next/../web/index.html" "next/%2e%2e/web/index.html" "next/..%2fweb%2findex.html" "next/../config.default.json" \
    "../config.default.json" "%2e%2e/package.json" "..%2fconfig.default.json" "../../etc/passwd" "style.css/../../config.default.json" "%2e%2e%2fweb%2fpublic%2fstyle.css"; do
    CODE=$(curl -s --path-as-is -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/$ep")
    if [ "$CODE" = 404 ] || [ "$CODE" = 403 ] || [ "$CODE" = 400 ]; then ok "穿越被拒 $ep → $CODE"; else bad "穿越没拦住 $ep → $CODE"; fi
  done
fi
kill "$DPID" 2>/dev/null; wait "$DPID" 2>/dev/null

echo
if [ "$FAIL" = 0 ]; then rm -rf "$VERIFY_TMP"; echo "VERIFY: PASS"; exit 0; else
  echo "日志保留在 $VERIFY_TMP"
  [ -s "$VERIFY_TMP/test-failures.txt" ] && { echo "bun test 失败用例（完整日志 $VERIFY_TMP/test.log）："; head -20 "$VERIFY_TMP/test-failures.txt"; }
  echo "VERIFY: FAIL"; exit 1
fi
