#!/usr/bin/env python3
"""录制真机 adb shell 原始 stdout，供无设备环境回放采集链路。

设计见 perfara/tests/fixtures/devices/README.md。关键约束：
  - 只录原始 stdout（dumpsys / /proc / settings），不录采集后的指标 JSON；
  - 自动脱敏：设备序列号、包名、UID、应用私有路径、真实型号/品牌 —— 绝不裸样本入库；
  - meta.json.samples 声明通道→文件映射，回放端缺通道跳过，不误判为解析失败。

用法：
  python tools/record_device_samples.py --list
  python tools/record_device_samples.py --device <serial> --package <pkg>
  python tools/record_device_samples.py --device <serial> --package <pkg> \
      --out perfara/tests/fixtures/devices/seed-a13-120 --source seed --interval 1.2
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_OUT_DIR = ROOT / "perfara" / "tests" / "fixtures" / "devices"

DUMPSYS_TIMEOUT = 25  # 秒：dumpsys SurfaceFlinger / meminfo 在慢机上可能 >10s


def find_adb() -> str:
    """优先用 PATH 里的 adb；否则找仓库内 platform-tools。"""
    found = shutil.which("adb")
    if found:
        return found
    for rel in ("tools/platform-tools/adb.exe", "tools/platform-tools/adb",
                "platform-tools/adb.exe", "platform-tools/adb"):
        p = ROOT / rel
        if p.exists():
            return str(p)
    raise SystemExit("找不到 adb：请把它加入 PATH 或放到 tools/platform-tools/")


def run_adb(adb: str, serial: str, cmd: str, timeout: int = DUMPSYS_TIMEOUT) -> str:
    """执行 adb -s <serial> shell <cmd>，返回原始 stdout（失败返回空串，不抛）。"""
    argv = [adb, "-s", serial, "shell", cmd]
    try:
        r = subprocess.run(argv, capture_output=True, timeout=timeout)
        out = r.stdout.decode("utf-8", errors="replace")
        # 部分 ROM 把错误写进 stderr；失败时留一句标记便于回放端识别「通道不可用」
        if r.returncode != 0 and not out.strip():
            err = r.stderr.decode("utf-8", errors="replace").strip()
            return f"[adb-exit-{r.returncode}] {err}" if err else ""
        return out
    except subprocess.TimeoutExpired:
        return f"[adb-timeout-{timeout}s]"
    except Exception as e:  # noqa: BLE001 - 录制脚本，任何异常都降级为空通道
        return f"[adb-error] {e}"


class Redactor:
    """按 README 脱敏铁律替换原始文本里的敏感串，保持原始格式可解析。

    必须脱敏（禁止裸样本入库）：设备序列号、真实包名、UID、应用私有路径、
    品牌 / 型号 / 设备代号（dumpsys 输出里到处都是，由 `getprop` 读取后动态替换）。
    """

    def __init__(self, serial: str, package: str, uid: str | None,
                 model: str = "", brand: str = "", device: str = ""):
        self.serial = serial
        self.package = package
        self.uid = uid
        # 替换顺序：长的、特征强的先替换，避免短串先命中破坏长串。
        # 值统一占位，保持被替换串的「词」边界，不破坏 dumpsys 的 key=value 结构。
        pairs: list[tuple[str, str]] = []
        if serial:
            pairs.append((serial, "<DEVICE_SERIAL>"))
        if package:
            pairs.append((package, "com.example.app"))
        # 真实型号/品牌/设备代号 → 平台标签占位（回放端只需结构，不认具体型号）
        for val in (model, device, brand):
            if val and len(val) >= 2 and val not in ("Android", "generic"):
                pairs.append((val, "AndroidDevice"))
        # UID 只按独立数字串替换，避免误伤时间戳/帧计数
        self.rules: list[tuple[re.Pattern, str]] = []
        for val, repl in pairs:
            self.rules.append((re.compile(re.escape(val), re.IGNORECASE), repl))
        if uid and uid.isdigit():
            self.rules.append((re.compile(rf"\b{uid}\b"), "10000"))
        # 应用私有路径 /data/user/N → /data/user/0，避免暴露多用户 id
        self.rules.append((re.compile(r"/data/user/\d+/"), "/data/user/0/"))
        # 兜底：任何 com.xxx.yyy 形态的包名（含系统组件 com.android.server.* 、
        # 被测应用之外暴露「装了什么」的 com.android.chrome）统一中性化。
        # com.example.app 本身也匹配此正则，替换成自身，幂等无害。
        self.rules.append((re.compile(r"\bcom\.[a-zA-Z][a-zA-Z0-9_]*(?:\.[a-zA-Z][a-zA-Z0-9_]*)+"),
                           "com.example.app"))

    def __call__(self, text: str) -> str:
        for pat, repl in self.rules:
            text = pat.sub(repl, text)
        return text


def get_device_meta(adb: str, serial: str) -> dict:
    """读取设备型号/品牌/Android 版本/刷新率，全部脱敏后只留平台标签。"""
    def prop(name: str) -> str:
        return run_adb(adb, serial, f"getprop {name}", timeout=10).strip()

    android = prop("ro.build.version.release") or "unknown"
    sdk = prop("ro.build.version.sdk") or "0"
    refresh = "60"
    fps = run_adb(adb, serial,
                  "dumpsys display | grep -m1 -oE 'mOverrideRefreshRate=[0-9]+|refreshRate=[0-9.]+' ",
                  timeout=15)
    m = re.search(r"(\d+(?:\.\d+)?)", fps)
    if m:
        try:
            refresh = str(int(float(m.group(1))))
        except ValueError:
            pass
    # 品牌/型号不入库：按脱敏铁律，device 只留平台标签占位（回放端按 brand/model 分组即可）
    return {
        "serial": "<DEVICE_SERIAL>",
        "brand": "Generic",
        "model": "AndroidDevice",
        "android": android,
        "sdk": int(sdk) if sdk.isdigit() else 0,
        "refreshRate": int(refresh) if refresh.isdigit() else 60,
        "resolution": "1080x2400",
    }


def get_uid(adb: str, serial: str, package: str) -> str | None:
    out = run_adb(adb, serial, f"pm list packages -U | grep {package}", timeout=15)
    m = re.search(r"uid:(\d+)", out)
    return m.group(1) if m else None


def collect(adb: str, serial: str, package: str, out_dir: Path,
            source: str, interval: float, red: Redactor) -> dict:
    """采两轮（间隔 interval），每通道落一个文件；返回 samples 映射。"""
    out_dir.mkdir(parents=True, exist_ok=True)

    fps_cmd = "dumpsys SurfaceFlinger --timestats -dump"
    cpu_cmd = ("echo '---STAT---'; cat /proc/stat; echo '---PID---'; "
               f"pidof {package}; echo '---FREQ---'; cat /sys/devices/system/cpu/cpu0/cpufreq/scaling_cur_freq")
    mem_cmd = (f"dumpsys meminfo {package}; echo '---MEMINFO---'; cat /proc/meminfo; "
               f"echo '---STATUS---'; cat /proc/$(pidof {package})/status")
    thermal_cmd = "dumpsys thermalservice"
    battery_cmd = ("dumpsys battery; echo '---CMAX---'; cat /sys/class/power_supply/battery/current_max; "
                   "echo '---CUA---'; cat /sys/class/power_supply/battery/batt_current_ua_now; "
                   "echo '---CNOW---'; cat /sys/class/power_supply/battery/current_now")
    display_cmd = "dumpsys display"
    net_cmd = "cat /proc/net/dev"
    frame_cmd = f"dumpsys gfxinfo {package} framestats"
    exit_cmd = f"dumpsys activity exit-info {package}"

    one_shot = {
        "meminfo": mem_cmd, "thermal": thermal_cmd, "battery": battery_cmd,
        "display": display_cmd, "framestats": frame_cmd, "exitInfo": exit_cmd,
    }
    two_round = {"fps": fps_cmd, "cpu": cpu_cmd, "net": net_cmd}

    samples: dict[str, object] = {}

    def save(channel: str, filename: str, cmd: str) -> None:
        raw = red(run_adb(adb, serial, cmd))
        (out_dir / filename).write_text(raw, encoding="utf-8")
        samples.setdefault(channel, []).append(filename)

    # 先启用 timestats，保证 fps_1/fps_2 有数据（与采集端 getFps 一致）
    run_adb(adb, serial, "dumpsys SurfaceFlinger --timestats -enable -clear", timeout=15)
    time.sleep(interval)
    for ch, cmd in two_round.items():
        save(ch, f"{ch}_1.txt", cmd)
    time.sleep(interval)
    for ch, cmd in two_round.items():
        save(ch, f"{ch}_2.txt", cmd)
    for ch, cmd in one_shot.items():
        save(ch, f"{ch}.txt", cmd)

    # 单文件通道压成字符串（README 约定：samples[fps] 是数组、samples[meminfo] 是字符串）
    for ch in list(samples):
        v = samples[ch]
        if isinstance(v, list) and len(v) == 1 and ch in one_shot:
            samples[ch] = v[0]

    meta = {
        "schema": 1,
        "source": source,
        "device": get_device_meta(adb, serial),
        "app": {"package": "com.example.app"},
        "samples": samples,
    }
    (out_dir / "meta.json").write_text(
        json.dumps(meta, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return meta


def list_devices(adb: str) -> None:
    out = subprocess.run([adb, "devices", "-l"], capture_output=True, text=True).stdout
    print(out)


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--list", action="store_true", help="列出连接的设备")
    ap.add_argument("--device", help="设备序列号（串号不入库，仅本次录制使用）")
    ap.add_argument("--package", default="com.example.app", help="被测包名（会被脱敏）")
    ap.add_argument("--out", help="输出目录，默认 <devices>/<brand>-<android>-<hz>")
    ap.add_argument("--source", choices=("real-device", "seed"), default="real-device",
                    help="real-device=数值断言；seed=只做不崩烟雾断言")
    ap.add_argument("--interval", type=float, default=1.2, help="两轮采样间隔秒")
    args = ap.parse_args()

    adb = find_adb()
    if args.list:
        list_devices(adb)
        return 0
    if not args.device:
        ap.error("需要 --device <serial>（用 --list 查看）")

    uid = get_uid(adb, args.device, args.package)
    def prop(name: str) -> str:
        return run_adb(adb, args.device, f"getprop {name}", timeout=10).strip()
    red = Redactor(args.device, args.package, uid,
                   model=prop("ro.product.model"), brand=prop("ro.product.brand"),
                   device=prop("ro.product.device"))
    out_dir = Path(args.out) if args.out else DEFAULT_OUT_DIR / f"seed-a13-120"
    meta = collect(adb, args.device, args.package, out_dir,
                   args.source, args.interval, red)
    print(f"录到 {len(meta['samples'])} 个通道 → {out_dir}")
    print(json.dumps(meta, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
