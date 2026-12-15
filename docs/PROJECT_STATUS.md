# 项目当前状态

> 维护规则：这份文档描述当前主线状态和可执行入口。历史测试报告只用于追溯，不在这里复制旧结论。

## 当前基线

- 主分支：`main`
- 当前提交：以 `git rev-parse --short HEAD` 为准（不在此硬编码，避免每次提交后过时）
- 当前发布基线：`v2.4`
- 采集口径：`SCHEMA_VERSION=9`，本轮协作改进不改变采集口径
- 前端状态：仓库保存构建脚本、patch 和产物清单；SPA 源码位于仓库外
- 测试状态：离线、深度、API、静态守卫和已有真机回归入口均已建立

## 现在从哪里开始

```bash
python tools/project.py doctor
python tools/project.py test offline
python tools/project.py test deep
python tools/project.py test api
```

真机回归需要明确传入设备序列号：

```bash
python tools/project.py test realdevice --device SERIAL --package com.android.chrome
```

命令、环境变量和跳过规则见 [DEVELOPMENT.md](DEVELOPMENT.md) 与 [TESTING.md](TESTING.md)。

## 当前优先级

### 已落地的低风险改进

- 统一协作入口：`tools/project.py`
- 环境自检：`project.py doctor`
- 测试套件清单：`perfara/tests/manifest.json`
- 测试、构建、发布和术语文档
- PR / Issue 模板
- 活动测试脚本不再依赖本机绝对路径

### 已落地的模块边界治理（2026-12-11，见 [决策记录](decisions/0001-module-boundaries.md)）

- 后端 `parsers.py` → 规则 / 校验 / 序列三模块，入口兼容 re-export
- `adb.js` → server / transport / 帧 · 温度 · GPU 纯算法共 5 个职责模块，facade 保留守卫锚点
- `main.js` → 会话纯工具 + 版本更新工厂 + 四平台会话注册表（M-1）；报告库逻辑留在入口（零调用方的工厂无收益），IPC 编排仍在入口
- `weaknet-page.js` → UMD 纯模型 + DOM 助手；`module_boundaries_test.js` 锁定全部边界

### 暂缓的高风险工作

- 修改采集口径、schema 或历史报告
- 全量统一 Perfara / PerfAndroid 的历史命名
- 改动发布包目录结构和 SPA patch 逻辑
- 把 `main.js` 的 Electron IPC 注册整体迁入工厂（当前仅迁出可独立验证的逻辑）

## 协作时必须保持的边界

1. 采集字段或算法改变时，先检查是否需要提升 `SCHEMA_VERSION`。
2. 真机数据、设备序列号、包名和报告库不进入 Git。
3. 改动 `backend/` 或 `frontend/dist` 后，按 [RELEASE.md](RELEASE.md) 判断是否需要重建产物。
4. 测试暂时不能运行时，记录具体依赖和 `SKIP` 原因，不把环境缺失伪装成通过。

