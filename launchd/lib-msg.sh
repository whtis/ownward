# Sourced by the install scripts: msg "<English>" "<中文>" prints one line in the user's language.
# Chinese when OWNWARD_LANG / LC_ALL / LC_MESSAGES / LANG starts with zh, or when the locale is
# unset, C/POSIX or en* and macOS's first preferred language is Chinese. OWNWARD_LANG=en forces English.
ownward_msg_lang() {
  local lang="${OWNWARD_LANG:-}"
  if [ -z "$lang" ]; then
    lang="${LC_ALL:-${LC_MESSAGES:-${LANG:-}}}"
    case "$lang" in
      zh*) ;;
      ""|C|C.*|POSIX|en*) lang="$(defaults read -g AppleLanguages 2>/dev/null | sed -n '2s/[^A-Za-z-]//gp' || true)" ;;
    esac
  fi
  case "$lang" in zh*) echo zh ;; *) echo en ;; esac
}
OWNWARD_MSG_LANG="$(ownward_msg_lang)"
msg() { if [ "$OWNWARD_MSG_LANG" = zh ]; then printf '%s\n' "$2"; else printf '%s\n' "$1"; fi; }

# Dynamically build LaunchAgent PATH matching src/config/cli-probe.ts so background
# Runner/daemon find agy, claude, codex, codebuddy, node (nvm/fnm/volta), bun, and go.
ownward_build_launchd_path() {
  local result="" seen=":" dir latest_nvm IFS_SAVE="$IFS"
  _ownward_add_path() {
    local d="$1"
    [ -n "$d" ] || return 0
    case "$seen" in *":$d:"*) return 0 ;; esac
    seen="${seen}${d}:"
    result="${result:+${result}:}${d}"
  }
  if [ -n "${OWNWARD_BUN:-}" ]; then _ownward_add_path "$(dirname "$OWNWARD_BUN")"; fi
  _ownward_add_path "$HOME/.local/bin"
  _ownward_add_path "$HOME/.bun/bin"
  for dir in \
    "$HOME/.antigravity/antigravity/bin" \
    "/Applications/Antigravity.app/Contents/Resources/app/bin" \
    "$HOME/.npm-global/bin" \
    "$HOME/.volta/bin"
  do
    if [ -d "$dir" ]; then _ownward_add_path "$dir"; fi
  done
  IFS=':'
  for dir in ${PATH:-}; do
    case "$dir" in
      *nvm*|*fnm*|*volta*)
        if [ -d "$dir" ]; then _ownward_add_path "$dir"; fi
        ;;
    esac
  done
  IFS="$IFS_SAVE"
  if [ -d "$HOME/.nvm/versions/node" ]; then
    latest_nvm="$(ls -1d "$HOME/.nvm/versions/node"/*/bin 2>/dev/null | tail -1 || true)"
    if [ -n "$latest_nvm" ] && [ -d "$latest_nvm" ]; then _ownward_add_path "$latest_nvm"; fi
  fi
  for dir in \
    "$HOME/.local/share/fnm/aliases/default/bin" \
    "$HOME/Library/Application Support/fnm/aliases/default/bin" \
    "$HOME/.fnm/aliases/default/bin"
  do
    if [ -d "$dir" ]; then _ownward_add_path "$dir"; fi
  done
  _ownward_add_path "/opt/homebrew/bin"
  _ownward_add_path "/usr/local/bin"
  for dir in "/usr/local/go/bin" "$HOME/go/bin"; do
    if [ -d "$dir" ]; then _ownward_add_path "$dir"; fi
  done
  for dir in /usr/bin /bin /usr/sbin /sbin; do
    _ownward_add_path "$dir"
  done
  unset -f _ownward_add_path
  printf '%s\n' "$result"
}

ownward_realpath() {
  local target="${1:-}"
  [ -n "$target" ] || return 0
  if [ -d "$target" ]; then
    (cd "$target" 2>/dev/null && pwd -P) || printf '%s\n' "$target"
  else
    printf '%s\n' "$target"
  fi
}

# Read EnvironmentVariables.<key> from an existing macOS LaunchAgent plist; prints nothing on missing/invalid plist.
ownward_plist_env() {
  local plist="${1:-}" key="${2:-}" bun_bin="${3:-${OWNWARD_BUN:-bun}}"
  [ -f "$plist" ] && [ -n "$key" ] || return 0
  plutil -convert json -o - "$plist" 2>/dev/null \
    | "$bun_bin" -e 'try{const x=JSON.parse(await Bun.stdin.text());const v=x?.EnvironmentVariables?.[process.argv[1]];if(typeof v==="string"&&v)console.log(v);}catch{}' "$key" 2>/dev/null || true
}

# Read WorkingDirectory from an existing LaunchAgent plist.
ownward_plist_workdir() {
  local plist="${1:-}" bun_bin="${2:-${OWNWARD_BUN:-bun}}"
  [ -f "$plist" ] || return 0
  plutil -convert json -o - "$plist" 2>/dev/null \
    | "$bun_bin" -e 'try{const x=JSON.parse(await Bun.stdin.text());if(typeof x?.WorkingDirectory==="string"&&x.WorkingDirectory)console.log(x.WorkingDirectory);}catch{}' 2>/dev/null || true
}

# When upgrading an existing V4 LaunchAgent from the same source directory, inherit split-data / overlay env vars
# that were not explicitly overridden in the caller's environment.
ownward_inherit_v4_env() {
  local plist="${1:-}" source_root="${2:-}" bun_bin="${3:-${OWNWARD_BUN:-bun}}"
  [ -f "$plist" ] || return 0
  local existing_source cur_real prev_real key val
  existing_source="$(ownward_plist_env "$plist" OWNWARD_SOURCE_ROOT "$bun_bin")"
  [ -n "$existing_source" ] || existing_source="$(ownward_plist_workdir "$plist" "$bun_bin")"
  [ -n "$existing_source" ] || return 0
  cur_real="$(ownward_realpath "$source_root")"
  prev_real="$(ownward_realpath "$existing_source")"
  [ "$cur_real" = "$prev_real" ] || return 0
  for key in OWNWARD_DATA_ROOT OWNWARD_CONFIG_ROOT OWNWARD_V4_OVERLAY OWNWARD_CONFIG_OVERLAY OWNWARD_COMPAT_V3; do
    if [ -z "${!key:-}" ]; then
      val="$(ownward_plist_env "$plist" "$key" "$bun_bin")"
      if [ -n "$val" ]; then
        export "$key=$val"
      fi
    fi
  done
}
