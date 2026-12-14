#!/usr/bin/env bash
# Export a reviewed public snapshot without ever pushing the private repository's
# Git objects or history.
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: OWNWARD_PUBLIC_DENYLIST=/secure/path/denylist.txt \
  bash scripts/export-public.sh --target <public-repo-path> [--allow-same-version] [--check | --apply [--push]] [--message <message>] [--co-author "Name <email>"]...

Archives tracked source files from HEAD, scans every exported file against the
private denylist, verifies V4 release version parity across server + iOS +
Android + CHANGELOG, runs ./verify.sh inside the clean archive, creates a single
snapshot commit in a temporary worktree of whtis/ownward, and fast-forwards
public main. Source Git history is never copied.
EOF
}

TARGET=""
MESSAGE=""
CO_AUTHORS=()
APPLY=0
PUSH=0
ALLOW_SAME_VERSION=0
SEMVER_RE='^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'
CO_AUTHOR_RE='^[^<>[:space:][:cntrl:]]([^<>[:cntrl:]]*[^<>[:space:][:cntrl:]])?[[:space:]]+<[^<>[:space:][:cntrl:]@]+@[^<>[:space:][:cntrl:]@]+>$'

add_co_author() {
  local entry=${1:-} existing
  if [ -z "$entry" ] || [[ "$entry" == *$'\n'* ]] || [[ "$entry" == *$'\r'* ]] || [[ ! "$entry" =~ $CO_AUTHOR_RE ]]; then
    echo "Invalid --co-author (expected single-line 'Name <email>'): $entry" >&2
    return 64
  fi
  if [ "${#CO_AUTHORS[@]}" -gt 0 ]; then
    for existing in "${CO_AUTHORS[@]}"; do
      [ "$existing" = "$entry" ] && return 0
    done
  fi
  CO_AUTHORS+=("$entry")
}

check_public_metadata() {
  local public_text lower_txt marker
  for public_text in "$@"; do
    [ -n "$public_text" ] || continue
    lower_txt=$(printf '%s' "$public_text" | tr '[:upper:]' '[:lower:]')
    if [[ "$lower_txt" == *"$SOURCE_SHA"* || "$lower_txt" == *"$SOURCE_SHA_SHORT"* ]]; then
      echo "Public commit metadata must not include a private source SHA." >&2
      exit 66
    fi
    while IFS= read -r marker || [ -n "$marker" ]; do
      case "$marker" in ""|'#'*) continue ;; esac
      if printf '%s' "$public_text" | grep -q -i -F -- "$marker"; then
        echo "Public commit metadata is blocked by the private denylist." >&2
        exit 66
      fi
    done < "$DENYLIST"
  done
}

read_package_version() {
  local file=$1 value
  [ -f "$file" ] || { echo "Release metadata is missing: $file" >&2; return 1; }
  value=$(bun -e 'const p = JSON.parse(await Bun.file(Bun.argv[1]).text()); if (typeof p?.version !== "string") process.exit(2); console.log(p.version);' "$file") || {
    echo "Could not read package version from $file." >&2; return 1;
  }
  [[ "$value" =~ $SEMVER_RE ]] || { echo "Invalid package version in $file: $value" >&2; return 1; }
  printf '%s\n' "$value"
}

