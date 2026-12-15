# 0002 · 四平台会话状态收敛到注册表（M-1）

- 日期：2026-12-12（实施），2026-12-14（补记与收口）
- 状态：已实施、已验证、已重打 asar
- 关联：决策 [0001](0001-module-boundaries.md) 的"入口保留 Electron 编排"边界

## 背景

`main.js` 里原有四组平行状态变量（Android / iOS / iOS GPU / PC 各自的
`collector` / `perfHistory` / `tags` / `session`，Android 另有 `lastLaunch`），
加上四个 `*_gen` 代际号，约 320 行分散在 IPC handler 之间。两个问题：

1. 四平台各写一套，加平台或改会话语义要改四遍；
2. 旧采集器的迟到 `data` / `stopped` 回调只认裸变量，可能把新会话的
   `collector` 置 null 或把旧点混进新会话的 history（代际号原本只做了部分保护）。

## 决定

引入 `_client_src/app/src/platform-registry.js`（纯 JS，不 require Electron、
不碰设备），由 `main.js` 的 `createPlatformRegistry()` 实例化并注入各 IPC handler：

- `PLATFORMS = ['android', 'ios', 'ios_gpu', 'pc']`，`normalizePlatform()` 兼容历史
  写法 `ios-gpu`，未知平台直接抛错，避免两处口径分裂。
- 每次 `begin()` 递增 `generation`；`attach` / `push` / `release` / `setExtra`
  都在代际不匹配时静默拒绝，迟到回调不再污染新会话。
- `snapshot()` 返回浅拷贝（history/tags 用 `slice`），外部改不动内部状态；
  `clear()` 只清 history + tags，不动 session / collector，对齐原
  `clear-history` 行为。
- `disposeAll()` 供关窗兜底逐个停采集器，单个 stop 失败记 warn 不阻断其余平台。
- **不接管** `weaknetTracker` 归属：仍由 `main.js` 的
  `startWeaknetTracking` / `stopWeaknetTracking` 决定，注册表不介入跨切面状态。
- Electron 副作用（窗口、对话框、`webContents.send`）仍留在 `main.js`，与 0001 一致。

## 影响

- IPC 通道名、preload 契约、`SCHEMA_VERSION=9`、报告格式和发布目录均不变。
- `main.js` 净减约 148 行（+172 / -320），四平台会话语义集中到 141 行的纯模块。
- 源码文本守卫继续读 `main.js`，但新增"工厂必须被真实调用"断言，防止
  `require` 了却没接线。

## 验证

- `platform_registry_test.js`：24 PASS / 0 FAIL（四平台独立会话、代际丢弃、
  `clear` 范围、别名归一化、未知平台抛错）。
- `platform_lifecycle_contract_test.js`：24 PASS / 0 FAIL（起停生命周期契约）。
- `module_boundaries_test.js`：44 PASS / 0 FAIL，其中两项锁定 M-1 已建模块与
  `platformRegistry.*` 真实调用。
- 全量回归：离线 61/61、深度 52/52、API 71 PASS / 0 FAIL / 0 SKIP。
- 2026-12-14 重打 `app.asar` 后 `check_asar_sync` 与 `--require-asar` 均 OK。

## 回滚条件

若任一口径回归无法修复：把 `main.js` 恢复为四组平行变量的实现（git 可逐块回退），
删除 `platform-registry.js`、两项专项测试与边界守卫中的 M-1 断言，再重打 asar。
