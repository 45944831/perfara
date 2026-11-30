#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""变异测试探针：故意改坏实现，验证现有守卫能否抓到。

背景（2026-11-28 六维审查延伸）：
  三轮审查反复出现「代码里写着、守卫查着，运行时却不是那么回事」——
  P-01 首屏双次重绘靠人工发现，M-01 守卫能被注释蒙混，S-02 脱敏口径四处漂移。
  本脚本用最小变异体（mutation）反向检验：每个靶点临时改坏一处实现，
  跑对应的既有测试；若测试仍全绿，说明该守卫是「恒绿摆设」，需要补强。

安全约定：
  - 每个靶点用 try/finally 恢复原始字节，脚本中途异常也不留残留；
  - 只改内存中的字节并原样写回，不改变换行符/编码；
  - 不进 run_*.sh 常规批次（它是工具，会临时改实现文件）；
  - 退出码：全部抓到 = 0；有漏网 = 1。

用法：
  python tools/mutation_probe.py
  python tools/mutation_probe.py --only T1,T3
"""
import argparse
import os
import pathlib
import subprocess
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
VENV = ROOT / "tools" / ".venv" / "Scripts" / "python.exe"
PY = str(VENV) if VENV.exists() else sys.executable

# 与 tests/env.sh 同一解析顺序：显式 NODE_PATH 优先，否则用托管的 workspace。
DEFAULT_NODE_MODULES = "C:/Users/user/.workbuddy-ai/binaries/node/workspace/node_modules"
NODE_PATH = os.environ.get("NODE_PATH") or DEFAULT_NODE_MODULES

ENV = os.environ.copy()
ENV.update({
    "NODE_PATH": NODE_PATH,
    "PYTHONIOENCODING": "utf-8",
    "no_proxy": "127.0.0.1,localhost",
    "NO_PROXY": "127.0.0.1,localhost",
})

PERF_HTML = "perfara/collector/resources/reports/perf.html"
CHARTS = "_client_src/app/renderer/charts.js"
NAV_GUARD = "_client_src/app/src/nav-guard.js"
REDACTION = "_client_src/app/src/redaction.js"
COMMON = "perfara/backend/routers/_common.py"

TARGETS = [
    {
        "id": "T1",
        "name": "转义映射删掉单引号",
        "file": PERF_HTML,
        "old": '"\'": \'&#39;\'',
        "new": '"\'": "\'"',
        "test": [["node", "perfara/tests/deep/weaknet_report_test.js"]],
        "guard": "weaknet_report_test（运行时实测单引号）",
        "timeout": 180,
    },
    {
        "id": "T2",
        "name": "锚点计算挪到首绘之后",
        "file": PERF_HTML,
        "old": "prepareDecimateAnchors(pts);\n      chartMgr.updateMany(pts);",
        "new": "chartMgr.updateMany(pts);\n      prepareDecimateAnchors(pts);",
        "test": [["node", "perfara/tests/perf_render_once_test.js"]],
        "guard": "perf_render_once_test（紧邻顺序断言）",
        "timeout": 180,
    },
    {
        "id": "T3",
        "name": "导航守卫不再 preventDefault",
        "file": NAV_GUARD,
        "old": "try { event.preventDefault(); } catch (err) { console.warn('[nav] preventDefault 失败:', err); }",
        "new": "try { /* MUTANT */ } catch (err) { console.warn('[nav] preventDefault 失败:', err); }",
        "test": [["node", "perfara/tests/nav_guard_test.js"]],
        "guard": "nav_guard_test（拦截行为断言）",
        "timeout": 180,
    },
    {
        "id": "T4",
        "name": "bfcache 判断被去掉",
        "file": CHARTS,
        "old": "if (e && e.persisted) return;",
        "new": "if (false) return;",
        "test": [[PY, "tools/check_chart_sync.py"]],
        "guard": "check_chart_sync（e.persisted 行为片段）",
        "timeout": 180,
    },
    {
        "id": "T5",
        "name": "平台标签退回真机级",
        "file": REDACTION,
        "old": "android: 'Android 设备'",
        "new": "android: 'Android'",
        "test": [
            ["node", "perfara/tests/redaction_test.js"],
            [PY, "tools/check_redaction_sync.py"],
        ],
        "guard": "redaction_test + check_redaction_sync",
        "timeout": 180,
    },
    {
        "id": "T6",
        "name": "超大请求不再 413",
        "file": COMMON,
        "old": "status_code=413,",
        "new": "status_code=400,",
        "test": [[PY, "perfara/tests/deep/adversarial_deep_test.py"]],
        "guard": "adversarial_deep_test（413 断言）",
        # 只靠非零退出码会把「缺构建产物」误判成守卫抓到；必须命中 413 断言文本
        "expect": "413",
        "timeout": 420,
    },
]


FAIL_MARKERS = ("---- FAIL ----", "失败项:", "FAILED:")


def failure_summary(full):
    """抽取测试末尾的失败汇总段，供 expect 断言判定。

    不能只看全文：PASS 行的用例名里也可能带 expect 关键字（如「…被 413 拒绝」），
    把 PASS 误当命中会掩盖「守卫其实没坏、只是别处失败」的假阳性。
    也不能只看末尾 4 行：RISK/汇总打印在 FAIL 之后时，期望文本会被挤出窗口。
    只取最后一个失败标记到下一段分隔线之间的内容，兼顾两者。
    """
    lines = full.splitlines()
    start = None
    for i, ln in enumerate(lines):
        if any(m in ln for m in FAIL_MARKERS):
            start = i
    if start is None:
        return "\n".join(lines[-4:])
    out = []
    for ln in lines[start + 1:]:
        s = ln.strip()
        # 段分隔线（==== / ---- RISK ---- / ---- 汇总 ----）表示失败段结束
        if ((len(s) >= 8 and (set(s) == {"="} or set(s) == {"-"}))
                or s.startswith("---- RISK")):
            break
        out.append(ln)
    return "\n".join(out) if out else "\n".join(lines[-4:])


def run_cmd(cmd, timeout):
    """返回 (exit_code, 末尾摘要, 完整输出)。完整输出供失败段精确抽取。"""
    try:
        proc = subprocess.run(
            cmd, cwd=str(ROOT), env=ENV, capture_output=True,
            text=True, encoding="utf-8", errors="replace", timeout=timeout,
        )
        full = (proc.stdout + "\n" + proc.stderr).strip()
        tail = full.splitlines()
        return proc.returncode, " | ".join(tail[-4:])[:400], full
    except subprocess.TimeoutExpired:
        return 124, "TIMEOUT", "TIMEOUT"
    except Exception as exc:  # noqa: BLE001 - 工具脚本需要把异常转成漏网信号
        return 125, f"SPAWN_ERROR: {exc}", f"SPAWN_ERROR: {exc}"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--only", help="只跑指定靶点，逗号分隔，如 T1,T3")
    args = ap.parse_args()
    only = set(x.strip() for x in args.only.split(",")) if args.only else None

    results = []
    for t in TARGETS:
        if only and t["id"] not in only:
            continue
        path = ROOT / t["file"]
        raw = path.read_bytes()
        # Git 在 Windows checkout 上会把 LF 转成 CRLF；两种行尾都要能命中靶点，
        # 否则 CI 上会误报「实现已变」直接 SKIP。
        needle = t["old"].encode("utf-8")
        replacement = t["new"].encode("utf-8")
        if needle not in raw and b"\n" in needle:
            needle = needle.replace(b"\n", b"\r\n")
            replacement = replacement.replace(b"\n", b"\r\n")
        if needle not in raw:
            results.append((t["id"], "SKIP", "靶点文本未找到（实现已变？）", t["guard"]))
            continue
        mutant = raw.replace(needle, replacement)
        try:
            path.write_bytes(mutant)
            codes = []
            details = []
            fulls = []
            for cmd in t["test"]:
                code, detail, full = run_cmd(cmd, t["timeout"])
                codes.append(code)
                fulls.append(full)
                if code == 0:
                    details.append(f"{cmd[-1]}:绿")
                else:
                    details.append(f"{cmd[-1]}:{code} {detail}")
            expect = t.get("expect")
            # expect 只在「失败汇总段」里找：PASS 行用例名可能带同样关键字，全文匹配会假阳性
            caught = any(c != 0 and (not expect or expect in failure_summary(f))
                         for c, f in zip(codes, fulls))
            results.append((t["id"], "抓到" if caught else "漏网", " ".join(details)[:500], t["guard"]))
        finally:
            path.write_bytes(raw)

    print("=" * 78)
    print("变异测试探针结果（抓到=守卫有效；漏网=守卫是恒绿摆设）")
    print("=" * 78)
    for tid, verdict, detail, guard in results:
        print(f"[{tid}] {verdict}  {guard}")
        print(f"      {detail}")
    n_caught = sum(1 for r in results if r[1] == "抓到")
    n_missed = sum(1 for r in results if r[1] == "漏网")
    n_skip = sum(1 for r in results if r[1] == "SKIP")
    print("-" * 78)
    print(f"汇总：抓到 {n_caught} / 漏网 {n_missed} / 跳过 {n_skip}")
    # 自检：确认所有文件已恢复
    dirty = []
    for t in TARGETS:
        if only and t["id"] not in only:
            continue
        path = ROOT / t["file"]
        raw = path.read_bytes()
        new_bytes = t["new"].encode("utf-8")
        old_bytes = t["old"].encode("utf-8")
        if new_bytes not in raw and b"\r\n" in raw:
            new_bytes = new_bytes.replace(b"\n", b"\r\n")
            old_bytes = old_bytes.replace(b"\n", b"\r\n")
        if new_bytes in raw and old_bytes not in raw:
            dirty.append(t["id"])
    if dirty:
        print("!! 恢复失败，残留变异：" + ",".join(dirty))
        return 2
    print("恢复自检：全部靶点已还原")
    return 1 if (n_missed or n_skip) else 0


if __name__ == "__main__":
    sys.exit(main())
