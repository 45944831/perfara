# Perfara 外部动态月报 · 2026-11

- **报告月份**：2026-11（扫描窗口 2026-11-01 ~ 2026-11-30）
- **生成时间**：2026-12-01 00:00（每月 1 日自动任务）
- **报告性质**：**首期 · 基线盘点**（`docs/` 下无上期月报，本次对全部 34 指标口径做一次与官方最新说法的逐项对齐；后续各期只报增量）
- **核对基准**：`SCHEMA_VERSION = '9'`（`_client_src/app/src/sample-meta.js`），34 指标 / 6 组
- **约束**：本报告只做记录与建议，**未改动任何源码、未改口径、未升版本号、未提交**

---

## 1. 本期结论

1. **无「需升 SCHEMA_VERSION」级的外部强制变化**——官方没有改任何我们正在用的阈值或算法定义；但有 **1 条口径事实**需要落到文档：官方内存指标明确 **PSS/RSS/USS 均不含 zRAM swap**，而 Android Vitals 与 Android 17 内存上限用的都是「匿名 RSS + swap」，我们只报 PSS，存在系统性低估。
2. **Android 17 带来 2 个新的可采信号**（`am memory-limiter status`、cgroup `memory.current`/`memory.swap.current`）和 **1 个新的进程死亡原因串**（`MemoryLimiter:AnonSwap`），三者都能直接改进「内存曲线为何被压平」「采集为何中断」的解释力。
3. **工具链侧本月只有 ADB 37.0.3 一个版本更新**，且与我们用法无关；Perfetto（最新 v59.1，10-27）与 PresentMon（最新 v2.6.0，09-21）**本期均无新版**。

---

## 2. 与上期差异

**本期为首期，无上期可比对。** 本节从下期起启用，只列「新增 / 变化」项，已记录项不重复。

本次基线盘点覆盖了任务要求的全部重点核对项，结论汇总如下（详细依据见第 3 节）：

| 核对项 | 当前项目口径 | 官方最新说法 | 差异判定 |
|---|---|---|---|
| jank / bigJank / smallJank / tinyJank 阈值 | 2×baseline 相对条件 + 41.67/83.33/125 绝对门槛 | PerfDog 仍只公开 Jank/BigJank 两档数值；SmallJank/TinyJank 无数值 | 无变化（推导值仍需标注为非官方） |
| 帧耗时 P50/P90/P95/P99 | 最近秩（nearest-rank） | 官方未规定统计方式；Macrobenchmark 用百分位 | 无变化 |
| jankyRatio / hitchMsPerSec / overrunP95 / overrunP99 | 2×deadline；deadline = max(刷新周期, 实际帧节奏 P50) | 官方 Vitals 用「慢帧 16–700ms / 冻结帧 700–5s / ANR >5s」，属另一套范式 | 无变化（两套范式并存，已在文档说明） |
| 目标帧率与刷新率吸附 | 设备自报 peak_refresh_rate 优先 + 11 档表 | 官方仍要求 `Display.getSupportedModes()` 枚举设备实际 mode | 无变化 |
| **PSS / RSS 口径** | 只报 PSS（TOTAL PSS）+ VmRSS + VmSwap | **PSS/RSS/USS 都不含 zRAM swap；Vitals 口径 = 匿名 RSS + swap** | ⚠️ **有差异，需补文档** |
| 进程 CPU 单核/多核 | 单核口径（可 >100%） | 官方 `top`/`cpuinfo` 仍为按核百分比 | 无变化 |
| 热节流等级 | ADPF thermal status 0~6 | 本期未检索到分级定义变更 | 无变化 |
| GPU 利用率 | 设备级 sysfs（kgsl/mali/ged） | 本期未检索到口径变更 | 无变化 |
| 网络分桶 | netstats 分桶（1~2h）+ qtaguid 兜底 | 本期未检索到变更 | 无变化 |

---

## 3. A / B / C 三类分节

### A. 已有参数的解释更新

