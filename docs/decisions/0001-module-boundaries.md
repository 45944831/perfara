# 0001 · 大模块按职责拆分（稳定外观 + 单一实现源）

- 日期：2026-12-11
- 状态：已实施
- 关联计划：`docs/superpowers/plans/2026-12-10-collaboration-readability-completion.md`

## 背景

`adb.js`（3621 行）、`main.js`（2653 行）、`weaknet-page.js`（1458 行）、
`backend/parsers.py` 是四个承担多种职责的大入口文件。协作者难以按职责定位代码，
局部测试也难以只加载某一部分。此前 P1-2 修复"只改源码没重打 asar"的教训表明，
改动必须可验证、可定位。

同时，十余个离线/深度测试对这四个入口的**源码文本**有口径级守卫（例如
`TINY_JANK_MS` 阈值、`exec-out screencap`、报告 id 白名单）。物理拆分若直接删文本，
会让守卫失效或误报。

## 决定

采用"稳定外观、单一实现源、守卫随实现走"的渐进式拆分：

1. **后端 parsers**：规则/校验/序列三个模块持有实现，`parsers.py` 兼容 re-export
   （`METRIC_SERIES_MAP is ...` 保证单一源）。
2. **adb 传输与 server**：`adb-server.js`（server 归属，依赖注入）、
   `adb-transport.js`（spawn / TCP 直连 / 截图 / 推送）持有实现；`adb.js` 保留
   facade 与静态守卫锚点。
3. **adb 算法**：`adb-frame-metrics.js`、`adb-thermal-metrics.js`、`adb-gpu-metrics.js`
   持有纯算法实现；`adb.js` 解构导入，`__algo` 与运行时共用同一函数。
4. **主进程**：`main-session-utils.js`（纯工具）、`main-update.js`（版本运行时工厂）
   持有可独立验证的逻辑；`main.js` 保留 Electron 编排与 IPC 注册。
   报告库逻辑**不拆分**：`createReportRuntime` 在仓库内零调用，且 `reports_*` 系列测试用
   `sliceFn` 从 `main.js` 提取函数声明，抽成工厂会同时失去调用方与测试锚点，故删除该模块、
   实现留在入口（见"回滚条件"）。
5. **弱网页面**：`weaknet-model.js`（UMD 纯模型）、`weaknet-dom.js`（DOM 助手）；
   renderer 无 nodeIntegration，模型通过 `window.WeaknetModel` 供页面使用。

## 影响

- 采集口径 `SCHEMA_VERSION=9` 不变；IPC 名称、报告格式、发布目录不变。
- 源码级守卫改为读取"facade + 职责模块"的拼接文本，断言强度不变。
- 新增 `perfara/tests/module_boundaries_test.js` 锁定模块存在与兼容导出。

## 验证

- `module_boundaries_test.js`：42 PASS / 0 FAIL（含"新模块必须被生产代码引用"与
  "parsers.py 不得残留死定义"两项防回归检查）
- 帧/温度/GPU 行为测试、adb server 清理、直连层、会话级指标、低谷截图、
  性能参数审计、Excel 导出、弱网总结等局部测试全部通过。
- `node --check` 覆盖全部新模块与改动入口。

## 2026-12-12 追加：M-1 四平台状态机 + 不再继续拆的判断

**已落地**：`src/platform-registry.js`（纯 JS、四平台会话 + generation 防迟到回调），
`main.js` 四套 session/history/tags/collector 全部改走 registry，关窗统一 `disposeAll()`。
行为保持：四平台仍可并存、weaknetTracker 归属不变、IPC 通道名不变。
新增 L0：`platform_registry_test.js`（24 PASS）、`platform_lifecycle_contract_test.js`（24 PASS，
E 阶段旧变量清理断言默认开启）；离线批次 46+2 套全绿。详见
`Perfara_M1四平台重构_真机回归计划_20261126.md`。

**不再继续拆 collector.js / run-xlsx.js / charts.js / renderer 页脚本**：
这些文件的算法函数与类方法体强耦合，且被十余个测试的**源码正则守卫**直接锁定
（如 `collector.js` 的 `const probeGpu =`、`if (probeGpu) this._gpuState =`、
`data.gpu = val.gpu ?? null`、`MEM_FULL_TIMEOUT_MS` 传参；`run-xlsx.js` 的
`buildRedactedXlsxAsync`/`redactSheetValues` 被 `redaction_test` 与
`check_redaction_sync.py` 断言）。强行拆出要么让守卫失效（改守卫即改口径，违反本项目铁律），
要么在入口留 facade + 新模块双份实现（收益低、维护成本反增）。
本轮 4 组拆分已覆盖"高内聚、低耦合、守卫可跟随"的全部候选；继续拆属于为拆而拆。

## 回滚条件

若任一口径级回归无法在本次内修复，可按模块逐个回退：删除新模块、
从 facade 恢复原函数体、恢复测试的源码读取路径。`git diff` 按模块边界清晰可分。
