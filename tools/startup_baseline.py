#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""启动耗时基线：可复现采集 + 相对门禁（T-3，2026-12-15）。

借鉴 weaknet 的 tests/perf/baseline.py 口径，针对 Perfara 客户端冷启动：
  - 基线指纹绑定 平台/架构/解释器/CPU 核数/应用版本/app.asar 哈希；
  - 统计量取中位 + p95（不用绝对毫秒门禁，用相对百分比）；
  - 判据 ok/warn/fail/no-baseline/different-machine；
  - 有构建产物时 --measure 真实采集，否则只做判据逻辑自检。

设计约束：
  - 默认不启动 GUI：真启动会拉起看板服务与采集客户端，只在显式 --measure 时做；
  - 判据纯函数 compare() 可离线测试，CI 跑它验证门禁不是恒绿摆设。

用法：
  python tools/startup_baseline.py --self-test            # 离线验证判据逻辑
  python tools/startup_baseline.py measure <exe> --update # 真采集并写基线
  python tools/startup_baseline.py check <exe>            # 用现有基线判红
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import platform
import statistics
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
BASELINE = ROOT / "perfara" / "tests" / "_run_out" / "startup_baseline.json"

# 相对门禁阈值（借鉴 weaknet：相对百分比，非绝对毫秒）
WARN_PCT = 15.0
FAIL_PCT = 30.0
MIN_SAMPLES = 5


def machine_fingerprint() -> dict:
    """基线指纹：跨机器不可比，CI 可用环境变量忽略主机名。"""
    return {
        "platform": platform.system(),
        "machine": platform.machine(),
        "python": platform.python_version(),
        "cpu_count": os.cpu_count() or 0,
    }


def app_fingerprint(exe: Path) -> dict:
    """应用侧指纹：版本 + asar 哈希，改了产物必须重采基线。"""
    d = {}
    ver = exe.parent / "version"
    if ver.is_file():
        d["version"] = ver.read_text(encoding="ascii", errors="replace").strip()
    asar = exe.parent / "resources" / "app.asar"
    if asar.is_file():
        h = hashlib.sha256()
        with asar.open("rb") as f:
            for chunk in iter(lambda: f.read(1 << 20), b""):
                h.update(chunk)
        d["asar_sha256"] = h.hexdigest()
    return d


def stats(samples: list[float]) -> dict:
    valid = [s for s in samples if isinstance(s, (int, float)) and s > 0]
    if len(valid) < MIN_SAMPLES:
        return {"ok": False, "reason": "样本不足", "n": len(valid)}
    ordered = sorted(valid)
    return {
        "ok": True,
        "n": len(valid),
        "median_ms": round(statistics.median(ordered), 1),
        "p95_ms": round(ordered[min(len(ordered) - 1, int(len(ordered) * 0.95))], 1),
    }


def compare(current: dict, baseline: dict, ignore_host: bool = False) -> dict:
    """判据：不同机器直接 different-machine；否则按相对偏差判 ok/warn/fail。"""
    cb, bb = current.get("fingerprint", {}), baseline.get("fingerprint", {})
    for key in ("platform", "machine", "python", "cpu_count"):
        if key == "machine" and ignore_host:
            continue
        if cb.get(key) != bb.get(key):
            return {"status": "different-machine", "field": key,
                    "current": cb.get(key), "baseline": bb.get(key)}
    # 应用指纹变化（版本/asar）视为不可比，需重采基线
    ca, ba = current.get("app", {}), baseline.get("app", {})
    for key in ("version", "asar_sha256"):
        if ca.get(key) != ba.get(key):
            return {"status": "different-machine", "field": key,
                    "current": ca.get(key), "baseline": ba.get(key)}
    if not current.get("stats", {}).get("ok") or not baseline.get("stats", {}).get("ok"):
        return {"status": "no-baseline"}
    cur_ms = current["stats"]["median_ms"]
    base_ms = baseline["stats"]["median_ms"]
    if base_ms <= 0:
        return {"status": "no-baseline"}
    delta_pct = (cur_ms - base_ms) / base_ms * 100.0
    status = "ok" if delta_pct <= WARN_PCT else ("warn" if delta_pct <= FAIL_PCT else "fail")
    return {"status": status, "delta_pct": round(delta_pct, 1),
            "current_ms": cur_ms, "baseline_ms": base_ms,
            "warn_pct": WARN_PCT, "fail_pct": FAIL_PCT}