#### A-1 ⚠️ 内存口径：官方明确「PSS/RSS/USS 不含 zRAM swap」，Vitals 用的是「匿名 RSS + swap」

- **变化内容**：Android 官方内存指标总览页（**2026-11-18 更新**）新增一条明确声明：

  > "The RSS, USS, and PSS metrics do *not* include pages that were swapped to zRAM. However, anonymous RSS + swap, app memory budgets, and the Android 17 memory limiter all include swapped pages, since these pages still sit compressed in RAM."

  同页定义 Vitals 指标为：「匿名 RSS（在 RAM 中）+ 已换出到 zRAM 的匿名页」。Vitals 指标页标题直接叫 **"Memory usage (anonymous RSS + swap)"**，并说明其目的是让开发者看到「真正的、不可回收的内存足迹」（"true, unevictable memory footprint"）。
- **来源**：
  - https://developer.android.com/topic/performance/memory/metrics （2026-11-18 更新）
  - https://developer.android.com/google/play/vitals/memory-usage
- **对本项目的影响**：
  - `metric-schema.js` 的 `mem.totalPss` 取 `dumpsys meminfo` 的 `TOTAL PSS`（`adb.js:1035-1036`），**不含 swap**；`mem.rss` 取 `VmRSS`（`adb.js:1099`），同样不含 swap。
  - 8~12GB 国产 ROM 在压力下大量使用 zRAM，被换出的匿名页仍是「实打实的内存占用」，但我们的 PSS 曲线看不到——**表现为内存"很稳"而实际在换页**，正是 A-3 里「曲线被 swap 压平」的成因。
  - 关键：`dumpsys meminfo` 输出里本来就有 `TOTAL SWAP PSS: 271` 这一项（`adb.js:1032` 的注释原文就记着这行），但解析时刻意只取 `TOTAL` 后第一个数字，**这部分数据是"采到了但没用"**，与历史上 D-01~D-03「采到了却被丢掉」同类。
  - 最贴近官方口径的低成本组合：`/proc/<pid>/status` 的 **`RssAnon` + `VmSwap`**。这两个字段在**同一份已读文件**里（`parseMemLite` 每拍都读 `status`），属于 FIX-07 那类「零额外 adb 开销」的字段。
- **建议动作**：`补文档`（先写清 PSS 不含 swap，报告侧 PSS 与 swapMB 必须同屏）；是否把口径改成 `RssAnon + VmSwap` 属口径变更，见第 4 节决策项 1，若采纳则 **`需升 SCHEMA_VERSION`**。

#### A-2 内存泄漏判据：官方给出 P99/P50 ≥ 3.5 倍的经验阈值

- **变化内容**：Vitals 文档明确：

  > "Compare your P90 and P99 metrics against your P50 baseline by process name. If your P99 to P50 ratio is 3.5 times or higher, it indicates a likely memory leak during extended sessions."

  并说明原理：资源膨胀会让各百分位**均匀**抬高，而泄漏会**随时间累积、只抬高尾部**。
- **来源**：https://developer.android.com/google/play/vitals/memory-usage
- **对本项目的影响**：报告的内存解读目前只有均值/峰值/P98，没有「尾部与中位数之比」这一判据。按 `P99/P50 ≥ 3.5` 可以直接在现有数据上算出来（P50/P99 已有），不需要新增采集。
- **建议动作**：`加断言`——作为**提示性阈值**（写「疑似泄漏」而非「确认泄漏」），不改变任何指标数值，因此不涉及口径版本。

#### A-3 Android 17 会系统性改善帧基线（无锁 MessageQueue + 分代 GC），跨系统版本对比会失真

- **变化内容**：
  - **无锁 `MessageQueue`**：Android 17 起，`targetSdkVersion` 为 37 的应用获得新的无锁实现——「improves performance and reduces missed frames」。
  - **分代 GC**：ART 的并发标记压缩回收器支持分代回收，优先处理频繁、低成本的年轻代回收，降低 GC 停顿对帧率的影响。
  - **时间表**：Google Play 自 **2027-08** 起要求新应用与更新 target API 37，即届时主流应用都会吃到这两项改善。
