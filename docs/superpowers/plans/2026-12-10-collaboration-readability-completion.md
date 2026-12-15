# 协作性与可读性高风险收尾实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Execute this plan task-by-task with a fresh verification cycle after each task.

> **落地结果（2026-12-12）：** 本计划已全部执行完毕。唯一偏差是 Task 5 的 `main-reports.js`：
> `createReportRuntime` 在仓库内零调用方，且 `reports_*` 系列测试用 `sliceFn` 从 `main.js`
> 提取函数声明，抽成工厂会同时失去调用方与测试锚点，故该模块已删除、报告库实现留在入口。
> 详见 `docs/decisions/0001-module-boundaries.md`。计划中的 `- [ ]` 复选框保留原始书写形态，
> 不作为未完成标记。

**Goal:** 在不改变采集字段、schema、IPC 名称、发布目录和既有报告兼容性的前提下，完成剩余的大模块结构治理，让协作者可以按职责定位代码、运行局部测试并安全扩展。

**Architecture:** 采用“稳定外观、内部按职责拆分”的渐进式重构。原有入口继续保留全部公开导出和运行时协议；纯函数、传输层、服务器生命周期、页面模型和后端校验分别迁入职责单一的模块，入口文件只负责组装和兼容转发。每个拆分都先以边界测试锁定导出和行为，再移动实现。

**Tech Stack:** Node.js CommonJS、Electron、Python 3.10、FastAPI、现有 shell/Node/Python 离线与深度回归。

**Spec:** `docs/PROJECT_STATUS.md`、`docs/ARCHITECTURE.md`、`docs/项目缺失与可优化项盘点_20261201.md`。

## Global Constraints

- 不改变 `SCHEMA_VERSION=9`、采集字段、计算口径、历史报告读取逻辑和 API/IPC 路径。
- 不重命名历史 `PerfAndroid` 兼容标识，不移动或改写历史报告、历史 tag 和历史文档。
- 不改变发布包目录、SPA patch 内容或 `frontend/dist` 的来源；只增加可验证的模块边界。
- 公开 CommonJS 导出、测试专用 `__algo` 导出和后端 `parsers` 兼容导入必须保持可用。
- 每个行为变更必须先写一个能失败的测试，确认失败原因后再写生产代码。
- 每个子任务完成后运行对应局部测试；全部任务完成后运行 offline、deep、api、静态守卫、mutation 和 release pre。

---

### Task 1: 建立拆分边界的回归守卫

**Files:**
- Create: `perfara/tests/module_boundaries_test.js`
- Modify: `perfara/tests/run_offline_batch.sh`
- Modify: `perfara/tests/manifest.json`
- Test: `perfara/tests/module_boundaries_test.js`

**Interfaces:**
- Consumes: 当前入口模块的公开导出和 `__algo` 导出。
- Produces: 可验证的模块文件存在性、入口兼容导出和后端模块边界检查。

- [ ] **Step 1: Write the failing test**

  先断言即将提供的模块文件存在，并断言入口仍导出 `getDevices`、`getFps`、`getThermalInfo`、`killServerIfOwned`、`__algo`；后端用 Python 子进程导入 `backend.parsers`，确认 `normalize_metric_config`、`validate_schema_and_get_category`、`parse_uploaded_json` 仍可导入。

- [ ] **Step 2: Run test to verify it fails**

  Run: `node perfara/tests/module_boundaries_test.js`

  Expected: FAIL，失败点是新职责模块尚未创建，而不是入口导出缺失。

- [ ] **Step 3: Register the test**

  将 `module_boundaries` 加入 `run_offline_batch.sh` 的 Node 测试序列和 `manifest.json`，注明它只检查结构与兼容导出，不依赖设备、Electron 或外部源码。

- [ ] **Step 4: Run the registration check**

  Run: `python tools/check_test_registration.py`

  Expected: PASS，测试文件已登记且依赖说明完整。

---

### Task 2: 拆分后端 parsers 的规则、校验与聚合职责

**Files:**
- Create: `perfara/backend/parser_rules.py`
- Create: `perfara/backend/parser_validation.py`
- Create: `perfara/backend/parser_series.py`
- Modify: `perfara/backend/parsers.py`
- Test: `perfara/tests/module_boundaries_test.js` and existing parser table tests