read_changelog_version() {
  local file=$1 header value
  [ -f "$file" ] || { echo "Release metadata is missing: $file" >&2; return 1; }
  header=$(awk '/^##[[:space:]]+/{ print; exit }' "$file")
  if [[ ! "$header" =~ ^##[[:space:]]+\[([0-9]+\.[0-9]+\.[0-9]+)\]([[:space:]]|$) ]]; then
    echo "CHANGELOG.md must start with a ## [x.y.z] release heading." >&2
    return 1
  fi
  value=${BASH_REMATCH[1]}
  [[ "$value" =~ $SEMVER_RE ]] || { echo "Invalid CHANGELOG version: $value" >&2; return 1; }
  printf '%s\n' "$value"
}

read_ios_version() {
  local file=$1 mver over
  [ -f "$file" ] || { echo "Release metadata is missing: $file" >&2; return 1; }
  mver=$(grep -E 'MARKETING_VERSION:[[:space:]]*"?[0-9]+\.[0-9]+\.[0-9]+"?' "$file" | head -1 | sed -E 's/.*"?([0-9]+\.[0-9]+\.[0-9]+)"?.*/\1/')
  over=$(grep -E 'OwnwardVersionName:[[:space:]]*"[0-9]+\.[0-9]+\.[0-9]+"' "$file" | head -1 | sed -E 's/.*"([0-9]+\.[0-9]+\.[0-9]+)".*/\1/')
  [ -n "$mver" ] && [ "$mver" = "$over" ] || { echo "iOS MARKETING_VERSION ($mver) != OwnwardVersionName ($over) in $file" >&2; return 1; }
  printf '%s\n' "$mver"
}

read_android_version() {
  local file=$1 aver
  [ -f "$file" ] || { echo "Release metadata is missing: $file" >&2; return 1; }
  aver=$(grep -o 'versionName = "[^"]*"' "$file" | head -1 | cut -d'"' -f2)
  [[ "$aver" =~ $SEMVER_RE ]] || { echo "Invalid Android versionName in $file: $aver" >&2; return 1; }
  printf '%s\n' "$aver"
}

read_windows_version() {
  local cargo_file=$1 tauri_file=$2 cver tver
  [ -f "$cargo_file" ] || { echo "Release metadata is missing: $cargo_file" >&2; return 1; }
  [ -f "$tauri_file" ] || { echo "Release metadata is missing: $tauri_file" >&2; return 1; }
  cver=$(grep -E '^version[[:space:]]*=[[:space:]]*"[^"]+"' "$cargo_file" | head -1 | cut -d'"' -f2)
  tver=$(read_package_version "$tauri_file") || return 1
  [ -n "$cver" ] && [ "$cver" = "$tver" ] || { echo "Windows Cargo.toml version ($cver) != tauri.conf.json version ($tver)" >&2; return 1; }
  [[ "$cver" =~ $SEMVER_RE ]] || { echo "Invalid Windows version in $cargo_file: $cver" >&2; return 1; }
  printf '%s\n' "$cver"
}

version_component_gt() {
  local left=$1 right=$2
  if [ "${#left}" -ne "${#right}" ]; then
    [ "${#left}" -gt "${#right}" ]
  else
    [[ "$left" > "$right" ]]
  fi
}

version_gt() {
  local LC_ALL=C left=$1 right=$2 lm ln lp rm rn rp
  IFS=. read -r lm ln lp <<< "$left"
  IFS=. read -r rm rn rp <<< "$right"
  if [ "$lm" != "$rm" ]; then version_component_gt "$lm" "$rm"; return; fi
  if [ "$ln" != "$rn" ]; then version_component_gt "$ln" "$rn"; return; fi
  if [ "$lp" != "$rp" ]; then version_component_gt "$lp" "$rp"; return; fi
  return 1
}

while (($#)); do
  case "$1" in
    --target) [ $# -ge 2 ] || { echo "--target requires a value." >&2; usage >&2; exit 64; }; TARGET=$2; shift 2 ;;
    --message) [ $# -ge 2 ] || { echo "--message requires a value." >&2; usage >&2; exit 64; }; MESSAGE=$2; shift 2 ;;
    --co-author) [ $# -ge 2 ] || { echo "--co-author requires a value." >&2; usage >&2; exit 64; }; add_co_author "$2" || exit $?; shift 2 ;;
    --check) APPLY=0; PUSH=0; shift ;;
    --apply) APPLY=1; shift ;;
    --push) PUSH=1; shift ;;
    --allow-same-version) ALLOW_SAME_VERSION=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown argument: $1" >&2; usage >&2; exit 64 ;;
  esac
done
[ -n "$TARGET" ] || { usage >&2; exit 64; }
[ "$PUSH" -eq 0 ] || [ "$APPLY" -eq 1 ] || { echo "--push requires --apply." >&2; exit 64; }
DENYLIST=${OWNWARD_PUBLIC_DENYLIST:-"$HOME/.config/ownward/public-denylist.txt"}
[ -f "$DENYLIST" ] || { echo "Public denylist not found: $DENYLIST" >&2; exit 64; }

SOURCE=$(git rev-parse --show-toplevel 2>/dev/null) || { echo "Run from a Git checkout." >&2; exit 64; }
TARGET=$(cd "$TARGET" && pwd -P) || { echo "Public target is not a directory: $TARGET" >&2; exit 64; }
[ "$SOURCE" != "$TARGET" ] || { echo "Source and public target must be different checkouts." >&2; exit 64; }
git -C "$TARGET" rev-parse --is-inside-work-tree >/dev/null 2>&1 || { echo "Public target is not a Git checkout." >&2; exit 64; }

if [ -n "$(git -C "$SOURCE" status --porcelain)" ]; then
  echo "Source checkout is dirty; commit all reviewed changes first." >&2
  exit 65