- **来源**：
  - https://developer.android.com/about/versions/17/behavior-changes-17
  - https://developer.android.com/about/versions/17/release-notes （Beta 4：分代 GC）
  - https://developer.android.com/blog/posts/google-play-adaptive-quality-standards （2027-08 起强制 target 37）
- **对本项目的影响**：`jank` / `bigJank` / `tinyJank` / `jankyRatio` 的**跨 Android 版本对比会天然变好**，这不是应用优化的成果。项目已采 `ro.build.version.release`（`adb.js:378-387`，写入 `info.system = 'Android X'`），但**报告里没有「跨系统大版本对比需谨慎」的提示**。
- **建议动作**：`补文档`——在报告的口径脚注里补一句「Android 17 起系统帧调度与 GC 有改善，跨大版本对比 jank 需同版本基线」。

#### A-4 帧时间分类阈值：本期复核，未变

- **变化内容**：无。官方仍为慢帧 `16–700ms`、冻结帧 `700ms–5s`、ANR `>5s`；帧预算随刷新率变化（60fps→16ms、90fps→11ms、120fps→8ms）。
- **来源**：https://developer.android.com/topic/performance/vitals/render
- **对本项目的影响**：我们的 `jankyRatio` 用 `2×deadline`、`hitchMsPerSec` 用 Apple 范式，与 Google 的「超 1ms 即丢帧」是**两套并行范式**，历史文档已说明。本次未出现需要改动的信号。
- **建议动作**：`无动作`

#### A-5 刷新率吸附与目标帧率：本期复核，官方立场未变

- **变化内容**：无。官方仍要求用 `Display.getSupportedModes()` 枚举设备实际 mode，不提供「常见刷新率列表」。
- **来源**：https://developer.android.com/games/optimize/display-refresh-rate-change （结论沿用 `docs/Perfara_P01_P04_主流做法调研_20261114.md` 的一手核对，本期未见该页立场变化）
- **对本项目的影响**：`fps-loading.js` 的 11 档表 + `device-peak-refresh-rate` 优先，与官方立场一致。
- **建议动作**：`无动作`

#### A-6 Jank 分级阈值：PerfDog 仍未公开 SmallJank / TinyJank 数值

- **变化内容**：无新增公开口径。PerfDog 现行说明书仍只有 `SmallJank(微小卡顿，在Jank基础上对细微的卡顿进行捕捉)`、`TinyJank(极小卡顿，在高帧率情况下对极小的卡顿进行捕捉)` 的语义描述，无毫秒值；定稿的 Jank 计算方法仍只有 Jank（2×电影帧 ≈83.33ms）与 BigJank（125ms）两档。
- **来源**：https://perfdog.qq.com/article_detail?id=10089 （客户端说明书）；一手核对过程见 `docs/Perfara_P01_P04_主流做法调研_20261114.md` 第 2.1 / 2.2 节
- **对本项目的影响**：`adb.js` 里 41.67 / 83.33 / 125 的推导链仍然成立，注释里「PerfDog 未公布、按电影帧算术推导」的限定必须保留。
- **建议动作**：`无动作`

---

### B. 新参数

#### B-1 🆕 `am memory-limiter status`：直接读出系统给本应用的内存上限

- **变化内容**：Android 17 起系统按物理 RAM 给每个应用设 cgroup v2 内存上限。`adb shell am memory-limiter status` 输出可见/不可见两档的 `memHigh` / `memMax` / `swapMax`，以及 `limiters` / `events` 等计数。官方示例（8GB 机）：

  ```
  Memory limiter
    enabled           limits=true       killing=true      ignored=none
    visible:          memHigh=4608MB    memMax=5120MB     swapMax=3072MB
    not-visible:      memHigh=2765MB    memMax=3072MB     swapMax=3072MB
    active=64         uid-started=32    uid-current=28    uid-updated=4
    events=0          false-events=0    modify=84
  ```

  官方分档（按 `MemTotal`）：16GB → 可见 10GiB / 不可见 5GiB；12GB → 8/4；8GB → 5/3；6GB → 4/2；4GB → 2/1（GiB）。
