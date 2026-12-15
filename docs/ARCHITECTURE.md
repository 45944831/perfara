# 架构与边界

Perfara 是一个本地运行的性能采集和报告工具。数据从设备进入本地采集器，经后端落盘，再由报告页或 SPA 展示。

```mermaid
flowchart LR
  Device[Android / iOS / PC] --> Collector[采集器
  Electron client]
  Collector --> Store[(SQLite / JSON
  本地数据)]
  Store --> API[FastAPI backend]
  API --> Report[HTML 报告 / 报告库]
  API --> SPA[SPA dist]
  Source[SPA 外部源码] --> Build[frontend build + patches]
  Build --> SPA
```

## 目录职责

| 目录 | 责任 | 典型改动 | 风险边界 |
| --- | --- | --- | --- |
| `_client_src/app/` | Electron 客户端、采集编排、渲染器 | 采集入口、IPC、界面 | 可能影响采集口径和 asar |
| `perfara/collector/` | 随包分发的资源、报告模板、内置工具 | 报告模板、运行资源 | 可能影响发布包和脱敏 |
| `perfara/backend/` | FastAPI、数据库和 API 路由 | 数据读写、鉴权、报告接口 | 需要 API / 深度回归 |
| `perfara/frontend/` | SPA 产物记录、构建和 patch | 构建记录、patch 脚本 | 源码在仓库外，需锁定产物 |
| `perfara/tests/` | 离线、深度、API、真机验证 | 新增测试、fixture | 新测试要登记并说明依赖 |
| `tools/` | 构建、发布、静态守卫、协作入口 | 自动化和检查 | 不承载产品运行逻辑 |
| `docs/` | 当前规范和历史记录 | 操作说明、决策记录 | 日期报告不作为当前规范 |

## 大入口的职责地图

四个历史大入口已按"稳定外观 + 单一实现源"拆开：入口只做组装与兼容转发，实现落在职责模块。
改代码前先按下表定位，不要直接往入口里加实现。

| 入口 | 职责模块 | 入口还剩下什么 |
| --- | --- | --- |
| `_client_src/app/src/adb.js` | `adb-server.js`（server 生命周期，依赖注入）<br>`adb-transport.js`（spawn / TCP 直连 / 截图 / 推送）<br>`adb-frame-metrics.js` · `adb-thermal-metrics.js` · `adb-gpu-metrics.js`（纯算法） | 公开导出、`__algo`、运行时状态（`_fpsState` / `_fsState` / `_gpuBusyState` / `_rootState`）、静态守卫锚点 |
| `_client_src/app/main.js` | `main-session-utils.js`（会话纯工具）<br>`main-update.js`（版本运行时工厂）<br>`platform-registry.js`（四平台会话状态 + 代际保护，M-1） | Electron bootstrap、IPC 注册、报告库编排、weaknetTracker 归属 |
| `_client_src/app/renderer/weaknet-page.js` | `weaknet-model.js`（UMD 纯模型，`window.WeaknetModel`）<br>`weaknet-dom.js`（DOM 助手） | 事件绑定与页面状态 |
| `perfara/backend/parsers.py` | `parser_rules.py`（口径规则）<br>`parser_validation.py`（校验）<br>`parser_series.py`（序列组装） | 编排函数与兼容 re-export |

约束：`module_boundaries_test.js` 会检查新模块"确实被生产代码引用"以及 `parsers.py` 不残留死定义；
源码文本级守卫读取的是"入口 + 职责模块"的拼接文本，移动实现时不要只改一边。

同一模式也用于较小的职责模块：`src/trough-shots.js` 负责 Electron 位图解码与落盘编排，
纯内容判定拆到 `src/trough-frame-validity.js`（按网格抽样 + 量化数颜色，早停，
不依赖 electron）。`trough_frame_validity_test.js` 用合成位图覆盖判定口径，并用假
`nativeImage` 真实跑 `feed()` 验证「黑屏不落盘、有内容帧正常落盘」的接线。

## 运行时数据流

- Electron 客户端负责设备连接、采集调度和本地报告入口。
- 后端只监听本机回环地址，数据库和报告保存在本地运行目录。
- 报告模板是可随包运行的 HTML；SPA 是独立的前端产物，当前不在本仓库保存完整源码。
- `app.asar`、`PerfaraServer.exe` 和发布 zip 都是构建产物，不应由手工复制替代构建流程。

## 变更定位

- 只改文档、静态守卫或测试入口：通常属于低风险，可先跑 `doctor` 和静态守卫。
- 改采集器、解析器、报告字段或计算公式：先检查 schema、历史兼容和数据来源，再跑离线、深度和必要的真机测试。
- 改 `frontend/dist` 或 patch：必须核对 `build-info.json`，并按 [perfara/frontend/BUILD.md](../perfara/frontend/BUILD.md) 重新验证。