**Interfaces:**
- `parser_rules.py` produces `METRIC_GROUPS`, `METRIC_SERIES_MAP` and `SUMMARY_GROUP`.
- `parser_validation.py` produces `parse_timestamp`, `normalize_device`, `_ensure`, `validate_schema_and_get_category`, `_validate_tag`.
- `parser_series.py` produces `normalize_metric_config`, `normalize_metric_order`, `filter_series_by_metric_config`, `filter_perf_items_for_raw`, `canonical_payload_for_hash`.
- `parsers.py` continues to re-export every existing symbol and retains `canonical_content_hash` / `parse_uploaded_json` as orchestration functions.

- [ ] **Step 1: Add boundary assertions**

  Extend the failing boundary test to import the new modules and assert their named exports are callable; assert `backend.parsers.METRIC_SERIES_MAP is parser_rules.METRIC_SERIES_MAP` so there is one rule source.

- [ ] **Step 2: Run the focused parser tests**

  Run: `bash perfara/tests/run_offline_batch.sh parser_table`

  Expected: the new boundary assertions fail only because the modules do not exist; existing parser behavior remains the reference.

- [ ] **Step 3: Move constants and pure helpers**

  Move the rule constants and pure functions into the three focused modules. In `parsers.py`, replace their bodies with explicit imports and compatibility re-exports. Keep SQLAlchemy model construction and category-specific series aggregation in `parsers.py`.

- [ ] **Step 4: Run parser tests and backend lint**

  Run: `bash perfara/tests/run_offline_batch.sh parser_table` and `ruff check perfara/backend/parser_rules.py perfara/backend/parser_validation.py perfara/backend/parser_series.py perfara/backend/parsers.py`

  Expected: parser table is green and there are no new lint errors.

---

### Task 3: 拆分 adb 的传输与 server 生命周期

**Files:**
- Create: `_client_src/app/src/adb-server.js`
- Create: `_client_src/app/src/adb-transport.js`
- Modify: `_client_src/app/src/adb.js`
- Test: existing `adb_server_cleanup`, `foreground_app`, `preflight_breaker`, `module_boundaries`

**Interfaces:**
- `adb-server.js` produces `resolveServerPort`, `ensureServerOwnership`, `killServerIfOwned`, `setServerRunner`, `ADB_SERVER_PORT` and accepts `{ execFile, adbBin }` through a factory so tests never touch real port 5037.
- `adb-transport.js` produces `createTransport({ adbBin, server, execFile, net, path, fs })` with `adb(args, timeout)`, `adbShell`, `runAdb`, `captureScreen`, `pushFile`, `cancelAllInflight`, `getDirectStats`.
- `adb.js` remains the product-facing facade and keeps all current exports and `__algo` unchanged.

- [ ] **Step 1: Add failing structural assertions**

  Assert that the two new modules expose the named factories and that requiring `adb.js` still exposes `shell`, `runAdb`, `killServerIfOwned`, `ADB_SERVER_PORT` and `cancelAllInflight`.

- [ ] **Step 2: Run the focused server test**

  Run: `node perfara/tests/adb_server_cleanup_test.js`

  Expected: boundary assertions fail for missing factories; the existing server cleanup assertions remain the behavior contract.

- [ ] **Step 3: Move server ownership state**

  Extract server port resolution, socket probing, ownership state, injected runner reset and bounded kill logic into `adb-server.js`. `adb.js` passes its resolved ADB binary and child-process dependency to the factory and re-exports the returned functions.

- [ ] **Step 4: Move transport state**

  Extract the child-process inflight set, direct TCP shell transport, shell argument handling and cancellation into `adb-transport.js`. The factory receives server ownership callbacks and returns the same Promise/error behavior.

- [ ] **Step 5: Run focused regressions**

  Run: `node perfara/tests/adb_server_cleanup_test.js`, `node perfara/tests/preflight_breaker_test.js`, `node perfara/tests/foreground_app_test.js`, `node perfara/tests/module_boundaries_test.js`.

  Expected: all existing assertions pass and no real adb server is killed.