- **来源**：https://source.android.com/docs/core/perf/memory-limiter
- **对本项目的影响**：`METRIC_DEFS` 里没有任何「内存上限」相关指标，报告无法回答「为什么这个应用内存涨到 5GB 就不动了」。这条命令是**一次 shell 调用、几十字节输出**，采集成本极低。
- **建议动作**：`需升 SCHEMA_VERSION`（新增指标，需进 `METRIC_DEFS` 与报告表）

#### B-2 🆕 cgroup v2 计量：`memory.current` / `memory.swap.current` / `memory.stat`

- **变化内容**：官方给出可直接执行的 adb 取数方式，用于读「受预算约束的那个数」：

  ```bash
  PID=$(adb shell pidof -s <package>)
  CG=/sys/fs/cgroup$(adb shell "sed -n 's/^0:://p' /proc/$PID/cgroup")
  adb shell "cat $CG/memory.current $CG/memory.swap.current"
  adb shell "grep -E '^(anon|file|workingset_refault_.*) ' $CG/memory.stat"
  ```

  其中 `memory.current` 即受预算/上限约束的常驻内存，`memory.swap.current` 为压缩进 zRAM 的部分，`workingset_refault_*` 是「预算设得过紧」的主要标志。
- **来源**：https://developer.android.com/topic/performance/memory/app-memory-budgets
- **对本项目的影响**：这是**与 Vitals 同源**的计量方式，能一次性解决 A-1 的口径差。代价是每拍多一次 `cat`（可合并进现有 shell 调用，不增加往返次数）。
- **建议动作**：`需升 SCHEMA_VERSION`（若采纳，替代或并列 A-1 的方案）

#### B-3 🆕 `MemoryBudgetManager`（API 37.2）：应用可自报内存预算

- **变化内容**：Android 17 QPR2（**API 37.2**，`Build.VERSION_CODES_FULL.CINNAMON_BUN_2`）新增 `android.app.MemoryBudgetManager`，提供 `processBudgetBytes` / `packageBudgetBytes` / `processCurrentUsageBytes` / `packageCurrentUsageBytes`，以及 `registerProcessOverBudgetListener`；清单可用 `<memory-budget android:maxMb="200" android:state="perceptible" />` 声明（需 AGP 9.5.0+）。
- **来源**：https://developer.android.com/topic/performance/memory/app-memory-budgets
- **对本项目的影响**：宿主侧（PC 端）**读不到**这个 API 的返回值，只能通过 B-2 的 cgroup 或 B-1 的 status 间接观测。若被测应用自行设了预算，内存曲线会在预算处「顶住」，报告需要能解释。
- **建议动作**：`补文档`（记录该机制存在，暂不采）

#### B-4 🆕 `ApplicationExitInfo` 的 `MemoryLimiter:AnonSwap`：区分「被内存上限杀」与「崩溃」

- **变化内容**：官方明确，应用因内存上限被终止时，退出原因为 `REASON_OTHER`，且 `ApplicationExitInfo.getDescription()` 中包含字符串 **`"MemoryLimiter:AnonSwap"`**。
- **来源**：https://developer.android.com/about/versions/17/behavior-changes-all
- **对本项目的影响**：`collector.js:704` 现在统一 `this.stop('process_gone')`，**无法区分崩溃、被杀、USB 掉线**（`adb.js:1314` 的注释已承认这个风险）。长时压测中被内存上限击杀，会被当成「应用自己崩了」。
- **建议动作**：`加断言`（采一次 `dumpsys activity exit-info <pkg>` 做归因，或在 `process_gone` 时补一次探测；不改变既有指标数值）

#### B-5 simpleperf 新增「按包名 stat」与「后台运行」（二手来源，待一手核实）