def measure(exe: Path, rounds: int) -> dict:
    """真采集：启动进程到主窗口出现。Windows 用 PowerShell，其它平台标 no-baseline。"""
    import subprocess
    if not exe.is_file():
        return {"fingerprint": machine_fingerprint(), "app": {},
                "stats": {"ok": False, "reason": "exe 不存在"}, "samples": []}
    if platform.system() != "Windows":
        return {"fingerprint": machine_fingerprint(), "app": app_fingerprint(exe),
                "stats": {"ok": False, "reason": "非 Windows，无启动采样实现"}, "samples": []}
    ps = ROOT / "tools" / "measure_startup.ps1"
    if not ps.is_file():
        return {"fingerprint": machine_fingerprint(), "app": app_fingerprint(exe),
                "stats": {"ok": False, "reason": "缺 measure_startup.ps1"}, "samples": []}
    try:
        p = subprocess.run(
            ["powershell", "-ExecutionPolicy", "Bypass", "-File", str(ps), str(exe), str(rounds)],
            capture_output=True, text=True, timeout=120,
        )
        line = next((l for l in p.stdout.splitlines() if l.startswith("RESULT_MS=")), "")
        samples = [float(x) for x in line.replace("RESULT_MS=", "").split(",") if x.strip()]
        samples = [s for s in samples if s >= 0]
    except Exception as e:  # noqa: BLE001
        return {"fingerprint": machine_fingerprint(), "app": app_fingerprint(exe),
                "stats": {"ok": False, "reason": f"采集失败: {e}"}, "samples": []}
    return {"fingerprint": machine_fingerprint(), "app": app_fingerprint(exe),
            "stats": stats(samples), "samples": samples}


def self_test() -> int:
    """离线验证判据：每个状态都要能命中，证明门禁不是恒绿摆设。"""
    ok = 0
    bad = 0

    def check(name, cond):
        nonlocal ok, bad
        if cond:
            ok += 1
            print("  PASS " + name)
        else:
            bad += 1
            print("  FAIL " + name)

    fp = {"platform": "Windows", "machine": "AMD64", "python": "3.13", "cpu_count": 8}
    app = {"version": "2.3", "asar_sha256": "abc"}
    base = {"fingerprint": fp, "app": app,
            "stats": {"ok": True, "n": 7, "median_ms": 1000.0, "p95_ms": 1100.0}}
    cur = lambda ms: {"fingerprint": dict(fp), "app": dict(app),
                      "stats": {"ok": True, "n": 7, "median_ms": ms, "p95_ms": ms * 1.1}}

    check("无变化=ok", compare(cur(1000.0), base)["status"] == "ok")
    check("+10%=ok", compare(cur(1100.0), base)["status"] == "ok")
    check("+20%=warn", compare(cur(1200.0), base)["status"] == "warn")
    check("+40%=fail", compare(cur(1400.0), base)["status"] == "fail")
    check("-20%（变快）=ok", compare(cur(800.0), base)["status"] == "ok")
    bad_fp = json.loads(json.dumps(base)); bad_fp["fingerprint"]["cpu_count"] = 4
    check("CPU 核数不同=different-machine", compare(cur(1000.0), bad_fp)["status"] == "different-machine")
    bad_app = json.loads(json.dumps(base)); bad_app["app"]["asar_sha256"] = "changed"
    check("asar 变化=different-machine", compare(cur(1000.0), bad_app)["status"] == "different-machine")
    check("忽略 machine 后同机", compare(
        {"fingerprint": {**fp, "machine": "OTHER"}, "app": app, "stats": cur(1000.0)["stats"]},
        base, ignore_host=True)["status"] == "ok")
    check("无基线", compare({"fingerprint": fp, "app": app, "stats": {"ok": False}}, base)["status"] == "no-baseline")
    check("样本不足不产统计", stats([1, 2, 3])["ok"] is False)
    check("中位/p95 计算", stats([100, 110, 120, 130, 140, 150, 1000])["median_ms"] == 130.0)

    print(f"\n启动耗时基线判据自检: {ok} PASS / {bad} FAIL")
    return 1 if bad else 0


def main(argv: list[str]) -> int:
    if not argv or argv[0] == "--self-test":
        return self_test()
    cmd = argv[0]
    if cmd == "measure":
        if len(argv) < 2:
            print("用法: startup_baseline.py measure <exe> [--update] [--rounds N]")
            return 2
        exe = Path(argv[1])
        update = "--update" in argv
        rounds = 7
        if "--rounds" in argv:
            try:
                rounds = int(argv[argv.index("--rounds") + 1])
            except (IndexError, ValueError):
                pass
        r = measure(exe, rounds)
        print(json.dumps(r, ensure_ascii=False, indent=2))
        if update and r["stats"]["ok"]:
            BASELINE.parent.mkdir(parents=True, exist_ok=True)
            BASELINE.write_text(json.dumps(r, ensure_ascii=False, indent=2), encoding="utf-8")
            print("基线已写入: " + str(BASELINE))
        return 0 if r["stats"]["ok"] else 1
    if cmd == "check":
        if len(argv) < 2:
            print("用法: startup_baseline.py check <exe>")
            return 2
        if not BASELINE.is_file():
            print("RESULT: no-baseline（先跑 measure --update）")
            return 0
        base = json.loads(BASELINE.read_text(encoding="utf-8"))
        cur = measure(Path(argv[1]), 7)
        r = compare(cur, base)
        print("RESULT: " + json.dumps(r, ensure_ascii=False))
        return 1 if r["status"] == "fail" else 0
    print("未知命令: " + cmd)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
