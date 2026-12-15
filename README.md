# Perfara

> 维护者和协作者先看：[当前状态](docs/PROJECT_STATUS.md) · [开发入口](docs/DEVELOPMENT.md) · [测试策略](docs/TESTING.md) · [发布流程](docs/RELEASE.md)

![Platform](https://img.shields.io/badge/platform-Android%20%7C%20iOS%20%7C%20Windows-blue)
![Offline](https://img.shields.io/badge/offline-100%25%20local-success)
![Release](https://img.shields.io/github/v/release/45944831/perfara)
![CI](https://github.com/45944831/perfara/actions/workflows/ci.yml/badge.svg)

**完全离线的移动端 / PC 端性能测试工具**，对标 PerfDog，并补充 iOS 渲染管线专项数据。

采集全程走本地 USB（或局域网 adb）直连设备，报告在本地看板与单文件 HTML 中查看——
**不登录账号、不上传数据、不依赖任何云服务**，装好即用，断网也能跑。

> **当前版本 v2.4（2026-12-15）**：四平台会话状态收敛到 `platform-registry`、大模块按职责拆分
> （adb / main / weaknet-page / backend parsers）、弱网引擎同步 v1.1.30、修复打包应用启动崩溃（TDZ）
> 与低谷截图黑屏过滤；测试体系补强（设备样本回放 / L3 口径复核 / 打包态 asar 接线 / 并发压力）；
> 离线 / 深度 / API / 真机全量回归全绿。

[下载最新版](https://github.com/45944831/perfara/releases/latest) ·
[操作手册](docs/操作手册-采集与报告.md) ·
[更新日志](docs/更新日志.md) ·
[文档索引](docs/README.md)

---

## 快速开始

1. 到 [Releases](https://github.com/45944831/perfara/releases) 下载最新便携版
   （当前 `Perfara_v2.4.zip`，约 270 MB；**exe 与 zip 不入库**，只在这里分发）
2. 解压到任意目录（路径不要含特殊字符），双击 **`Perfara.exe`**
3. 启动器自动拉起本地看板（`127.0.0.1:8000`）与采集客户端
4. 手机开启 USB 调试 → 客户端选设备、选应用 → 点「开始」

无需安装 Python / Node，卸载直接删目录。三步采集、常见问题见下文。

---

## 功能一览

| 模块 | 能力 |
| --- | --- |
| **Android 采集** | USB 直连或无线 adb，Android 6.0+；应用列表走 `pm list packages -3`，**不在手机上装任何 APK**；下拉框显示桌面应用名（解析 APK 的 `AndroidManifest.xml` + `resources.arsc`） |
| **iOS 采集** | 真机 FPS / CPU / 内存 / 磁盘 I/O / 进程事件 / 进程信息（6 组）；**不采集网络、电量、温度**——`sysmon` 不提供这三类实时数据，MetricKit 是天级聚合、模拟器不可用，不能当实时源。便携版自带 `ios.exe` + Python + `pymobiledevice3`，无需自行安装 |
| **iOS GPU 专项** | 渲染管线细分：GPU 占用、带宽、纹理、着色器、缓存、ALU 等 |
| **PC 采集** | 按进程采集本机 CPU / 内存 / GPU / 磁盘 / 线程 |
| **帧率与流畅度** | FPS / Jank 分级、帧率达成度、满帧占比、均帧、1%Low、Drop、稳帧范围、Stutter 等 PerfDog 口径指标；另附跨刷新率可比的帧耗时 P50/P90/P95/P99、卡顿帧占比、Hitch（ms/s）、超帧时限 P99；目标帧率由 P95 自动吸附 30–165 Hz，并以设备面板物理能力（`supportedModes`）为硬上界，60Hz 屏不会再被 framework vote 误报成 120Hz |
| **卡顿归因（v1.9）** | 卡顿按真实成因分类（AppDeadlineMissed / BufferStuffing / SF 调度等），来自 SurfaceFlinger timestats 图层 payload（零额外 adb）或 framestats FLAGS 位掩码兜底；按「类别 × 帧数」展示，成因可重叠、不按占比相加 |
| **会话级指标（v1.9）** | 冷启动耗时（`am start -W` 的 TotalTime/WaitTime）、本轮 ANR / 崩溃次数（采集前后差集，只算应用自身进程）；进程已在后台仅切前台时不产冷启动指标 |
| **系统指标** | CPU（系统 / 进程 / 核心频率 / 限频）、内存分项、网络上下行、GPU 使用率与温度、机身温度、电池、磁盘 I/O、上下文切换、线程数；温度按 AOSP `mType` 强制枚举跨品牌统一归类，外壳 / 结温副标题稳定有值（不再空白） |
| **弱网测试** | 随包内置 WeakNet 引擎（v1.1.30）：17 个内置场景 + 出厂 5 支自定义场景 + 17 项自定义参数 + 弱网组合；可限本机、USB 接管手机或同 Wi-Fi 手机 |
| **报告与看板** | 单文件离线 HTML（echarts 6.1.0 与数据全内联）、报告库、最多 6 份对比、框选区间重算、指标口径内置；报告自动解读给出「综合性能指数（参考）」与小样本可信度分层，缺测维度不出指数 |
| **安全与可追溯（v2.2 / v2.3）** | 发布包随附 `BUILD_MANIFEST.json` + `SBOM.json`；两段式发布闸门拦截敏感信息、旧版依赖与未打补丁的 SPA 产物；分享令牌改恒定时间比较，报告图表依赖从 echarts 5.5.0 / 6.0.0 升到 6.1.0（GHSA-fgmj-fm8m-jvvx），升级前后逐像素视觉差异 0.46% |
| **停止即出 Excel** | 采集结束自动在 `history/` 生成与报告同 id 的 `.xlsx`（与 `history/<id>.js` 同名，一一对应）：汇总 + 每个性能组独立标签页 + 标记区间统计 + 原始采样；报告库卡片可直接用 Excel 打开；零依赖生成，表头冻结可筛选，未测值留空 |

> **进程 CPU 口径**：与 PerfDog / 任务管理器一致，为「占**单核**百分比」——单核跑满 100%，多线程应用可超过 100%
> （上限 N×100%）。`v1.0` 及更早的报告是按整机百分比算的，两者不可直接对比。

### 帧率指标说明

除基础 FPS / Jank 外，还提供**帧率达成度**（平均 FPS ÷ 目标帧率，均值口径）、**满帧占比**
（达到目标帧率的采样点占比，样本口径）、均帧 Avg(FTime)、帧耗时标准差 / 方差、低帧占比、
1%Low、Drop、稳帧范围、Stutter、Jank/BigJank/SmallJank/TinyJank（每 10 分钟归一化）。
两个「达成」类指标经常差很多（例：达成度 70.5% 而满帧占比 3.4%），因为一个是均值、一个是逐点计数，看哪个取决于你要回答「整体够不够流畅」还是「有多少时间真的满帧」。

**加载阶段自动排除**：冷启动、换场景、读关卡时连续几秒掉到个位数的帧率，会被判定为加载段并剔除
（连续 ≥3 点低于目标帧率 50%，且 5 秒内回到 80% 以上）；持续低帧不剔除，剔除超 40% 整段作废；
曲线用琥珀色底纹标出排除区间，统计表保留 `FPS(全程)` 行对照。

**目标帧率的来源**：优先按帧耗时 P95 在 30–165 Hz 内吸附，再用设备面板物理能力
（`Display.getSupportedModes()` 最大 fps）作硬上界；framework 的峰值刷新率 vote 是范围值、不是面板
能力，仅作参考。这样 60Hz 面板机不会被误判成 120Hz 而导致帧率达成度虚低（口径版本 8 修复）。
跨版本对比历史报告前先看报告里的 `schemaVersion`。

### 弱网测试

- 采集窗口里点 `≈ 弱网测试` 打开覆盖式二级页面，引擎无窗口随包启动，返回采集不停限速
- 17 个内置场景（常规 / 弱网 / 极端）+ 17 项参数（延迟、抖动、带宽、上下行丢包、乱序率、丢包突发、断连、卡顿、黑洞、拒连、DNS 故障等）
- 场景区末尾另有一组**自定义场景**（引擎出厂带 5 支：地铁刷视频卡顿 / 秒杀抢购拥塞 / 视频通话卡顿 / 超低速 100K / 极限丢包闪断），点一下即切换
- **弱网组合**：多段场景按顺序排时间线（最多 5 段、可循环），与 WeakNet 图形界面共用同一份配置；组合名最多 10 个字（与引擎 `name_max` 一致，按字符数算，emoji 也算 1 个）
- 三种接管：本机系统代理、手机 USB 直连（`adb reverse` + 写手机代理，手机不装 App）、同 Wi-Fi 手机
- `■ 停止弱网` 结束引擎并解除代理；`⏸ 暂停` 保留引擎热备；退出程序先收限速与代理再结束引擎
- 报告自动带「弱网总结分析」：弱网时长占比、场景 / 时段 / 接管范围、弱网段 vs 直连段六项对比与风险建议

---

## 界面预览

> 截图取自本项目真实运行界面，未做美化替换。采集窗口与看板顶部各有一行小字署名：
> 本项目基于 [charmingLitteDeveloper/perfara](https://github.com/charmingLitteDeveloper/perfara) 二次开发。

**本地看板**：按日期、项目筛选记录，列表给出 FPS / CPU / 内存均值与场景标记

![本地看板](docs/screenshots/dashboard.png)

**测试详情**：「整体统计」给出均值 / 峰值 / P98，各指标分卡展示

![测试详情](docs/screenshots/test-detail.png)

**报告页**：关键指标卡 + 自动解读（综合性能指数（参考）+ 小样本可信度分层、帧率达成度缺口、卡顿归因、会话级指标、风险与优化提示）

![报告页](docs/screenshots/report.png)

**弱网二级页面**：采集窗口内调场景与参数，状态条给代理地址、连接数与上下行

![弱网二级页面](docs/screenshots/weaknet-page.png)

更多截图见 [`docs/screenshots/`](docs/screenshots)。

---

## 离线是怎么做到的

| 环节 | 实现方式 |
| --- | --- |
| 采集 | `adb shell` / iOS 工具链直连，读 `dumpsys`、`/proc`、`SurfaceFlinger --timestats`、`gfxinfo framestats` |
| 看板服务 | FastAPI 只监听 `127.0.0.1:8000` |
| 数据存储 | 本地 SQLite 与 JSON，随包携带、可整包拷走 |
| 报告 | 单文件 HTML，echarts 与数据全部内联，微信 / 邮件直接转发 |
| 授权 | 无激活码、无联网校验、无试用时长限制 |
| 依赖 | 内置 Electron、Python、adb、iOS 工具链 |

> 一句话：拔掉网线，功能一个都不少。

---

## 构建与测试

改了采集器源码必须重跑 `tools/build_app.py` 重建 `app.asar`；改了 `backend/` 或 `frontend/dist`
必须重打 `perfara/dist/PerfaraServer.exe`，否则发布包会落后于源码。

```bash
# 1) 重建 app.asar（node_modules 按运行期白名单瘦身）
python tools/build_app.py

# 2) 重打便携版启动器（产物 build/portable-dist/Perfara.exe）
python -m PyInstaller --onefile --noconsole --name Perfara \
  --icon "$PWD/_client_src/app/icon/perfara.ico" \
  --distpath build/portable-dist --workpath build/portable-work \
  --specpath build/portable-spec --noconfirm tools/launcher_portable.py

# 3) 重打后台服务（产物 perfara/dist/PerfaraServer.exe）
cd perfara && ../tools/.venv/Scripts/python.exe -m PyInstaller perfara_server.spec --noconfirm
cd ..

# 4) 回归：批次按真实退出码汇总，任一套红即 exit 1
bash perfara/tests/run_deep_batch.sh
bash perfara/tests/run_offline_batch.sh
bash perfara/tests/run_realdevice_batch.sh   # 真机全量，需 adb 连接

# 5) 生成完整发布包：内部自动跑打包前闸门（9 项静态守卫 + 依赖审计/SBOM + BUILD_MANIFEST）
#    新版本追加 --app-version=next 自动递增并同步源码/后端/包内版本
python tools/make_release_zip.py full perfara release/Perfara_vX.Y.zip --app-version=next

# 6) 打包后闸门：脱敏扫描（含 app.asar 全量）+ 清单入包校验
python tools/release_gate.py --post release/Perfara_vX.Y.zip
```

打包前闸门也可单独预检：`python tools/release_gate.py --pre perfara`；
不跑打包脚本时用它生成 `BUILD_MANIFEST.json` / `SBOM.json`。任一项 FAIL 都不要发版。
工具清单、测试用例说明见 [`docs/README.md`](docs/README.md) 与 [`docs/`](docs)，当前目录结构：

| 目录 | 说明 |
| --- | --- |
| `_client_src/app/` | Electron 采集客户端源码（`main.js` / `renderer/` / `src/`） |
| `perfara/backend/` | 看板服务端 API（FastAPI + SQLite） |
| `perfara/frontend/` | Web 看板前端与 SPA 后处理脚本 |
| `perfara/collector/resources/reports/` | 报告模板（`perf.html` / `library.html`） |
| `perfara/tests/` | 回归测试脚本（代码资产，禁止清理） |
| `tools/` | 构建、打包、审计脚本 |
| `docs/` | 操作手册、测试报告、截图、更新日志 |

---

## 常见问题

**Q：检测不到设备？**
A：确认 USB 调试已开启并授权；Windows 检查设备管理器里的 ADB 驱动；无线调试需同网段。
若用了 Escrcpy 等自带 adb 的工具，可能抢占 5037 端口，用 `netstat -ano | findstr 5037` 确认归属。

**Q：报告里帧率达成度、满帧占比、均帧、低帧占比是空的？**
A：这组指标依赖目标帧率（由帧率 P95 推出）。采集期间应用没渲染（后台 / 锁屏 / 被切走）时
FPS 全为空，整族指标无从计算；报告会显式提示，客户端也会弹提示条。

**Q：iOS 采集需要什么？**
A：工具链已内置；Windows 建议安装 Apple 驱动（iTunes 或「Apple 设备」）让手机被识别，
首次连接在手机上点「信任此电脑」。iOS 17+ 走本机隧道，客户端自动建立。

**Q：仓库里为什么没有 exe？**
A：运行时体积远超 GitHub 单文件限制，通过 `.gitignore` 排除，完整可执行文件只以 Release 资产分发；
仓库已停用 Git LFS，clone 约 8 MB。

**Q：采集数据会上传到哪？**
A：不离开本机。服务只监听回环地址，数据存本地 SQLite，报告是本地 HTML。

---

## 版本号规则

自 `v1.0` 起改用**序列式版本号**，方便维护、不再和日期绑定：

```
1.0 → 1.1 → … → 1.9 → 1.10 → 2.0 → 2.1 → … → 2.10 → 3.0 → …
```

- 格式为 `主版本.次版本`；次版本从 `0` 到 `10`，用满后主版本进 1、次版本归 0（`1.10` 的下一版是 `2.0`）。
- Release tag 与界面标题栏都用 `v` + 版本号，例如 `v1.10`；程序启动时静默检查一次，有新版时顶栏出现可点击的「新版本」，**不弹窗**。
- 发版时不要手改版本号：
  - **首个序列版本 `v1.0`**：`python tools/make_release_zip.py full <源目录> <输出.zip>`（不传参，沿用源码常量 `1.0`）。
  - **之后每次发新版**：追加 `--app-version=next`，脚本按规则递增、写 `collector/resources/version.txt`、回写源码常量 `APP_VERSION`，并打印本次应使用的 tag。
  - **补发/重打某个已发布版本**：`--app-version=1.3` 显式指定（只写包内版本标识，不改源码）。
  - 日期式版本号（`2026.11.02` / `20261102`）已停用，脚本会直接拒绝。
- **历史 Release（`v2026.*` / `2026xxxx`）是日期式旧编号，保留不改名**。客户端只识别序列式 tag，旧 tag 一律忽略，避免把历史包误报成「新版本」。
- ⚠️ 旧日期式客户端的版本比较逻辑认不出序列式 tag（会判成"更旧"），因此装了历史版本的用户需要手动去 Releases 下载一次 `v1.0`；之后即可正常收到新版提示。

## 版本历史

> 下表按时间倒序列出已发布版本；`v1.0` 起为序列式编号，更早为日期式编号，规则见上节。
> `v1.10` 一并收录此前「已打包未发布」的 `v1.9 + v1.10`，口径版本从 7 升到 9；
> `v2.0` 收录 `v1.10` 之后累积的展示与采集优化，口径版本不变（仍为 9）；
> `v2.1` ~ `v2.4` 均为展示 / 安全 / 工程加固，口径版本仍为 9。

| 版本 | 内容 |
| --- | --- |
| `v2.4` | 四平台会话状态收敛（M-1 `platform-registry`，代际号保护迟到回调）、按职责拆分大模块（adb 5 / main 2 / weaknet-page 2 / backend parsers 3）、弱网引擎 v1.1.30、修复打包应用启动崩溃（TDZ）与低谷截图黑屏过滤；测试体系补强：设备原始样本回放（L1）、L3 均帧口径复核与断言修复、打包态 asar 接线验证、四平台并发压力测试；离线 / 深度 / API / 真机全量回归全绿 |
| `v2.3` | 审计遗留项收口（口径不变）：echarts 三处生效点全部升到 6.1.0 修 XSS（GHSA-fgmj-fm8m-jvvx），其中 SPA 主 bundle 用产物补丁修，不改采集口径；dark 主题与 FPS 配色回归后逐像素差异 0.46%；P3 四项低危加固（分享令牌恒定时间比较、列表计数表达式索引、para1/para2 长度上限、上传上限环境变量健壮解析）；修 asar 把 devDependencies 打进包与干净 checkout 缺报告资源两个打包缺陷；新增第 9 道发布闸门（SPA 产物安全）；真机全量 18 套 `exit=0`（弱网手机接管按设备能力 SKIP） |
| `v2.2` | 全项目缺口修复：两段式发布闸门（打包前静态守卫 + 打包后脱敏/清单校验）、版本口径三处一致、局域网 token 鉴权、崩溃日志、数据保留工具、ruff 基线；弱网引擎 v1.1.22 同步；CI 换行符误报修复 |
| `v2.1` | 报告页数据可读性与可信度重构（口径版本不变）：`达帧率`→`帧率达成度`、`FPS≥目标`→`满帧占比`，均值口径与样本口径不再混淆；同一指标跨位置统一精度（修掉同一 Drop 在表格与解读出现 651.2 / 654.5 两个值）；统计表按 `CPU / 帧率 / 卡顿 / 内存 / 网络 / GPU·温度` 分组，并按窗口宽度自动切 2~3 栏、单值行显示 `—`、默认折叠、表下给口径脚注（哪些已剔加载段、Jank 单位、卡顿两个数据源不可直接比较）；图表侧 TinyJank 默认灰显、全 0 与单点图自动折叠、低谷标记改序号圆点并标「目标 X，偏离 Y%」、x 轴末标签不再截断；弱网区块 Jank 折算改用有效时长并连同加载段一并剔除（原来只剔 FPS）、表下补样本拍数与口径；新增顶栏目录跳转与采集开销提示；Excel 与报告同 id 归档、分享包内联 Excel（12 MB 上限）且设备 ID 脱敏 |
| `v2.0` | 采集参数与报告解读优化（口径版本不变）：GPU 忙碌度通道在无可读节点的设备上连续无值后自动降频探测（探到值立即恢复全速），减少无效 adb 命令；内存 full 读取加超时熔断、超时沿用缓存并标 lite，抑制采样长尾；低谷截图改分段配额（每约 10 分钟最多 12 张、全局 60），长采集后段不再因前段用光额度而无截图证据；报告新增「时段趋势」解读，自动点出前后半帧率显著劣化（降幅≥20% 且≥5fps）并同步进风险提示；FPS 实时曲线无帧点不再断线（展示层贴地 0 + tooltip 标「无帧」，统计口径不变） |
| `v1.10` | 口径版本 7 → 8 → 9。D-21：以面板 `supportedModes` 为硬上界，修复 60Hz 面板机被 framework vote 误报成 120Hz；跨品牌温度改按 AOSP `mType` 强制枚举归类、厂商名兜底，外壳/结温副标题不再空白，排除 BCL 非温度虚拟量。另修报告页深色配色、采集顶栏窄屏换行、Perfetto trace 查看说明、BigJank 次/分与可信度分层 |
| `v1.9` | 帧归因改真实来源（删掉一条永远为空的假链路）：timestats 图层 Jank payload 优先、framestats FLAGS 位掩码兜底；新增冷启动耗时、本轮 ANR/崩溃、卡顿归因分布；修 framestats 多区块只读第一段；`!` 指标说明三副本同步并补 11 个新指标；内置弱网引擎 1.1.17 → 1.1.19。累积内容已并入 `v1.10` 发布 |
| `v1.8` | 旁路取证片段改存到报告目录（`resources/reports/traces/`），报告与取证一处管理、不再占 C 盘；堵住打包白名单的嵌套目录缝隙。口径未变 |
| `v1.7` | 口径版本 6 → 7：修复刷新率取错字段（120Hz 面板报成 90）与 `data.js` 缺加载段；非标档位吸附加上界。跨版本对比历史报告前先看 `schemaVersion` |
| `v1.2` | 采集结束自动导出 Excel（每类指标一页，含汇总/标记区间/原始采样）；低谷截图改为「从正常帧率跌落才截」，修复不操作/加载时误判；打包排除开发态报告与 xlsx；修复真机测试脚手架 5 处 |
| `v1.1` | 采集源审计：合并 5 处重复采集（一个周期 shell 命令 10 → 5）、进程 CPU 改单核口径、内存分项统一 App Summary、网络补 `clat*` / `v4-*` |
| `v1.0` | 指标顺序可调、新版本提示、序列式版本号、前台应用自动选中、弱网自定义场景、退出清理 adb |
| `v2026.11.02`（r18） | 弱网停止即结束引擎，修掉四条进程残留路径 |
| `v2026.10.30`（r17） | 真机 USB 接管验收；弱网残留收口、启停合并、引擎加固 |
| `v2026.10.29` | 弱网组合、弱网二级页面、报告「弱网总结分析」 |
| `v2026.10.28` | 深度测试修复轮（D1–D18、N1–N9） |
| `v2026.10.27` | 修复种子数据库泄漏（严重） |

完整变更明细与逐版本修复清单见 [**docs/更新日志.md**](docs/更新日志.md)。

> 早期发布（`v2026.10.23` 及更早）的资产已全部下架：最早的三个包内含未脱敏示例数据
> （真实设备序列号、机型、应用包名），`v2026.10.23` / `.1` 则把开发库编进了 `PerfaraServer.exe`。
> 自 `v2026.10.27` 起，随包种子库改为脱敏版，且缺文件时直接中止打包；
> 每次发布前必须跑完上文的**两段式发布闸门**（打包前自动执行 + 打包后 `--post`），任一项 FAIL 都不发版。

---

## 文档索引

| 文档 | 用途 |
| --- | --- |
| [`docs/README.md`](docs/README.md) | 全部文档的总索引，区分「当前有效」与「历史存档」 |
| [`docs/操作手册-采集与报告.md`](docs/操作手册-采集与报告.md) | 采集 → 报告 → 导出的完整操作说明 |
| [`docs/更新日志.md`](docs/更新日志.md) | 逐版本变更明细与修复清单 |
| [`docs/项目审计_20261202.md`](docs/项目审计_20261202.md) | v2.3 收口后的审计结论（P0 / P1 / P2 / P3 全 0） |
| [`docs/测试方案落地报告_20261130.md`](docs/测试方案落地报告_20261130.md) · [`docs/测试覆盖率与变异测试说明_20261130.md`](docs/测试覆盖率与变异测试说明_20261130.md) | 测试方案、CI 覆盖边界与覆盖率口径 |
| [`docs/UAT_验收清单_20261130.md`](docs/UAT_验收清单_20261130.md) | 发版前人工验收清单 |

> `docs/` 下带日期的报告是当时的实测存档，指标名与阈值可能已过时（例如「达帧率」在 v2.1 已改名
> 「帧率达成度」），追溯时请以更新日志和总索引为准。

---

## 说明

- 本工具只读取系统公开的性能计数器，不采集应用内业务数据、不抓包、不读取用户文件。
- 请仅对自己有权测试的设备与应用使用。
- 报告模板在仓库内，修改后即时生效，无需重新打包。
- 采集产生的历史数据（`reports/history/`、`perfara/data/`）属本地数据，不入库。
