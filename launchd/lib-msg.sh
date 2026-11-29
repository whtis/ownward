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
