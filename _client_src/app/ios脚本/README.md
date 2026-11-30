# iOS 采集脚本源码副本（非运行期目录）

本目录**不会打进 asar**：`tools/build_app.py` 的排除名单里显式包含 `ios脚本`。
应用运行期执行的是 `perfara/collector/resources/ios-tools/python/python/Scripts/*.pyc`
——由这里的源码编译而来，所以**改采集逻辑改这里**，再走构建重编 pyc。

| 文件 | 用途 |
|---|---|
| `collect_ios.py` | iOS 17+ 隧道采集主脚本（FPS / jank 来自 coreprofilesessiontap） |
| `collect_ios_legacy.py` | iOS ≤16 USB 直连采集（不走隧道） |
| `collect_ios_gpu.py` | GPU 计数器采集，iOS 17+ 隧道 / ≤16 直连两条路径 |
| `gpu_counters_pre_ios17.py` | Metal GPU counters 的 iOS ≤16 实现（无需 go-ios 隧道） |
| `collect_ios_all.py` | 合并版入口：把上述逻辑并进单文件，避免子进程与互相 import |
| `new/`、`26.4/`、`进程管理/` | 历史版本快照与进程拉起脚本，仅作追溯，不参与构建 |

约定：

- 这些是**原始快照，不要删**。删掉后无法从 git 之外还原某个 iOS 版本的采集实现。
- 需要新增/替换版本时，放进 `new/` 并在上表补一行说明，不要覆盖旧文件。
- 构建时 pyc 重编失败会中断打包（见 `tools/build_app.py`），不要改成静默跳过。
