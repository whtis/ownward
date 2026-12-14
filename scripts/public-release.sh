#!/usr/bin/env bash
# One-command public release helper:
#   1. Exports a reviewed, denylist-scanned snapshot to the public whtis/ownward checkout
#      via scripts/export-public.sh (preserving zero private Git history).
#   2. Creates and pushes the annotated vX.Y.Z tag on public main to trigger
#      .github/workflows/macos-release.yml (auto-builds DMG + Release + refreshes site/macos.json).
#   3. Optionally also creates and pushes android-vX.Y.Z+<versionCode> when --with-android is set.
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: bash scripts/public-release.sh --target <public-repo-path> [options]

Options:
  --target <path>        Local checkout of whtis/ownward (on branch main)
  -n, --notes <text>     Release notes written to annotated Git tags (defaults to CHANGELOG section in CI)
  --message <text>       Commit message forwarded to scripts/export-public.sh
  --co-author <ident>    Co-authored-by trailer ("Name <email>", repeatable; forwarded to export-public.sh)
  --with-android         Also create & push android-v<version>+<versionCode> tag
  --allow-same-version   Allow re-exporting without bumping X.Y.Z (forwarded to export-public.sh)
  --no-push              Export & tag locally in target repo without pushing commits or tags
  --dry-run              Run export-public.sh --check and print planned tags without mutating anything
  -h, --help             Show this help
EOF
}

TARGET=""
NOTES=""
MESSAGE=""
CO_AUTHORS=()
WITH_ANDROID=0
ALLOW_SAME_VERSION=0
PUSH=1
DRY_RUN=0

while (($#)); do
  case "$1" in
    --target) [ $# -ge 2 ] || { echo "--target requires a value." >&2; usage >&2; exit 64; }; TARGET=$2; shift 2 ;;
    -n|--notes) [ $# -ge 2 ] || { echo "$1 requires a value." >&2; usage >&2; exit 64; }; NOTES=$2; shift 2 ;;
    --message) [ $# -ge 2 ] || { echo "--message requires a value." >&2; usage >&2; exit 64; }; MESSAGE=$2; shift 2 ;;
    --co-author) [ $# -ge 2 ] || { echo "--co-author requires a value." >&2; usage >&2; exit 64; }; CO_AUTHORS+=("$2"); shift 2 ;;
    --with-android) WITH_ANDROID=1; shift ;;
    --allow-same-version) ALLOW_SAME_VERSION=1; shift ;;
    --no-push) PUSH=0; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown argument: $1" >&2; usage >&2; exit 64 ;;
  esac
done

[ -n "$TARGET" ] || { usage >&2; exit 64; }

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TARGET="$(cd "$TARGET" && pwd -P)" || { echo "Public target is not a directory: $TARGET" >&2; exit 64; }

VERSION=$(/usr/bin/python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["version"])' "$ROOT/package.json")
BUILD=$(awk '/versionCode = [0-9]+/ {print $3; exit}' "$ROOT/clients/android/app/build.gradle.kts")
[ -n "$VERSION" ] || { echo "Failed to read version from package.json" >&2; exit 65; }
[[ "$BUILD" =~ ^[1-9][0-9]*$ ]] || { echo "Failed to read build number from clients/android/app/build.gradle.kts" >&2; exit 65; }

DESKTOP_TAG="v${VERSION}"
ANDROID_TAG="android-v${VERSION}+${BUILD}"

export_args=(--target "$TARGET")
[ "$ALLOW_SAME_VERSION" -eq 1 ] && export_args+=(--allow-same-version)
[ -n "$MESSAGE" ] && export_args+=(--message "$MESSAGE")
if [ "${#CO_AUTHORS[@]}" -gt 0 ]; then
  for co_author in "${CO_AUTHORS[@]}"; do
    export_args+=(--co-author "$co_author")
  done
fi

if [ "$DRY_RUN" -eq 1 ]; then
  echo "== Dry run: export check & planned tags"
  bash "$ROOT/scripts/export-public.sh" "${export_args[@]}" --check
  echo "== Planned desktop tag: $DESKTOP_TAG (triggers macos-release.yml + windows-release.yml -> GitHub Release + site/{macos,windows}.json)"
  if [ "$WITH_ANDROID" -eq 1 ]; then
    echo "== Planned android tag: $ANDROID_TAG (triggers android-release.yml -> GitHub Release + site/android.json)"
  fi
  exit 0
fi

export_args+=(--apply)
[ "$PUSH" -eq 1 ] && export_args+=(--push)

echo "== 1/3 Exporting reviewed public snapshot ($VERSION / build $BUILD)"
bash "$ROOT/scripts/export-public.sh" "${export_args[@]}"

echo "== 2/3 Tagging public main"
git -C "$TARGET" fetch --quiet --tags origin || true
TAG_NOTE="${NOTES:-Ownward ${VERSION}}"
TAGS_TO_PUSH=()

if git -C "$TARGET" rev-parse -q --verify "refs/tags/$DESKTOP_TAG" >/dev/null; then
  echo "   · Desktop tag already exists: $DESKTOP_TAG (skipping creation)"
else
  git -C "$TARGET" tag -a "$DESKTOP_TAG" -m "$TAG_NOTE"
  echo "   · Created tag $DESKTOP_TAG"
  TAGS_TO_PUSH+=("$DESKTOP_TAG")
fi

if [ "$WITH_ANDROID" -eq 1 ]; then
  if git -C "$TARGET" rev-parse -q --verify "refs/tags/$ANDROID_TAG" >/dev/null; then
    echo "   · Android tag already exists: $ANDROID_TAG (skipping creation)"
  else
    git -C "$TARGET" tag -a "$ANDROID_TAG" -m "${NOTES:-Android ${VERSION} (${BUILD})}"
    echo "   · Created tag $ANDROID_TAG"
    TAGS_TO_PUSH+=("$ANDROID_TAG")
  fi
fi

echo "== 3/3 Publishing tags"
if [ "$PUSH" -eq 0 ]; then
  echo "   · --no-push set; run manually in $TARGET:"
  echo "     git push origin main ${TAGS_TO_PUSH[*]:-$DESKTOP_TAG}"
  exit 0
fi

if [ "${#TAGS_TO_PUSH[@]}" -eq 0 ]; then
  echo "   · No new tags to push."
else
  for tag in "${TAGS_TO_PUSH[@]}"; do
    git -C "$TARGET" push origin "refs/tags/$tag"
    echo "   · Pushed $tag"
  done
fi

echo
echo "Public release triggered:"
echo "  - macOS DMG workflow:     gh run list --workflow macos-release.yml -R whtis/ownward"
echo "  - Windows Setup workflow: gh run list --workflow windows-release.yml -R whtis/ownward"
echo "  - Pages feed refresh:     gh run list --workflow pages.yml -R whtis/ownward"
echo "  - Release page:       https://github.com/whtis/ownward/releases/tag/$DESKTOP_TAG"
if [ "$WITH_ANDROID" -eq 1 ]; then
  echo "  - Android workflow:   gh run list --workflow android-release.yml -R whtis/ownward"
fi
