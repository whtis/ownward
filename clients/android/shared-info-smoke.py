"""在空白英文 Android 模拟器上验收两张新增主机只读共享页（模型能力详情 + 额度说明）。

cd clients/android && ./gradlew :app:assembleDebug
python3 clients/android/shared-info-smoke.py emulator-5554 /path/to/new-evidence-dir
"""
import hashlib
import json
import re
import subprocess
import sys
import time
import urllib.request
import xml.etree.ElementTree as ET
from pathlib import Path

ROOT = Path(__file__).resolve().parent
APP = "ai.ownward.app"
APK = ROOT / "app/build/outputs/apk/debug/app-debug.apk"
SERIAL, output_dir = sys.argv[1:]
OUT = Path(output_dir)
REV = OUT / "revision"
if not re.fullmatch(r"emulator-[0-9]+", SERIAL) or not __debug__:
    raise SystemExit("An explicit emulator serial and enabled Python assertions are required")


def adb(*args):
    return subprocess.check_output(["adb", "-s", SERIAL, *map(str, args)], timeout=60)


def point(node):
    x, y, right, bottom = map(int, re.findall(r"\d+", node.get("bounds")))
    return (x + right) // 2, (y + bottom) // 2


def wait_for(label, save=None, contains=False):
    deadline = time.monotonic() + 45
    while time.monotonic() < deadline:
        raw = adb("exec-out", "uiautomator", "dump", "/dev/tty")
        if b"</hierarchy>" not in raw:
            continue
        xml = raw[:raw.index(b"</hierarchy>") + len(b"</hierarchy>")]
        nodes = {n.get(k): n for n in ET.fromstring(xml).iter("node") for k in ("text", "content-desc")
                 if n.get("package") == APP and n.get(k)}
        matched = next((k for k in nodes if (label in k if contains else k == label)), None)
        if matched is not None:
            if save:
                (OUT / f"{save}.xml").write_bytes(xml)
                (OUT / f"{save}.png").write_bytes(adb("exec-out", "screencap", "-p"))
                print("Captured", save, flush=True)
            return nodes, matched
        time.sleep(0.3)
    raise AssertionError(f"Missing UI element: {label}")


def tap(nodes, key):
    adb("shell", "input", "tap", *point(nodes[key]))


def apk_digest():
    path = adb("shell", "pm", "path", APP).decode().strip().removeprefix("package:")
    return adb("shell", "sha256sum", path).decode().split()[0]


def webview_pixels(nodes):
    # 与 draft-model-smoke.py 相同：Android WebView 重复打开时 UIAutomator 可能省略可访问性子节点，
    # 因此同时读取 WebView 区域像素用于确认内容确实渲染且随服务端热更新变化。
    raw = adb("exec-out", "screencap")
    width = int.from_bytes(raw[:4], "little")
    height = int.from_bytes(raw[4:8], "little")
    stride = width * 4
    assert len(raw) - height * stride in (12, 16)
    pixels = raw[-height * stride:]
    # 截取顶栏以下的主内容区域（y=220..900）
    return pixels[220 * stride:900 * stride]


def has_rendered_text(region):
    # 至少存在两种不同颜色（背景 + 渲染文字），排除空白页
    first = region[:4]
    return any(region[i:i + 4] != first for i in range(0, len(region), 16))