---

### Task 4: 拆分 adb 的帧、温度和 GPU 纯解析模块

**Files:**
- Create: `_client_src/app/src/adb-frame-metrics.js`
- Create: `_client_src/app/src/adb-thermal-metrics.js`
- Create: `_client_src/app/src/adb-gpu-metrics.js`
- Modify: `_client_src/app/src/adb.js`
- Test: existing `jank_algo`, `perf_source_audit`, `thermal_source`, `accuracy_fixes`, `mutation_probe`

**Interfaces:**
- `adb-frame-metrics.js` produces the frame histogram, framestats, percentile and jank functions currently under `__algo`.
- `adb-thermal-metrics.js` produces thermal classification, battery normalization, thermal sysfs/service parsers and script builders.
- `adb-gpu-metrics.js` produces GPU probe script, section parsing, counter delta and interpretation functions.
- `adb.js` calls these modules for runtime behavior and re-exports the same `__algo` names.

- [ ] **Step 1: Add pure-function module tests**

  Extend `module_boundaries_test.js` to call one deterministic function from each module with the existing fixture-shaped input and assert the same result exposed through `adb.__algo`.

- [ ] **Step 2: Run the tests before implementation**

  Run: `bash perfara/tests/run_offline_batch.sh jank_algo thermal_source accuracy_fixes`

  Expected: new module imports fail or are absent; existing behavior tests provide the reference output.

- [ ] **Step 3: Move frame algorithms**

  Extract only pure frame functions and their constants. Keep device reads and session state in `adb.js`; inject or import only the small shared helpers needed by the pure module.

- [ ] **Step 4: Move thermal and GPU algorithms**

  Extract parsers and script builders without changing command strings, thresholds, field names or null semantics. Runtime `getThermalInfo` and `getGpuUsage` remain in `adb.js` and delegate to the new pure modules.

- [ ] **Step 5: Run all affected tests**

  Run: `bash perfara/tests/run_offline_batch.sh jank_algo thermal_source accuracy_fixes perf_source_audit`; then run `python tools/mutation_probe.py`.

  Expected: all tests pass and all six mutations are caught.

---

### Task 5: 拆分主进程的版本更新、报告库和会话工具

**Files:**
- Create: `_client_src/app/src/main-update.js`
- Create: `_client_src/app/src/main-reports.js`
- Create: `_client_src/app/src/main-session-utils.js`
- Modify: `_client_src/app/main.js`
- Test: existing `update_check`, `update_notice_ui`, `shared_report`, `compare_report`, `redaction`, `open_location`

**Interfaces:**
- `main-update.js` produces `createUpdateRuntime({ app, BrowserWindow, shell, path, fs, versionInfo, updateCheck, windowTitle })`.
- `main-reports.js` produces `createReportRuntime({ app, BrowserWindow, shell, path, fs, reportsDataJs, runXlsx, redaction, getBundledReportsDir, sendToRenderer })`.
- `main-session-utils.js` produces pure `snapshotArr`, `extractMetricOrder`, `buildPcReportDataJsPayload`, `invalidAdbArgs`.
- `main.js` remains the only Electron bootstrap and IPC registration file; channel names and preload contracts do not change.

- [ ] **Step 1: Add failing structural assertions**

  Assert the three new modules export the factories/pure helpers and that the current IPC handlers still register under the same names.

- [ ] **Step 2: Run affected tests before implementation**

  Run: `bash perfara/tests/run_offline_batch.sh update_check shared_report compare_report redaction open_location`

  Expected: only new module-boundary assertions fail; existing behavior remains green.

- [ ] **Step 3: Extract pure session helpers**

  Move validation, metric order extraction, shallow snapshots and PC payload construction into `main-session-utils.js`; import them in `main.js` without changing data shape.

- [ ] **Step 4: Extract update runtime**

  Move cached version reading, release check state and title/update broadcasting behind the factory. Register the existing IPC handlers from the returned runtime methods.

- [ ] **Step 5: Extract report runtime**

  Move history path validation, report loading, Excel/share/compare HTML assembly and file-location helpers behind the factory. Keep IPC names and file naming exactly as before.