- **变化内容**：据中文技术社区对 Android 17 系统层改动的整理，simpleperf 新增：`cmd stat --app <package_name>`（自动发现该包名下所有进程，无需预先知道 PID）、`--background`（双 fork 脱离终端，适合长时采集）、ARM SPE / TRBE 硬件采样支持、高通 `pmu_lib` 冲突自动规避（读写 `/sys/devices/system/cpu/pmu_lib/enable_counters`）。
- **来源**：https://zhuanlan.zhihu.com/p/2032037265225028827 （2026-07-01，**二手**；AOSP 一手提交未逐一核对，标为**待核实**）
- **对本项目的影响**：`cpu.procCpu` 现在是「取主进程 pid 后读 `/proc/<pid>/stat`」；多进程应用（含子进程渲染、WebView）的 CPU 会被低估。`--app` 可按包名聚合。
- **建议动作**：`补文档`（先记录，不作为结论；需人工用 AOSP 一手来源复核后再谈采纳）

#### B-6 Perfetto `linux.smaps` 数据源（窗口外，10-27 发布）

- **变化内容**：Perfetto **v59.1（2026-10-27）**新增 `linux.smaps` data source，可把 `/proc/<pid>/smaps` 的分段映射带进 trace；同时引入「trace 跨设备重启保留」（`persist_trace_across_reboots`）。**本期（11 月）无新版本发布。**
- **来源**：https://github.com/google/perfetto/releases/tag/v59.1
- **对本项目的影响**：项目已有 Perfetto 旁路取证（trace 存 `resources/reports/traces/`）。`linux.smaps` 可在 trace 里回答「内存涨在哪个映射段」，与 `mem.totalPss` 形成互补。
- **建议动作**：`补文档`

#### B-7 PresentMon v2.6.0：PSO 编译指标与 flip 的 dropped/completed 上报（窗口外，09-21 发布）

- **变化内容**：**v2.6.0（2026-09-21）**新增：D3D12 PSO 编译指标（次数 / 时长 / 忙碌占比，归因到帧与 CSV）、OS DDI flip 事件（逐 flip 时间戳 + completed/dropped 上报）、CSV 输出带 source ID 与 layer ID。**本期无新版本。**
- **来源**：https://github.com/GameTechDev/PresentMon/releases/tag/v2.6.0
- **对本项目的影响**：`METRIC_DEFS` 的 5 个 `pc.*` 指标（上屏间隔 / P2D / Present 耗时 / 渲染完成延迟 / 帧起点间距）**不含「丢帧/合成帧」**。flip 的 dropped 上报正是 PC 端「卡顿」最直接的证据，可补齐 Android 端 jank 的对应物。
- **建议动作**：`补文档`（记录可用性，采纳需新增指标 → 届时 `需升 SCHEMA_VERSION`）

---

### C. 性能检测新特性

#### C-1 Android 17 `ProfilingManager` 新增 4 个触发器 + 端侧异常检测服务

- **变化内容**：
  - `TRIGGER_TYPE_COLD_START`（冷启动，返回调用栈采样 + 系统 trace）
  - `TRIGGER_TYPE_OOM`（OOM，返回 Java 堆转储）
  - `TRIGGER_TYPE_KILL_EXCESSIVE_CPU_USAGE`（因异常 CPU 占用被杀，返回后台系统 trace 快照）
  - `TRIGGER_TYPE_ANOMALY`（检测 binder 调用过量、内存超限等系统性能异常；在系统强制处置**之前**回调，可赶在进程被杀前取证）
  - 官方描述：Android 17 引入**端侧异常检测服务**，监控资源密集型行为与潜在兼容性回归。
- **来源**：https://developer.android.com/about/versions/17/features （页面 2026-11-04 更新）
- **对本项目的影响**：Perfara 是**外部采集**（adb 轮询），与这套**端侧触发式取证**互补——尤其 `ANOMALY` 能在「应用被杀之前」留下堆转储，正是我们 `process_gone` 之后什么都拿不到的场景。
- **建议动作**：`补文档`

#### C-2 ADB 37.0.3（2026-11 发布）：与本项目用法基本无关，但内置 adb 版本差距需记录

