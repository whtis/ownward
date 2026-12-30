#!/bin/bash
# 独立 iPhone 17e 测试设备。不会重装现有设备上的 App，也不会向系统钥匙串添加证书。
set -euo pipefail
cd "$(dirname "$0")/.."
ios="$PWD"
work=$(mktemp -d "${TMPDIR:-/tmp}/ownward-pilot.XXXXXX")
device=
fixture=
cleanup() {
    if [[ -n ${fixture:-} ]]; then kill "$fixture" 2>/dev/null || true; fi
    if [[ -n ${device:-} ]]; then xcrun simctl delete "$device" || true; fi
    if [[ -d "$work" && ${work##*/} == ownward-pilot.?????? ]]; then rm -r -- "$work"; fi
}
trap cleanup EXIT
device=$(xcrun simctl create "Ownward Pilot $$" com.apple.CoreSimulator.SimDeviceType.iPhone-17e)
destination="platform=iOS Simulator,id=$device"
[[ -f Signing.xcconfig ]] || cp Signing.xcconfig.example Signing.xcconfig
xcodegen generate --quiet
xcodebuild -project Ownward.xcodeproj -scheme Ownward -destination "$destination" \
    -derivedDataPath build/DerivedData -configuration Debug build | tail -15
app="$ios/build/DerivedData/Build/Products/Debug-iphonesimulator/Ownward.app"
cd "$work"
# 短期 CA 和叶证书限本次测试，一次性信任只装入刚刚创建的模拟器。
openssl req -x509 -newkey rsa:2048 -keyout ca.key -out ca.pem -nodes -days 1 -subj '/CN=Ownward Pilot Test' \
    -addext 'basicConstraints=critical,CA:TRUE' -addext 'keyUsage=critical,keyCertSign,cRLSign' 2>/dev/null
openssl req -newkey rsa:2048 -keyout leaf.key -out leaf.csr -nodes -subj '/CN=127.0.0.1' 2>/dev/null
printf '%s\n' 'subjectAltName=IP:127.0.0.1' 'extendedKeyUsage=serverAuth' 'basicConstraints=CA:FALSE' 'keyUsage=digitalSignature,keyEncipherment' >leaf.ext
openssl x509 -req -in leaf.csr -CA ca.pem -CAkey ca.key -CAcreateserial -days 1 -out leaf.pem -extfile leaf.ext
xcrun simctl bootstatus "$device" -b
xcrun simctl keychain "$device" add-root-cert ca.pem
xcrun simctl install "$device" "$app"
installed=$(xcrun simctl get_app_container "$device" ai.ownward.app app)
before=$(shasum -a 256 "$installed/Ownward.debug.dylib")
echo "$before"
bun "$ios/pilot-smoke/fixture.ts" &
fixture=$!
for _ in {1..200}; do [[ -s origin ]] && break; sleep 0.1; done
[[ -s origin ]]
mkdir Tests
cp "$ios/pilot-smoke/project.yml" .
sed "s|TEST_ORIGIN|$(cat origin)|" "$ios/pilot-smoke/PilotTests.swift" >Tests/PilotTests.swift
xcodegen generate --quiet
result="$ios/build/pilot-$$.xcresult"
echo "$result"
xcodebuild -project Pilot.xcodeproj -scheme Pilot -destination "$destination" -derivedDataPath build \
    -resultBundlePath "$result" -parallel-testing-enabled NO test | tail -28
[[ "$before" == "$(shasum -a 256 "$installed/Ownward.debug.dylib")" ]]
