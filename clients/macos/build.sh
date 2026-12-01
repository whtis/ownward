#!/bin/bash
# Ownward 桌面版（macOS）构建：swiftc 单文件 → Ownward.app（ad-hoc 签名，本机用）。零依赖，只要 Xcode 命令行工具。
#
#   clients/macos/build.sh             构建到 clients/macos/build/Ownward.app
#   clients/macos/build.sh --install   构建并装到 ~/Applications/Ownward.app（在跑的先退出，装完打开）
#
# 版本：CFBundleShortVersionString = 根 package.json 的 version；CFBundleVersion = YYYYMMDDN（当天第 N 次构建，
# 按已装的那份递增，见全局开发规范 1a）。连哪个 daemon：默认 http://127.0.0.1:4517，改用 `defaults write ai.ownward.desktop url <地址>`。
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"; ROOT="$(cd "$HERE/../.." && pwd)"
OUT="$HERE/build"; APP="$OUT/Ownward.app"; DEST="$HOME/Applications/Ownward.app"
INSTALL=0; [ "${1:-}" = "--install" ] && INSTALL=1

VERSION=$(/usr/bin/python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["version"])' "$ROOT/package.json")
[ -n "$VERSION" ] || { echo "package.json 里读不到 version" >&2; exit 1; }
TODAY=$(date +%Y%m%d); N=1
PREV=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleVersion' "$DEST/Contents/Info.plist" 2>/dev/null || true)
if [ "${PREV:0:8}" = "$TODAY" ]; then N=$(( ${PREV:8} + 1 )); fi
BUILD="$TODAY$N"

rm -rf "$APP"; mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
echo "== 编译（${VERSION} / ${BUILD}）"
swiftc -O -swift-version 5 -target "$(uname -m)-apple-macos14.0" \
  -framework Cocoa -framework WebKit -framework Carbon -framework QuartzCore \
  "$HERE/Ownward.swift" \
  "$HERE/Pet/PetModels.swift" \
  "$HERE/Pet/PetRenderer.swift" \
  "$HERE/Pet/OwnwardClient.swift" \
  "$HERE/Pet/PetPanel.swift" \
  "$HERE/Pet/QuickPopover.swift" \
  "$HERE/Pet/PetManager.swift" \
  -o "$APP/Contents/MacOS/Ownward"

echo "== 阿柴桌宠资源"
cp "$HERE/Pet/achai-cutout.png" "$APP/Contents/Resources/achai-cutout.png"
cp "$HERE/Pet/pet.json" "$APP/Contents/Resources/pet.json"

echo "== 图标"
ICONSET="$OUT/Ownward.iconset"; rm -rf "$ICONSET"
swift "$HERE/make-icon.swift" "$ICONSET" >/dev/null
iconutil -c icns "$ICONSET" -o "$APP/Contents/Resources/Ownward.icns"

cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key><string>ai.ownward.desktop</string>
  <key>CFBundleName</key><string>Ownward</string>
  <key>CFBundleDisplayName</key><string>Ownward</string>
  <key>CFBundleExecutable</key><string>Ownward</string>
  <key>CFBundleIconFile</key><string>Ownward</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>$VERSION</string>
  <key>CFBundleVersion</key><string>$BUILD</string>
  <key>CFBundleDevelopmentRegion</key><string>zh_CN</string>
  <key>LSMinimumSystemVersion</key><string>14.0</string>
  <key>LSApplicationCategoryType</key><string>public.app-category.productivity</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSSupportsAutomaticGraphicsSwitching</key><true/>
  <key>NSHumanReadableCopyright</key><string>© $(date +%Y) Tis Wu. All rights reserved.</string>
  <!-- 只连本机 daemon（http://127.0.0.1）：ATS 只放开本地网络，别的照旧要 https -->
  <key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>
  <key>CFBundleURLTypes</key>
  <array>
    <dict>
      <key>CFBundleURLName</key><string>ai.ownward.desktop</string>
      <key>CFBundleURLSchemes</key><array><string>ownward</string></array>
    </dict>
  </array>
</dict>
</plist>
PLIST
plutil -lint "$APP/Contents/Info.plist" >/dev/null
codesign --force --sign - "$APP" >/dev/null 2>&1
echo "== 构建完成：${APP}"

if [ "$INSTALL" = 1 ]; then
  # 在跑的先退出，确认真退了再换（开着弹框退不掉时中止，不往在跑的包里覆盖）
  if pgrep -x Ownward >/dev/null; then osascript -e 'tell application id "ai.ownward.desktop" to quit' >/dev/null 2>&1 || true; fi
  for _ in $(seq 1 20); do pgrep -x Ownward >/dev/null || break; sleep 0.5; done
  if pgrep -x Ownward >/dev/null; then echo "!! Ownward 还在运行（可能有弹框挡着退出），先手动退出再装" >&2; exit 1; fi
  mkdir -p "$HOME/Applications"; rm -rf "$DEST"; ditto "$APP" "$DEST"
  echo "== 已安装：${DEST}"
  open "$DEST"
fi
