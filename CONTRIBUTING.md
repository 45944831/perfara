# 参与开发

## 从哪里开始

先运行 `python tools/project.py doctor`，再按 [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) 选择测试入口。当前主线边界、暂缓的高风险工作和测试跳过规则分别见 [docs/PROJECT_STATUS.md](docs/PROJECT_STATUS.md) 与 [docs/TESTING.md](docs/TESTING.md)。

提交前至少完成：

- 受影响的离线、深度或 API 回归；真机改动补充真实设备验证或明确记录 `SKIP` 原因。
- `python tools/check_test_registration.py`、相关静态守卫和 `git diff --check`。
- PR 模板中的采集口径、schema、产物重建和敏感数据检查。

## 环境

- Node.js 20+（前端与 Electron 客户端，`_client_src/app`）
- Python 3.11~3.13（`perfara/requirements.txt` 给兼容区间，`requirements.lock` 给已验证版本）
- Windows（真机采集依赖 adb；看板后端本身跨平台）

```bash
cd _client_src/app && npm ci
python -m venv tools/.venv && tools/.venv/Scripts/python -m pip install -r perfara/requirements.lock
```

## 三条必跑命令

```bash
bash perfara/tests/run_offline_batch.sh    # 离线回归（不连真机）
bash perfara/tests/run_deep_batch.sh       # 深度回归（含 API / 安全 / 一致性）
bash perfara/tests/run_api_full.sh         # API 全量（自动起停服务）
```

Python 静态检查（规则集见 `pyproject.toml`，只查自有源码与 tools）：

```bash
python -m pip install ruff
python -m ruff check perfara/backend perfara/serve.py perfara/launcher.py tools
```

发版前必须过的闸门：

```bash
python tools/release_gate.py --pre perfara          # 守卫 + 依赖审计 + 源码 hash 清单
python tools/make_release_zip.py full perfara <输出.zip>   # 内部会再跑一次闸门
python tools/release_gate.py --post <输出.zip>       # 脱敏扫描（含 asar）+ 清单入包校验
```

## 约定（改代码前先读）

1. **版本口径三处一致**：`app-version.js` 的 `APP_VERSION`、`backend/version.py`、
   包内 `version.txt`。发版用 `--app-version=next`，不要手改版本号。
   `tools/check_version_scheme_sync.py` 会守住这条。
2. **采集口径改动要升 `SCHEMA_VERSION`**（`perfara/collector/resources/reports` 里的常量），
   并补 `__algo` 纯函数断言；改口径不升版本会让历史报告无法区分口径。
3. **不要把真实设备信息写进仓库**：序列号、机型、包名走 `release/_audit/sensitive_patterns.txt`
   （已 gitignore），或用 `tools/scrub_*.py` 脱敏后再落盘。
4. **新增测试必须登记**到某个 `run_*.sh`，否则 `tools/check_test_registration.py` 会 FAIL。
5. **空 catch 约定**：只有进程退出/窗口关闭的清理链允许 `catch (_) {}`，
   其余错误必须走 dialog 或日志面板（见 `_client_src/app/main.js` 文件头）。

## 文档

- 操作手册：`docs/操作手册-采集与报告.md`
- 文档索引：`docs/README.md`
- 更新日志：`docs/更新日志.md`
