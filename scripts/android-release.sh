#!/bin/bash
# 把公开 Android Release 的 APK 发布到 daemon 的 data/app/，供手机端「设置 → 检查更新」拉取升级。
#   scripts/android-release.sh --from-github [tag] [发布说明]
# 在生产 checkout 里运行；无论当前 checkout 属于哪个仓库，都只从 whtis/ownward 下载。
# 本地构建只用于开发验证，不能作为手机分发渠道；APK 与 android.json 不进 git。
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
mkdir -p "$ROOT/data/app"

if [ "${1:-}" = "--from-github" ]; then
  TAG="${2:-}"; NOTES="${3:-}"
  REPO="whtis/ownward"
  if [ -z "$TAG" ]; then
    TAG=$(gh api "repos/$REPO/releases?per_page=50" --jq '
      [ .[]
        | select(.draft | not)
        | select(.tag_name | test("^android-v.+\\+[0-9]+$"))
        | select(any(.assets[]?; .name | endswith(".apk")))
      ]
      | sort_by(.tag_name | split("+")[1] | tonumber)
      | last.tag_name // empty
    ')
    [ -n "$TAG" ] || { echo "GitHub 上还没有带 APK 产物的 android-v* release"; exit 1; }
  fi
  TMP=$(mktemp -d)
  APK_TMP="$ROOT/data/app/.ownward.apk.$$"
  JSON_TMP="$ROOT/data/app/.android.json.$$"
  trap 'rm -rf "$TMP" "$APK_TMP" "$JSON_TMP"' EXIT
  gh release download "$TAG" -R "$REPO" -D "$TMP" -p '*.apk' -p android.json -p SHA256SUMS
  APK=$(ls "$TMP"/*.apk | head -1)
  [ -f "$APK" ] && [ -f "$TMP/android.json" ] || { echo "release $TAG 缺 APK 或 android.json"; exit 1; }
  (cd "$TMP" && shasum -a 256 -c SHA256SUMS >/dev/null) || { echo "SHA256 校验失败"; exit 1; }
  APK_SHA=$(shasum -a 256 "$APK" | awk '{print $1}')
  cp "$APK" "$APK_TMP"
  python3 - "$TMP/android.json" "$APK_SHA" "$NOTES" > "$JSON_TMP" <<'PY'
import json, sys
d = json.load(open(sys.argv[1], encoding="utf-8"))
if sys.argv[2]:
  d["sha256"] = sys.argv[2]
if sys.argv[3]:
  d["notes"] = sys.argv[3]
print(json.dumps(d, ensure_ascii=False))
PY
  mv -f "$APK_TMP" "$ROOT/data/app/ownward.apk"
  mv -f "$JSON_TMP" "$ROOT/data/app/android.json"
  echo "已从 GitHub $TAG 发布 $(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d["versionName"], "(%s)" % d["versionCode"])' "$ROOT/data/app/android.json") -> data/app/ownward.apk ($(du -h "$ROOT/data/app/ownward.apk" | cut -f1))"
  exit 0
fi
echo "本地 APK 只能用于开发验证；请使用：scripts/android-release.sh --from-github [tag] [发布说明]" >&2
exit 64