- [ ] **Step 6: Run affected regressions**

  Run the five affected offline suites plus `node --check _client_src/app/main.js` and `node --check` on all new modules.

  Expected: all pass with no changed report bytes for existing fixtures.

---

### Task 6: 拆分弱网页面模型与 UI 组装

**Files:**
- Create: `_client_src/app/renderer/weaknet-model.js`
- Create: `_client_src/app/renderer/weaknet-dom.js`
- Modify: `_client_src/app/renderer/weaknet-page.js`
- Test: existing `weaknet_report`, `weaknet_gui`, `weaknet_ipc`, `module_boundaries`

**Interfaces:**
- `weaknet-model.js` produces pure `capName`, `stepSeconds`, `fmtClock`, scene/combo normalization and combo progress helpers; it has no DOM or Electron dependency.
- `weaknet-dom.js` produces DOM element helpers and static page/card construction; event callbacks are injected by `weaknet-page.js`.
- `weaknet-page.js` keeps API calls, state transitions and event wiring, and continues to initialize from the same `initWeaknetPage` IIFE.

- [ ] **Step 1: Add model tests first**

  Add deterministic assertions for Unicode name capping, invalid/zero combo durations, clock formatting and combo progress. Run them before creating the model module and confirm the expected missing-module failure.

- [ ] **Step 2: Extract model helpers**

  Move pure logic with no DOM or global state into `weaknet-model.js`; preserve limits `NAME_MAX=10`, `MAX_COMBO_STEPS=5`, `MAX_STEP_MIN=600`, `MAX_STEP_SEC=59`.

- [ ] **Step 3: Extract DOM construction**

  Move static element creation into `weaknet-dom.js`; pass callbacks for `openComboEditor`, `toggleRun`, `setFollow`, `toggleListen`, `toggleSysproxy`, `togglePhone` and `refreshPhone`.

- [ ] **Step 4: Run weaknet regressions**

  Run: `node perfara/tests/deep/weaknet_report_test.js`, `node perfara/tests/deep/weaknet_gui_test.js`, `node perfara/tests/deep/weaknet_ipc_test.js`, `node --check _client_src/app/renderer/weaknet-page.js`.

  Expected: current report, UI and IPC behavior is unchanged.

---

### Task 7: 更新当前状态、决策记录与协作入口

**Files:**
- Create: `docs/decisions/0001-module-boundaries.md`
- Modify: `docs/PROJECT_STATUS.md`
- Modify: `docs/ARCHITECTURE.md`
- Modify: `docs/DEVELOPMENT.md`
- Modify: `docs/TESTING.md`
- Modify: `perfara/tests/manifest.json`

**Interfaces:**
- Documents the new module boundaries, compatibility exports, and the rule that schema/history/package layout remain stable.
- Records which external-dependent suites remain `SKIP` when Electron, browser, smoke zip, WeakNet source or a real device are unavailable.

- [ ] **Step 1: Add decision record**

  Record background, decision, impact, verification and rollback conditions for the facade-plus-focused-module approach.

- [ ] **Step 2: Update current-state docs**

  Remove the completed module splits from the deferred list, retain only actual environment-dependent work and explicitly state that no schema/history/package layout changes were made.

- [ ] **Step 3: Run documentation and registration checks**

  Run: `python tools/check_test_registration.py`, `python tools/project.py doctor`, `git diff --check`.

---

### Task 8: 全量验证与问题闭环

**Files:**
- Modify: only files required by failing tests discovered in Tasks 1–7.

- [ ] **Step 1: Run targeted tests after the last code change**

  Run the relevant suite for the changed module and repair the first real failure immediately.

- [ ] **Step 2: Run full verification**

  Run: `python tools/project.py test offline`, `python tools/project.py test deep`, `python tools/project.py test api`, `python tools/project.py build frontend verify`, `python tools/project.py release pre`, `python tools/mutation_probe.py`, `git diff --check`.

- [ ] **Step 3: Verify no temporary mutation remains**

  Confirm the mutation targets match their original bytes and `git status --short` contains no generated test output or mutated product file.

- [ ] **Step 4: Report exact evidence**

  Record pass counts, external dependencies that remain skipped, changed files, and any issue fixed during verification.
