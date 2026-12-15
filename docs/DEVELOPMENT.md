# 开发与协作入口

## 最短路径

在项目根目录执行：

```bash
python tools/project.py doctor
python tools/project.py test offline
```

统一入口会调用现有批处理脚本，因此原有脚本仍然可以单独使用。

局部回归可以按用例名过滤，不必等整套跑完：

```bash
bash perfara/tests/run_offline_batch.sh module_boundaries   # 只跑点名的用例
bash perfara/tests/run_offline_batch.sh clock_base a11y    # 多个用例用空格分隔
```

未点名的用例打印 `[skip]` 后直接跳过（不启动进程）；点名了不存在的用例会以
`unknown-case:<名字>` 失败，避免拼错名字后"跑完了但什么都没验证"。

## 常用命令

| 目的 | 命令 |
| --- | --- |
| 环境检查 | `python tools/project.py doctor` |
| 离线回归 | `python tools/project.py test offline` |
| 深度回归 | `python tools/project.py test deep` |
| API 回归 | `python tools/project.py test api` |
| 真机回归 | `python tools/project.py test realdevice --device SERIAL --package PKG` |
| 前端产物验证 | `python tools/project.py build frontend verify` |
| 构建 asar | `python tools/project.py build asar` |
| 构建后端 | `python tools/project.py build server` |
| 发布前守卫 | `python tools/project.py release pre` |
| 发布后守卫 | `python tools/project.py release post --zip release/out.zip` |

## 环境变量

| 变量 | 用途 |
| --- | --- |
| `PERFARA_PROJECT_ROOT` | 覆盖项目根目录 |
| `PERFARA_NODE` / `PERFARA_NPM` | 覆盖 Node / npm 可执行文件 |
| `PERFARA_PYTHON` | 覆盖 Python 可执行文件 |
| `PERFARA_SPA_SRC` / `PERFARA_SPA_DIST` | 外部 SPA 源码和产物目录 |
| `PERFARA_SMOKE_ZIP` | 深度测试使用的发布包路径 |
| `PERFARA_PKG_ROOT` | 已解包发布包根目录 |
| `PERFARA_TEST_SERIAL` | 弱网 USB 真机专项的设备序列号 |
| `PERFARA_EDGE` | Playwright 使用的 Edge / Chrome 路径 |

路径可以是绝对路径，也可以是相对于项目根目录的路径。设备序列号、真实包名和发布包不要写入脚本默认值。

## 改动前后检查

1. 先运行 `doctor`，确认使用的解释器和 Node 工具链。
2. 修改后运行对应测试套件，测试失败时保留首个真实错误并直接修复。
3. Python 改动运行 Ruff；静态规则改动运行相关守卫。
4. 发布相关改动追加 `release pre`；已有 zip 再运行 `release post`。
5. 提交前运行 `git diff --check`，并在 PR 中记录未运行的测试和原因。