- **变化内容**（逐条）：
  - 降噪：高频 data-plane 日志（读/写）降为 verbose，避免日志文件过大
  - `adb sync` 支持 `system_dlkm` / `vendor_dlkm` / `odm_dlkm` 分区
  - **`adb install --fastdeploy` 弃用**，改推 `android install`；Fast Deploy 暂以 `--deprecated-fastdeploy` 保留
  - 终端支持 `adb pair --qr` 二维码无线配对
  - Linux / macOS 改用 `libadbusb` 替代旧 USB 后端（`ADB_USB_LEGACY=1` 可回退），修复 M6/macOS 27 上的 server 崩溃
- **来源**：https://developer.android.com/tools/releases/platform-tools
- **对本项目的影响**：
  - `--fastdeploy`：**已核实项目未使用**（全仓检索仅命 `adb.exe` 二进制本身），无影响。
  - **但**：项目内置 `perfara/collector/resources/adb/win/adb.exe` 实测为 **`1.0.41 / 31.0.3`**（2021 年版本），与上游 37.0.3 相差 6 个大版本。`adb sync` 分区、无线配对、新设备识别、新系统上的协议兼容都属于「我们拿不到但上游已修」的能力。
- **建议动作**：`补文档`（把 adb 版本差距作为独立风险项记录，升级需单独评估，见决策项 6）

#### C-3 Android 17 应用内存上限：超限静默杀进程，长时采集会被误记为崩溃

- **变化内容**：官方原文：

  > "Android 17 introduces app memory limits based on the device's total RAM to create a more stable and deterministic environment... These limits focus on memory leaks and other outliers before they trigger system-wide instability resulting in UI stuttering, higher battery drain, and apps being killed."

  超限时进程被终止，退出原因 `REASON_OTHER`、描述含 `MemoryLimiter:AnonSwap`；可用 `am memory-limiter ignore <uid>|none|all`、`manual <pid> <limit>|max|none`、`status` 调试。CDD 8.6 禁止生产构建绕过该限制（`ignore`/`manual` 仅调试用）。
- **来源**：
  - https://developer.android.com/about/versions/17/behavior-changes-all
  - https://source.android.com/docs/core/perf/memory-limiter
- **对本项目的影响**：三条具体后果——
  1. 长时压测中途被杀 → `stop('process_gone')`，报告呈现为「应用崩溃」，归因错误；
  2. 触及 `memory.high`（默认 90%）后内核**先驱逐文件页、再换出匿名页**，应用「被限流但继续运行」——**内存曲线被压平、帧耗时变差**，看起来像「内存很稳 + 莫名卡顿」；
  3. 这两件事恰好同时发生在内存压力场景，最需要正确解释的时候解释不了。
- **建议动作**：`补文档`（写清机制）+ `加断言`（`process_gone` 时补一次 exit-info 归因，见 B-4）

#### C-4 Perfetto：本期无新版

- **变化内容**：无。最新为 v59.1（2026-10-27），11 月无发布。
- **来源**：https://github.com/google/perfetto/releases
- **建议动作**：`无动作`

#### C-5 PresentMon：本期无新版

- **变化内容**：无。最新为 v2.6.0（2026-09-21），11 月无发布。
- **来源**：https://github.com/GameTechDev/PresentMon/releases
- **建议动作**：`无动作`

#### C-6 Android Studio / AGP：11-25 发布 Rabbit 2 Patch 3 与 AGP 9.5.0

- **变化内容**：Android Studio `Rabbit 2 | 2026.2.2 Patch 3`（2026-11-25）、`Android Gradle Plugin 9.5.0`（2026-11-25）、`Stingray 1 | 2026.3.1 Canary 4`（2026-11-26）。
- **来源**：https://developer.android.com/latest-updates
- **对本项目的影响**：仅间接——AGP 9.5.0 是 `<memory-budget>` 多进程预算（B-3）的前置要求；Perfara 自身不是被构建的 Android 应用，不受影响。
- **建议动作**：`无动作`