def check(base):
    REV.write_text("0")
    adb("install", "--no-streaming", APK)
    digest = hashlib.sha256(APK.read_bytes()).hexdigest()
    assert apk_digest() == digest
    print("APK", digest, flush=True)
    adb("shell", "am", "start", "-W", "-n", APP + "/.MainActivity")
    for label, value in (("Server address", base), ("API Token", "pilot-test")):
        nodes, key = wait_for(label)
        tap(nodes, key)
        time.sleep(0.7)
        adb("shell", "input", "text", value)
        adb("shell", "input", "keyevent", "KEYCODE_BACK")
        time.sleep(0.5)
    for label in ("Connect", "New chat", "Ownward"):
        nodes, key = wait_for(label)
        tap(nodes, key)

    # 1. 模型能力详情：打开引擎选择器 → 点击 Capabilities → 0 → 2 (Preview B) → bad 降级
    nodes, key = wait_for("gpt-test · high")
    tap(nodes, key)
    nodes, key = wait_for("Codex")
    tap(nodes, key)
    nodes, key = wait_for("Capabilities")
    tap(nodes, key)
    nodes, _ = wait_for("Codex Model Capabilities", "cap-base")
    cap_base_px = webview_pixels(nodes)
    assert has_rendered_text(cap_base_px), "cap-base WebView is blank"
    tap(nodes, "Back")

    REV.write_text("2")
    nodes, key = wait_for("Capabilities")
    tap(nodes, key)
    nodes, _ = wait_for("Back")
    deadline = time.monotonic() + 25
    while True:
        px = webview_pixels(nodes)
        if has_rendered_text(px) and px != cap_base_px:
            break
        assert time.monotonic() < deadline, "cap-b did not update WebView pixels"
        time.sleep(0.4)
    nodes, _ = wait_for("Back", "cap-b")
    tap(nodes, "Back")

    REV.write_text("bad")
    nodes, key = wait_for("Capabilities")
    tap(nodes, key)
    nodes, _ = wait_for("Details unavailable. Return to the previous view.", "cap-bad")
    tap(nodes, "Back")

    # 关掉引擎选择器回到草稿页
    REV.write_text("0")
    adb("shell", "input", "keyevent", "KEYCODE_BACK")
    time.sleep(0.6)

    # 2. 额度说明：点击输入区 Codex 额度条 → Quota guide → 0 → 2 → off 降级
    nodes, key = wait_for("Codex Used", contains=True)
    tap(nodes, key)
    nodes, key = wait_for("Quota guide")
    tap(nodes, key)
    nodes, _ = wait_for("Back")
    deadline = time.monotonic() + 25
    while True:
        quota_base_px = webview_pixels(nodes)
        if has_rendered_text(quota_base_px):
            break
        assert time.monotonic() < deadline, "quota-base WebView remained blank"
        time.sleep(0.4)
    nodes, _ = wait_for("Back", "quota-base")
    tap(nodes, "Back")

    REV.write_text("2")
    nodes, key = wait_for("Quota guide")
    tap(nodes, key)
    nodes, _ = wait_for("Back")
    deadline = time.monotonic() + 25
    while True:
        px = webview_pixels(nodes)
        if has_rendered_text(px) and px != quota_base_px:
            break
        assert time.monotonic() < deadline, "quota-b did not update WebView pixels"
        time.sleep(0.4)
    nodes, _ = wait_for("Back", "quota-b")
    tap(nodes, "Back")

    REV.write_text("off")
    nodes, key = wait_for("Quota guide")
    tap(nodes, key)
    nodes, _ = wait_for("Details unavailable. Return to the previous view.", "quota-off")
    tap(nodes, "Back")

    assert apk_digest() == digest
    with urllib.request.urlopen(base + "/test/status", timeout=5) as status:
        assert json.load(status)["writes"] == []
    print("PASS shared-info Android unchanged APK and no business writes")


assert adb("shell", "getprop", "ro.kernel.qemu").strip() == b"1"
assert not adb("shell", "pm", "list", "packages", APP).strip(), "Use a fresh emulator"
OUT.mkdir(parents=True, exist_ok=False)
with subprocess.Popen(["bun", ROOT.parents[1] / "scripts/shared-pages-fixture.ts", "0", REV, "--android"],
                      stdout=subprocess.PIPE, text=True) as fixture:
    try:
        base = fixture.stdout.readline().strip().rstrip("/")
        assert re.fullmatch(r"http://127\.0\.0\.1:\d+", base)
        port = "tcp:" + base.rsplit(":", 1)[1]
        adb("reverse", "--no-rebind", port, port)
        try:
            check(base)
        finally:
            adb("reverse", "--remove", port)
    finally:
        fixture.terminate()
