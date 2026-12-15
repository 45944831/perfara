#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Perfara 的统一协作入口。

这个文件只负责编排已有脚本，不替换现有测试和构建实现。这样可以让新成员从
一个稳定入口开始，同时保留原有 shell 命令作为底层调试入口。
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path


ROOT = Path(__file__).resolve().parent.parent
TEST_SCRIPTS = {
    "offline": ROOT / "perfara" / "tests" / "run_offline_batch.sh",
    "deep": ROOT / "perfara" / "tests" / "run_deep_batch.sh",
    "api": ROOT / "perfara" / "tests" / "run_api_full.sh",
    "realdevice": ROOT / "perfara" / "tests" / "run_realdevice_batch.sh",
}


def path_from_env(name: str) -> Path | None:
    value = os.environ.get(name, "").strip()
    if not value:
        return None
    candidate = Path(value)
    return candidate if candidate.is_absolute() else ROOT / candidate


def executable(name: str, env_name: str | None = None) -> str | None:
    if env_name:
        override = os.environ.get(env_name, "").strip()
        if override:
            return override
    return shutil.which(name)


def bash_executable() -> str | None:
    configured = executable("bash", "PERFARA_BASH")
    if configured:
        return configured
    candidates = [
        Path(os.environ.get("ProgramFiles", "C:/Program Files")) / "Git" / "bin" / "bash.exe",
        Path(os.environ.get("ProgramFiles(x86)", "C:/Program Files (x86)")) / "Git" / "bin" / "bash.exe",
    ]
    return next((str(path) for path in candidates if path.exists()), None)


def exists_label(path: Path | None) -> str:
    if path is None:
        return "未设置"
    return str(path) + (" [存在]" if path.exists() else " [缺失]")


def print_tool(label: str, command: str | None, version_args: list[str] | None = None) -> None:
    if not command:
        print(f"[缺失] {label}: 未找到")
        return
    version = ""
    if version_args:
        try:
            result = subprocess.run(
                [command, *version_args],
                cwd=ROOT,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=10,
                check=False,
            )
            version = (result.stdout or result.stderr).strip().splitlines()[0] if result.returncode == 0 else ""
        except (OSError, subprocess.SubprocessError):
            version = ""
    suffix = f" ({version})" if version else ""
    print(f"[存在] {label}: {command}{suffix}")


def doctor() -> int:
    print(f"项目根目录: {ROOT}")
    print(f"Git 状态: {git_status()}")
    print_tool("Python", os.environ.get("PERFARA_PYTHON") or sys.executable, ["--version"])
    print_tool("Node", executable("node", "PERFARA_NODE"), ["--version"])
    print_tool("npm", executable("npm", "PERFARA_NPM"), ["--version"])
    print_tool("bash", bash_executable(), ["--version"])
    print_tool("Electron", executable("electron"), ["--version"])
    print_tool("ADB", executable("adb"), ["version"])
    print_tool("Edge/Chrome", os.environ.get("PERFARA_EDGE"), ["--version"])

    venv = ROOT / "tools" / ".venv" / "Scripts" / "python.exe"
    print(f"项目 venv: {exists_label(venv)}")
    spa_src = path_from_env("PERFARA_SPA_SRC")
    spa_dist = path_from_env("PERFARA_SPA_DIST") or ROOT / "perfara" / "frontend" / "dist"
    print(f"SPA 源码: {exists_label(spa_src)}")
    print(f"SPA dist: {exists_label(spa_dist)}")

    build_info = ROOT / "perfara" / "frontend" / "build-info.json"
    try:
        info = json.loads(build_info.read_text(encoding="utf-8"))
        print(f"SPA 清单: {build_info} [mode={info.get('mode')}, artifacts={info.get('artifact_count')}]")
    except (OSError, json.JSONDecodeError) as exc:
        print(f"[缺失] SPA 清单: {build_info} ({exc})")

    weaknet = ROOT / "perfara" / "collector" / "resources" / "weaknet"
    pkg_root = path_from_env("PERFARA_PKG_ROOT")
    print(f"WeakNet 源码资源: {exists_label(weaknet)}")
    print(f"发布包根目录: {exists_label(pkg_root)}")
    print(f"Smoke zip: {exists_label(path_from_env('PERFARA_SMOKE_ZIP'))}")
    for name in ("PERFARA_PROJECT_ROOT", "PERFARA_SPA_SRC", "PERFARA_SPA_DIST", "PERFARA_SMOKE_ZIP",
                 "PERFARA_PKG_ROOT", "PERFARA_TEST_SERIAL"):
        value = os.environ.get(name, "")
        print(f"环境变量 {name}: {'已设置' if value else '未设置'}")
    return 0