#### C-7 iOS 侧：本期未检索到 MetricKit / Instruments 更新（**未证实**）

- **变化内容**：未发现 2026-11 的 MetricKit 或 Instruments 更新公告。Apple 官方文档页为 JS 渲染，正文未取到，无法逐字核对 `scrollHitchTimeRatio` 等定义是否变化。
- **来源**：https://developer.apple.com/documentation/metrickit/mxmetricpayload （正文未能抓取，**未证实**）
- **对本项目的影响**：`hitchMsPerSec` 分母是「测量总时长」，而 Apple `scrollHitchTimeRatio` 的分母是「滚动总时长」——**两者不是同一个数**。这条差异历史文档未记录，**需人工核对**后再决定是否补文档。
- **建议动作**：`补文档`（待核实后执行；核实前不改任何东西）

#### C-8 厂商与行业工具：本期未检索到有效更新（**未证实**）

- **变化内容**：Qualcomm Snapdragon Profiler / ARM Streamline / MediaTek 未检索到 2026-11 的工具更新公告；PerfDog 无公开 changelog 页可核对（官网仅见 CLI / MCP / Skills 与 AI 报告分析等能力介绍，无版本号与日期）。中文检索多次失败，**覆盖不完整，标为未证实**。
- **来源**：https://perfdog.wetest.net/ ；https://www.qualcomm.com/snapdragon/news
- **对本项目的影响**：无法确认 PerfDog 是否调整了卡顿口径。若后续确认调整，会直接影响 A-6 的推导链。
- **建议动作**：`无动作`（下期补检）

---

## 4. 待人工决策清单（按影响面排序）

| # | 决策项 | 影响面 | 建议动作 | 涉及代码 / 文档 |
|---|---|---|---|---|
| 1 | **内存口径是否改为「匿名 RSS + swap」**（官方 Vitals 同源）。可选三档：①仅补文档说明 PSS 不含 swap；②并列展示 `RssAnon + VmSwap` 作为参考列；③把主口径换掉 | 全部内存结论；与 Google Play Vitals 数字能否对上 | ②→`需升 SCHEMA_VERSION`；①→`补文档` | `metric-schema.js`（`mem.totalPss`）、`adb.js:1075-1105`（`parseMemLite`）、报告内存段 |
| 2 | **是否纳入 `am memory-limiter status` 与 cgroup `memory.current`** | 内存上限归因、内存曲线「顶住」的解释力 | `需升 SCHEMA_VERSION` | 新增指标定义 + `adb.js` 采集 + `collector.js` payload |
| 3 | **是否加「P99/P50 ≥ 3.5 → 疑似泄漏」提示** | 内存解读段；零新增采集（用现有 P50/P99） | `加断言` | 报告内存解读逻辑 |
| 4 | **`process_gone` 是否补 exit-info 归因**（区分 `MemoryLimiter:AnonSwap` / 崩溃 / 掉线） | 所有长时采集的结论可信度 | `加断言` | `collector.js:688-704` |
| 5 | **报告是否提示「Android 17 帧基线漂移」** | jank 族跨系统版本对比 | `补文档` | 报告口径脚注；`adb.js:378`（已有 `info.system`） |
| 6 | **内置 adb 31.0.3 是否升级到 37.x** | 新设备/新系统兼容性；`adb sync`、无线配对 | `补文档`（先评估再动） | `perfara/collector/resources/adb/win/adb.exe` |
| 7 | **是否采纳 simpleperf `--app` 做多进程 CPU 聚合** | `cpu.procCpu` 对多进程应用的低估 | `补文档`（先用一手来源核实） | `adb.js` 进程 CPU 采集 |
| 8 | **PC 端是否新增 flip dropped 指标** | PC 卡顿与 Android jank 的对应 | `补文档` → 采纳时 `需升 SCHEMA_VERSION` | `metric-schema.js` 的 `pc.*` 五项 |
| 9 | **`hitchMsPerSec` 与 Apple `scrollHitchTimeRatio` 分母是否一致** | iOS 侧卡顿结论 | `补文档`（先核实） | `adb.js` `frameStatsFromBuckets`、iOS 采集 |

