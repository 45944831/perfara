# 测试策略

## 套件与适用场景

| 套件 | 入口 | 依赖 | 适合验证 |
| --- | --- | --- | --- |
| offline | `run_offline_batch.sh` | Node、Python、仓库 fixture；`module_boundaries` 需要 sqlalchemy（走项目 venv） | 算法、报告、静态守卫和本地逻辑 |
| deep | `run_deep_batch.sh` | 项目 venv、Node、可选发布包 | API、报告边界、安全和端到端逻辑 |
| api | `run_api_full.sh` | 项目 venv、可用 fixture 数据库 | FastAPI、数据库和鉴权 |
| realdevice | `run_realdevice_batch.sh` | ADB、Android 设备、可选发布包 | 真机采集、FPS、弱网和发布包行为 |
| coverage | `tools/coverage_baseline.js` | Node、已安装 JS 依赖 | 覆盖率观察和模块触达 |
| mutation | `tools/mutation_probe.py` | Node、Python 依赖 | 验证守卫能捕获关键回归 |

详细套件元数据见 [tests/manifest.json](../perfara/tests/manifest.json)。

## 跳过规则

- 没有真实设备时，真机套件不应伪造成功；使用 `SKIP` 并说明缺失的序列号或设备能力。
- 随包 `WeakNet.exe`（collector 产物，不入库）存在时，深度批次的 `weaknet_host`
  会直接启动它做冒烟并核对版本与 `tools/release_assets.py` 一致；缺失时显式 `SKIP`。
- 没有发布包时，深度套件的 `zip_smoke` 可以跳过；设置 `PERFARA_SMOKE_ZIP` 后应自动执行。
- 没有外部 SPA 源码时，只能执行现有产物的 `record` / `verify`，不能声称完成了可复现构建。
- 内置 Python 或 PC 采集资源未进入干净 checkout 时，相关测试允许按脚本约定回退或 SKIP。

## 失败处理

批处理脚本汇总真实退出码。出现失败时按以下顺序定位：

1. 先看失败套件最后一个实际错误，不以批处理尾部的汇总替代错误。
2. 确认 `doctor` 输出的解释器、`NODE_PATH`、数据库和产物路径。
3. 修复根因后重跑失败套件；只有新增改动影响其他套件时才扩大回归范围。
4. 将环境缺失、设备能力限制和代码缺陷分别记录。