fi
if [ -n "$(git -C "$TARGET" status --porcelain)" ]; then
  echo "Public target is dirty; clean or stash it before syncing." >&2
  exit 65
fi
[ "$(git -C "$TARGET" branch --show-current)" = "main" ] || { echo "Public target must be on main." >&2; exit 65; }

SOURCE_SHA=$(git -C "$SOURCE" rev-parse --verify 'HEAD^{commit}')
SOURCE_SHA_SHORT=$(git -C "$SOURCE" rev-parse --short "$SOURCE_SHA")
PUBLIC_AUTHOR_NAME=${OWNWARD_PUBLIC_AUTHOR_NAME:-"Ownward contributors"}
PUBLIC_AUTHOR_EMAIL=${OWNWARD_PUBLIC_AUTHOR_EMAIL:-"ownward@users.noreply.github.com"}
if [ "${#CO_AUTHORS[@]}" -gt 0 ]; then
  check_public_metadata "$MESSAGE" "$PUBLIC_AUTHOR_NAME" "$PUBLIC_AUTHOR_EMAIL" "${CO_AUTHORS[@]}"
else
  check_public_metadata "$MESSAGE" "$PUBLIC_AUTHOR_NAME" "$PUBLIC_AUTHOR_EMAIL"
fi
REMOTE=$(git -C "$TARGET" remote get-url origin 2>/dev/null || true)
case "$REMOTE" in
  git@github.com:whtis/ownward.git|https://github.com/whtis/ownward.git) ;;
  *) echo "Public target origin must be whtis/ownward (got: ${REMOTE:-none})." >&2; exit 65 ;;
esac
if git -C "$SOURCE" cat-file -e "$SOURCE_SHA:.gitmodules" 2>/dev/null; then
  echo "Public candidate must not contain .gitmodules." >&2
  exit 66