> 决策 1 与 2 互斥度较高：若采 B-2 的 cgroup 方案，A-1 的口径差可一次性解决，不必再单独加 `RssAnon + VmSwap` 派生列。

---

## 5. 来源清单

| # | 结论 | 来源 | 类型 |
|---|---|---|---|
| 1 | PSS/RSS/USS 不含 zRAM swap；Vitals = 匿名 RSS + swap | https://developer.android.com/topic/performance/memory/metrics | 一手（2026-11-18 更新） |
| 2 | Vitals 内存指标定义 + P99/P50 ≥ 3.5 泄漏判据 | https://developer.android.com/google/play/vitals/memory-usage | 一手 |
| 3 | MemoryLimiter：cgroup v2、90%/100% 分档、`am memory-limiter` 用法 | https://source.android.com/docs/core/perf/memory-limiter | 一手 |
| 4 | 应用内存上限、`MemoryLimiter:AnonSwap`、`am memory-limiter` 调试命令 | https://developer.android.com/about/versions/17/behavior-changes-all | 一手 |
| 5 | 无锁 MessageQueue（target 37）、Widget 位图内存上限 | https://developer.android.com/about/versions/17/behavior-changes-17 | 一手 |
| 6 | ProfilingManager 四个新触发器、端侧异常检测 | https://developer.android.com/about/versions/17/features | 一手（2026-11-04 更新） |
| 7 | Beta 版本时间线、分代 GC | https://developer.android.com/about/versions/17/release-notes | 一手 |
| 8 | 应用内存预算 API 37.2、cgroup adb 取数方式 | https://developer.android.com/topic/performance/memory/app-memory-budgets | 一手 |
| 9 | ADB 37.0.3（2026-11）变更逐条 | https://developer.android.com/tools/releases/platform-tools | 一手 |
| 10 | 帧时间分类 16ms / 700ms / 5s 未变 | https://developer.android.com/topic/performance/vitals/render | 一手 |
| 11 | Play 2027-08 起强制 target API 37；自适应质量无性能阈值 | https://developer.android.com/blog/posts/google-play-adaptive-quality-standards | 一手（2026-11-18） |
| 12 | Android Studio Rabbit 2 Patch 3 / AGP 9.5.0（2026-11-25） | https://developer.android.com/latest-updates | 一手 |
| 13 | Perfetto v59.1（2026-10-27）`linux.smaps`；11 月无新版 | https://github.com/google/perfetto/releases/tag/v59.1 | 一手 |
| 14 | PresentMon v2.6.0（2026-09-21）PSO / flip dropped；11 月无新版 | https://github.com/GameTechDev/PresentMon/releases/tag/v2.6.0 | 一手 |
| 15 | simpleperf `--app` / `--background` / ARM SPE；SurfaceFlinger 无锁结构 | https://zhuanlan.zhihu.com/p/2032037265225028827 | **二手（待核实）** |
| 16 | PerfDog 仍未公布 SmallJank/TinyJank 数值 | https://perfdog.qq.com/article_detail?id=10089 | 一手（沿用 11-14 调研核对） |

---

## 6. 本期未能核实 / 覆盖缺口（如实记录）

1. **cs.android.com 的源码级 diff 未做**：SurfaceFlinger `--timestats`、`dumpsys gfxinfo` 的实现变化属于「按月看提交」的工作，本期只能通过发布说明与二手整理间接判断（B-5 已标注待核实），未逐条核对 AOSP 提交。
2. **Apple 侧文档正文未取到**：`MXMetricPayload` / `MXAnimationMetric` 为 JS 渲染页，`scrollHitchTimeRatio` 定义未能逐字核对（C-7 已标未证实）。
3. **PerfDog / 厂商工具无公开 changelog**：无法证明「未调整口径」，只能记为「未检索到」（C-8）。
4. **中文检索在 11-30 多次失败**（搜索引擎返回错误），中文源覆盖不完整，下期需补。