def git_status() -> str:
    try:
        result = subprocess.run(
            ["git", "status", "--short"],
            cwd=ROOT,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=10,
            check=False,
        )
    except OSError:
        return "git 不可用"
    lines = result.stdout.splitlines()
    return f"{len(lines)} 个工作区变更" if lines else "干净"


def run_process(command: list[str], *, cwd: Path = ROOT, env: dict[str, str] | None = None) -> int:
    print("$ " + " ".join(command))
    try:
        return subprocess.run(command, cwd=cwd, env=env, check=False).returncode
    except FileNotFoundError:
        print(f"无法执行：{command[0]}", file=sys.stderr)
        return 127


def run_test(args: argparse.Namespace) -> int:
    script = TEST_SCRIPTS[args.suite]
    if not script.exists():
        print(f"测试入口不存在：{script}", file=sys.stderr)
        return 2
    bash = bash_executable()
    if not bash:
        print("未找到 bash；现有批处理脚本需要 Git Bash 或兼容 shell。", file=sys.stderr)
        return 2
    env = os.environ.copy()
    env["PERFARA_PROJECT_ROOT"] = str(ROOT)
    if args.suite == "deep" and args.zip_path:
        env["PERFARA_SMOKE_ZIP"] = args.zip_path
    if args.suite == "realdevice":
        env["PERFARA_TEST_SERIAL"] = args.device
    command = [bash, str(script)]
    if args.suite == "realdevice":
        command.extend([args.device, args.package])
    return run_process(command, env=env)


def run_build(args: argparse.Namespace) -> int:
    if args.target == "frontend":
        command = [sys.executable, str(ROOT / "perfara" / "frontend" / "build_frontend.py"), args.frontend_action]
        return run_process(command)
    if args.target == "asar":
        return run_process([sys.executable, str(ROOT / "tools" / "build_app.py")])
    if args.target == "server":
        python = ROOT / "tools" / ".venv" / "Scripts" / "python.exe"
        python_command = str(python) if python.exists() else sys.executable
        return run_process(
            [python_command, "-m", "PyInstaller", "perfara_server.spec", "--noconfirm"],
            cwd=ROOT / "perfara",
        )
    return 2


def run_release(args: argparse.Namespace) -> int:
    gate = ROOT / "tools" / "release_gate.py"
    if args.stage == "pre":
        return run_process([sys.executable, str(gate), "--pre", "perfara"])
    if not args.zip_path:
        print("release post 需要 --zip <zip路径>", file=sys.stderr)
        return 2
    return run_process([sys.executable, str(gate), "--post", args.zip_path])


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Perfara 统一开发、测试和发布入口")
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("doctor", help="只读检查本机工具链和项目产物")

    test = sub.add_parser("test", help="运行一个回归套件")
    test.add_argument("suite", choices=sorted(TEST_SCRIPTS))
    test.add_argument("--device", help="真机序列号")
    test.add_argument("--package", default="com.android.chrome", help="真机测试包名")
    test.add_argument("--zip", dest="zip_path", help="deep 套件使用的 smoke zip")

    build = sub.add_parser("build", help="构建或验证产物")
    build.add_argument("target", choices=["frontend", "asar", "server"])
    build.add_argument("frontend_action", nargs="?", choices=["build", "record", "verify"], default="verify")

    release = sub.add_parser("release", help="执行发布守卫")
    release.add_argument("stage", choices=["pre", "post"])
    release.add_argument("--zip", dest="zip_path", help="发布 zip 路径")
    return parser


def main() -> int:
    args = build_parser().parse_args()
    if args.command == "doctor":
        return doctor()
    if args.command == "test":
        if args.suite == "realdevice" and not args.device:
            print("真机测试必须显式提供 --device SERIAL", file=sys.stderr)
            return 2
        return run_test(args)
    if args.command == "build":
        return run_build(args)
    if args.command == "release":
        return run_release(args)
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