fi
# Include directories; pipefail also rejects an incomplete tree listing.
git -C "$SOURCE" ls-tree -r -t -z --full-tree --format='%(objectmode)%x09%(path)' "$SOURCE_SHA" | (
  shopt -s nocasematch
  while IFS= read -r -d '' entry; do
    mode=${entry%%$'\t'*}
    path=${entry#*$'\t'}
    case "${path##*/}" in config.json.cutover-*.before)
      echo 'Public export blocked: config.json.cutover-*.before in candidate tree.' >&2; exit 66 ;;
    esac
    case "$mode" in
      120000) echo "Public candidate must not contain symlinks: $path" >&2; exit 66 ;;
      160000) echo "Public candidate must not contain submodules: $path" >&2; exit 66 ;;
    esac
    case "$path" in config.json|config.json/*|.env|.env/*|data/*|prompts/owner.md)
      echo "Public candidate contains a private runtime path: $path" >&2; exit 66 ;;
    esac
  done
)

git -C "$TARGET" fetch --quiet origin main
[ "$(git -C "$TARGET" rev-parse HEAD)" = "$(git -C "$TARGET" rev-parse origin/main)" ] || {
  echo "Public target is not up to date with origin/main; pull it first." >&2
  exit 65
}

STAGE=$(mktemp -d "${TMPDIR:-/tmp}/ownward-public-export.XXXXXX")
ARCHIVE=$(mktemp "${TMPDIR:-/tmp}/ownward-public-export.XXXXXX")
PUBLISH_WORKTREE=""
cleanup() {
  [ -z "$PUBLISH_WORKTREE" ] || git -C "$TARGET" worktree remove --force "$PUBLISH_WORKTREE" >/dev/null 2>&1 || true
  rm -rf "$STAGE"
  rm -f "$ARCHIVE"
}
trap cleanup EXIT
git -C "$SOURCE" archive --format=tar "$SOURCE_SHA" > "$ARCHIVE"
tar -xf "$ARCHIVE" -C "$STAGE"

while IFS= read -r marker || [ -n "$marker" ]; do
  case "$marker" in ""|'#'*) continue ;; esac
  if grep -R -q -i -F -- "$marker" "$STAGE"; then
    echo "Public export blocked by the private denylist." >&2
    exit 66
  fi
done < "$DENYLIST"

SOURCE_VERSION=$(read_package_version "$STAGE/package.json") || exit 65
CHANGELOG_VERSION=$(read_changelog_version "$STAGE/CHANGELOG.md") || exit 65
IOS_VERSION=$(read_ios_version "$STAGE/clients/ios/project.yml") || exit 65
ANDROID_VERSION=$(read_android_version "$STAGE/clients/android/app/build.gradle.kts") || exit 65
if [ "$SOURCE_VERSION" != "$CHANGELOG_VERSION" ] || [ "$SOURCE_VERSION" != "$IOS_VERSION" ] || [ "$SOURCE_VERSION" != "$ANDROID_VERSION" ]; then
  echo "Release metadata mismatch: package.json=$SOURCE_VERSION, CHANGELOG=$CHANGELOG_VERSION, iOS=$IOS_VERSION, Android=$ANDROID_VERSION" >&2
  exit 65
fi
if [ -f "$STAGE/clients/windows/Cargo.toml" ]; then
  WINDOWS_VERSION=$(read_windows_version "$STAGE/clients/windows/Cargo.toml" "$STAGE/clients/windows/tauri.conf.json") || exit 65
  if [ "$SOURCE_VERSION" != "$WINDOWS_VERSION" ]; then
    echo "Release metadata mismatch: package.json=$SOURCE_VERSION, Windows=$WINDOWS_VERSION" >&2
    exit 65
  fi
fi
TARGET_VERSION=$(read_package_version "$TARGET/package.json") || exit 65

git -C "$STAGE" init --quiet
git -C "$STAGE" add -A --force
CANDIDATE_TREE=$(git -C "$STAGE" write-tree)
TARGET_TREE=$(git -C "$TARGET" rev-parse 'HEAD^{tree}')
if [ "$CANDIDATE_TREE" = "$TARGET_TREE" ]; then
  echo "Public target already matches this candidate; nothing to publish."
  exit 0
fi
if [ "$ALLOW_SAME_VERSION" -eq 1 ] && [ "$SOURCE_VERSION" = "$TARGET_VERSION" ]; then
  if [ "$APPLY" -eq 1 ] && [ -z "$MESSAGE" ]; then
    echo "--allow-same-version with --apply requires an explicit --message." >&2
    exit 64
  fi
elif ! version_gt "$SOURCE_VERSION" "$TARGET_VERSION"; then
  echo "Version gate failed: source version $SOURCE_VERSION must be greater than public version $TARGET_VERSION (or pass --allow-same-version for non-release fixes)." >&2
  exit 65
fi

# Symlink node_modules strictly for running ./verify.sh on the archived tree (ARCHIVE itself is untouched and reused below).
ln -s "$SOURCE/node_modules" "$STAGE/node_modules"
echo "Running ./verify.sh against the archived public snapshot..."
(cd "$STAGE" && OWNWARD_PUBLIC_DENYLIST="$DENYLIST" ./verify.sh)

if [ "$APPLY" -eq 0 ]; then
  echo "Check passed for Ownward $SOURCE_VERSION. Re-run with --apply [--push] to update $TARGET."
  exit 0
fi

PUBLISH_WORKTREE=$(mktemp -d "${TMPDIR:-/tmp}/ownward-public-commit.XXXXXX")
rmdir "$PUBLISH_WORKTREE"
git -C "$TARGET" worktree add --quiet --detach "$PUBLISH_WORKTREE" HEAD
git -C "$PUBLISH_WORKTREE" rm -r --ignore-unmatch . >/dev/null
tar -xf "$ARCHIVE" -C "$PUBLISH_WORKTREE"
git -C "$PUBLISH_WORKTREE" add -A --force
if git -C "$PUBLISH_WORKTREE" diff --cached --quiet; then
  echo "Public target already matches this candidate; nothing to publish."
  exit 0
fi

if [ -z "$MESSAGE" ]; then MESSAGE="release: Ownward $SOURCE_VERSION"; fi
check_public_metadata "$MESSAGE"

COMMIT_ARGS=(-m "$MESSAGE")
if [ "${#CO_AUTHORS[@]}" -gt 0 ]; then
  for co_author in "${CO_AUTHORS[@]}"; do
    COMMIT_ARGS+=(--trailer "Co-authored-by: $co_author")
  done
fi
git -C "$PUBLISH_WORKTREE" -c user.name="$PUBLIC_AUTHOR_NAME" -c user.email="$PUBLIC_AUTHOR_EMAIL" commit "${COMMIT_ARGS[@]}"
CANDIDATE=$(git -C "$PUBLISH_WORKTREE" rev-parse HEAD)
if [ "$PUSH" -eq 1 ]; then
  git -C "$PUBLISH_WORKTREE" push origin HEAD:main
  git -C "$TARGET" fetch --quiet origin main
  git -C "$TARGET" merge --ff-only origin/main
else
  git -C "$TARGET" merge --ff-only "$CANDIDATE"
  echo "Local public commit created ($CANDIDATE) but not pushed."
fi
echo "Public release complete: $(git -C "$TARGET" rev-parse --short HEAD)"
