"""在已启动的空白英文 Android 模拟器上验证同一份 Debug APK。

cd clients/android && ./gradlew :app:assembleDebug
python3 draft-model-smoke.py emulator-5554 /path/to/new-evidence-dir
要求 adb、bun 在 PATH。只连接临时本地假主机，不清除数据或覆盖已有应用。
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


def wait_for(label, save=None):
    deadline = time.monotonic() + 45
    while time.monotonic() < deadline:
        raw = adb("exec-out", "uiautomator", "dump", "/dev/tty")
        if b"</hierarchy>" not in raw:
            continue
        xml = raw[:raw.index(b"</hierarchy>") + len(b"</hierarchy>")]
        nodes = {n.get(k): n for n in ET.fromstring(xml).iter("node") for k in ("text", "content-desc")
                 if n.get("package") == APP and n.get(k)}
        if label in nodes:
            if save:
                (OUT / f"{save}.xml").write_bytes(xml)
                (OUT / f"{save}.png").write_bytes(adb("exec-out", "screencap", "-p"))
                print("Captured", save, flush=True)
            return nodes
    raise AssertionError(f"Missing UI element: {label}")


def tap(nodes, label):
    adb("shell", "input", "tap", *point(nodes[label]))


def screen(node):
    # 安卓模拟器的 screencap 为 RGBA8888，按首次渲染时可访问节点的上下边界切行。
    image = adb("exec-out", "screencap")
    width = int.from_bytes(image[:4], "little")
    height = int.from_bytes(image[4:8], "little")
    stride = width * 4
    assert len(image) - height * stride in (12, 16)
    pixels = image[-height * stride:]
    _, top, _, bottom = map(int, re.findall(r"\d+", node.get("bounds")))
    return pixels[top * stride:bottom * stride], pixels[bottom * stride:]


def apk_digest():
    path = adb("shell", "pm", "path", APP).decode().strip().removeprefix("package:")
    return adb("shell", "sha256sum", path).decode().split()[0]


def check(base):
    REV.write_text("0")
    adb("install", "--no-streaming", APK)
    digest = hashlib.sha256(APK.read_bytes()).hexdigest()
    assert apk_digest() == digest
    print("APK", digest, flush=True)
    adb("shell", "am", "start", "-W", "-n", APP + "/.MainActivity")
    for label, value in (("Server address", base), ("API Token", "pilot-test")):
        tap(wait_for(label), label)
        time.sleep(.7)
        adb("shell", "input", "text", value)
        adb("shell", "input", "keyevent", "KEYCODE_BACK")
        time.sleep(.5)
    for label in ("Connect", "New chat", "Ownward", "gpt-test · high", "Codex"):
        tap(wait_for(label), label)
    tap(wait_for("Compare models"), "Compare models")
    mini = "GPT Mini gpt-mini No Fast support · low"
    initial = wait_for(mini, "base")
    assert "GPT Test · Default gpt-test Supports Fast · low / high" in initial
    heading = initial["Compare Codex models"]
    original, body = screen(heading)
    tap(initial, "Back to list")

    # 连续加载时系统可能省略 WebView 可访问性子节点。A 仅改标题，B 保留
    # A 的标题、在正文首行增加提示。回滚后整个页面逐像素复原并能点选。
    for rev, name in (("1", "a"), ("2", "b"), ("0", "rollback")):
        REV.write_text(rev)
        tap(wait_for("Compare models"), "Compare models")
        wait_for("Back to list")
        deadline = time.monotonic() + 30
        while True:
            title, content = screen(heading)
            if rev == "1" and title != original and content == body:
                changed = title
                break
            if rev == "2" and title == changed and content != body:
                break
            if rev == "0" and title == original and content == body:
                break
            assert time.monotonic() < deadline, f"Unexpected rendering in {name}"
            time.sleep(.5)
        page = wait_for("Back to list", name)
        if rev == "0":
            tap(initial, mini)
        else:
            tap(page, "Back to list")
    assert "high" not in wait_for("low", "picked")
    for rev in ("bad", "off"):
        REV.write_text(rev)
        tap(wait_for("Compare models"), "Compare models")
        fallback = wait_for("Comparison unavailable. Choose a model from the original list.", rev)
        tap(fallback, "Back to list")
        wait_for("GPT Mini")
    x, y = point(wait_for("GPT Test")["GPT Test"])
    adb("shell", "input", "swipe", x, y, x, 100, 350)
    tap(wait_for("Use for this message"), "Use for this message")
    wait_for("gpt-mini · low", "draft")
    for rev in ("old", "unsupported"):
        REV.write_text(rev)
        tap(wait_for("gpt-mini · low"), "gpt-mini · low")
        assert "Compare models" not in wait_for("GPT Mini", rev)
        adb("shell", "input", "keyevent", "KEYCODE_BACK")
    assert apk_digest() == digest
    with urllib.request.urlopen(base + "/test/status", timeout=5) as status:
        assert json.load(status)["writes"] == []
    print("PASS unchanged APK and no business writes")


assert adb("shell", "getprop", "ro.kernel.qemu").strip() == b"1"
assert not adb("shell", "pm", "list", "packages", APP).strip(), "Use a fresh emulator"
OUT.mkdir(parents=True, exist_ok=False)
with subprocess.Popen(["bun", ROOT.parents[1] / "scripts/draft-model-fixture.ts", "0", REV, "--android"],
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
