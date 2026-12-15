#!/bin/bash
# 批量运行深度测试套件（perfara/tests/deep/）。
#
# 退出码是这个脚本过去最大的坑：`"$PY" … | tail -25` 之后 `echo "[exit=$?]"` 读到的
# 是 tail 的状态，tail 永远成功，于是所有套件都打印 exit=0，「deep 全绿」并不成立。
# 现在统一开 pipefail、用 rc 变量接住真实退出码，末尾汇总并以非零码收尾。
_HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$_HERE/env.sh"          # S-09：项目根 / NODE / PY 统一在此解析（原来三套脚本各写一份）
set -o pipefail
PY="$PY_VENV"              # 深度测试要 sqlalchemy/uvicorn，用项目内 venv
OUT=perfara/tests/_run_out
mkdir -p "$OUT"

SUMMARY=()
FAIL_NAMES=()

# 用例过滤（S-09：实现在 env.sh，与 run_offline_batch.sh 共用）：
#   bash run_deep_batch.sh weaknet_report xlsx_export   # 只跑点名的
# 无参数 = 全跑（CI 走这条）。未点名的不启动进程；点名不存在的以 unknown-case 失败。
SELECTED=("$@")
RAN=()

# 动态端口：每次调用各拿一个空闲端口，避免「放最后避免相互占端口」的顺序依赖。
pick_port() {
  "$PY" -c "import socket;s=socket.socket();s.bind(('127.0.0.1',0));print(s.getsockname()[1]);s.close()"
}

report() {
  local name="$1" rc="$2"
  SUMMARY+=("$(printf '%-24s exit=%s' "$name" "$rc")")
  if [ "$rc" -ne 0 ]; then FAIL_NAMES+=("$name"); fi
}

run_node() {
  local name="$1"; shift
  _skip_if_unselected "$name" && return 0
  echo "============================================================"
  echo ">>> [$name]"
  echo "============================================================"
  local rc=0
  ( cd perfara/tests/deep && PERFARA_TEST_PORT="$(pick_port)" "$NODE" "$@" 2>&1 | tail -30 ) || rc=$?
  echo "    [exit=$rc]"
  report "$name" "$rc"
  sleep 1
}

run_py() {
  local name="$1"; shift
  _skip_if_unselected "$name" && return 0
  echo "============================================================"
  echo ">>> [$name]"
  echo "============================================================"
  local rc=0
  PERFARA_TEST_PORT="$(pick_port)" "$PY" "$@" 2>&1 | tail -30 || rc=$?
  echo "    [exit=$rc]"
  report "$name" "$rc"
  sleep 1
}

run_py   "version_scheme"       perfara/tests/deep/version_scheme_py_test.py
# 离线依赖审计与 SBOM：lock/区间一致、许可证白名单、包完整性
run_py   "dependency_audit"     tools/dependency_audit.py
run_py   "launcher_process"     perfara/tests/deep/launcher_process_test.py
run_py   "launcher_port"        perfara/tests/deep/launcher_port_test.py
# 祖先进程存活守卫：杀掉「启动器」层、留住「bootloader」层，带守卫的服务进程必须自行退出
# （PerfaraServer.exe 残留的根治项，见 docs/更新日志.md）
run_py   "launcher_parent_watch" perfara/tests/deep/launcher_parent_watch_test.py
run_py   "loading_algo"         perfara/tests/deep/loading_algo_consistency.py
# 空 catch 预算棘轮（S-05）：203 处是 2026-11-14 的实测基线，只许减不许增。
# 新增空 catch 必须显式改预算，让「这里吞了个错误」出现在 review 里。
run_py   "empty_catch_budget"   perfara/tests/deep/empty_catch_budget_test.py
# 发布包报告目录白名单（S-04）：直接调 pruned() 验「该留的留、该剔的剔」，
# 不只 grep 常量名——黑名单改白名单这类方向性改动，只有行为测试才拦得住回归。
run_py   "package_whitelist"    perfara/tests/deep/package_whitelist_test.py
run_node "report_edge"          ../deep/report_edge_test.js
run_py   "upload_edge"          perfara/tests/deep/upload_edge_test.py
run_node "compare_lanes"        ../deep/compare_lanes_test.js
run_node "trough_shots"         ../deep/trough_shots_test.js
run_node "trough_shots_ui"      ../deep/trough_shots_ui_test.js
# P2b 采集参数优化：低谷截图分段配额（每 600 拍最多 12 张，避免前段用光额度）
run_node "trough_seg_quota"     ../trough_segment_quota_test.js
# 主界面每张参数卡的「!」口径说明：说明条目 ↔ 卡片一一对应、展开/切换/收起、不出视口、不撑高卡片
run_node "metric_help_ui"       ../deep/metric_help_ui_test.js
# 采集顶栏布局：窄窗口下设备/应用保持同行（2026-11-17「采集时换行」截图 bug）
run_node "topbar_layout"        ../deep/topbar_layout_test.js
# FPS 实时曲线无帧点连续显示（2026-11-18「曲线断开」截图）：展示层贴地 0，
# 统计口径仍跳过 null；tooltip 标注「无帧」，防止断线观感与实测 0 误读。
run_node "fps_curve_cont"       ../fps_curve_continuity_test.js
# 报告解读优化：时段趋势识别前后半帧率劣化（分项+风险同步，防均值掩盖后段拐点）
run_node "report_phase_trend"   ../report_phase_trend_test.js
# 温度传感器跨品牌统一解析（2026-11-17）：mType 强制枚举 + mName 别名兜底，
# 锁定 Samsung/联发科/国产 ROM 取证样本，防止「外壳 -- · 结温 --」回归。
run_node "thermal_vendor_names" ../deep/thermal_vendor_names_test.js
# 采集结束自动生成 Excel：分组标签页 / 标记区间 / 空值语义 / OOXML 结构（Python zipfile 独立复核）
run_node "xlsx_export"          ../deep/xlsx_export_test.js
# 批次 1.3/1.6/2.1：口径版本守卫、Perfetto 旁路取证核心模块
run_node "schema_version"       ../deep/schema_version_test.js
run_node "trace_capture"        ../deep/trace_capture_test.js
# 会话级指标（冷启动 / 帧归因 / ANR·崩溃）：真机样本驱动的纯解析 + 接线静态守卫
run_node "session_metrics"      ../deep/session_metrics_test.js
# 刷新率跟随设备守卫（D-19/D-21 防复发）：同一套解析链路对 60/90/120/144Hz 设备必须给出不同值，
# 锁死「刷新率来自设备、不是写死的固定常量」。真机那例用 --realdevice 单独跑，不进离线批次。
run_node "refresh_follows_dev"  ../refresh_rate_follows_device_test.js
run_node "direct_shell"        ../deep/direct_shell_test.js
# 弱网总结分析：段状态机 + 接线静态检查；再用合成 data.weaknet 渲染报告页核对数值
run_node "weaknet_report"       ../deep/weaknet_report_test.js
run_node "weaknet_report_ui"    ../deep/weaknet_report_ui_test.js
# 弱网二级界面：host 用真引擎（需 PERFARA_WEAKNET_SRC 指向 WeakNet 源码，未设则只跑接线检查）；
# 页面用 Playwright + 假 perfAPI，不依赖 Electron
run_node "weaknet_host"         ../deep/weaknet_host_test.js
run_node "weaknet_page_ui"      ../deep/weaknet_page_ui_test.js
# 手机 USB 接管：adb reverse + 写手机系统代理，用假 runner 跑成功/被拒/回滚各分支
run_node "phone_proxy"          ../deep/phone_proxy_test.js
# 系统代理残留：开启前快照、崩溃后还原（内存注册表替身，不碰本机设置）
run_node "sysproxy_residue"     ../deep/sysproxy_residue_test.js
# 应用桌面名：合成 AXML/ARSC 验证解析与缓存重试；界面用假 perfAPI 验证渐进更新与排序
run_node "app_labels"           ../deep/app_labels_test.js
run_node "app_labels_ui"        ../deep/app_labels_ui_test.js
run_node "pc_launch_injection"  ../deep/pc_launch_injection_test.js
# 种子库体检：默认模式会真跑 exe（慢），批量里只查仓库内的种子库；
# exe 内嵌种子库由 tools/scan_seed_db.py 作为发布门禁单独把关。
run_py   "seed_integrity"       perfara/tests/deep/seed_integrity_test.py --src
# XSS 探测：上传恶意字段 → 看板/单文件报告渲染，网络可达路径必须安全（本地报告库只记 RISK）
run_node "xss_deep"             ../deep/xss_deep_test.js
# 2026-11-26：此前「写完但从未登记」的 5 套用例纳入常规回归。
run_py   "adversarial"           perfara/tests/deep/adversarial_deep_test.py
run_py   "tenant_isolation"      perfara/tests/deep/tenant_isolation_repro.py
run_py   "upload_500_leak"       perfara/tests/deep/upload_500_leak_repro.py
run_py   "auth_default"          perfara/tests/deep/auth_default_test.py
run_py   "metric_config_upload"  perfara/tests/test_metric_config_upload.py
# 发布包冒烟必须有 zip 才能跑；仓库不入库大包，缺包时显式跳过（不算 FAIL）。
SMOKE_ZIP="${PERFARA_SMOKE_ZIP:-}"
if ! _selected "zip_smoke"; then
  echo "    [skip] zip_smoke：未点名，跳过（-- 过滤模式）"
elif [ -n "$SMOKE_ZIP" ] && [ -f "$SMOKE_ZIP" ]; then
  run_py   "zip_smoke"           perfara/tests/deep/zip_smoke_test.py "$SMOKE_ZIP"
else
  echo "    [skip] zip_smoke：未设置或未找到 PERFARA_SMOKE_ZIP（发布包不入库，需显式提供本地 zip）"
fi
# 接口深度用例与看板实时端到端：需要起临时服务，放最后避免相互占端口
run_py   "api_deep"             perfara/tests/deep/api_deep_test.py
run_node "spa_live_e2e"         ../deep/spa_live_e2e_test.js
# 插桩式 E2E：在真实浏览器里观测 setOption 节奏 / bfcache 恢复 / 产物脱敏（P1-3）
run_node "instrumented_e2e"     ../deep/instrumented_e2e_test.js
# API 故障注入：自带临时库与动态端口，覆盖并发/超大/断连/幂等/隔离/重启（P1-4）
run_py   "api_fault_inject"     perfara/tests/api_fault_injection_test.py
# 长稳与大数据量压力：2600/6000/12000 点报告 + 120 份库 + 15 秒内存曲线（P2-6）
run_node "stress_scale"         ../deep/stress_scale_test.js
# 安全渗透：导航/IPC 白名单、超深嵌套、分享包完整脱敏链（P2-7）
run_node "security_penetration" ../deep/security_penetration_test.js
# 属性/随机测试：固定种子 36 组随机样本 + 脱敏幂等不变量（P2-8）
run_node "property_invariants"  ../property_invariants_test.js
# 设备原始样本回放：无设备环境把真机 adb stdout 喂回解析函数（漏测 L1）
run_node "device_sample_replay" ../deep/device_sample_replay_test.js
# L3 均帧/有效率口径定量复核：证明报告剔除加载段口径 vs 测试全段口径错位（本轮新增）
run_node "l3_frame_time_reconcile" ../deep/l3_frame_time_reconcile_test.js
# 打包态 asar 真实接线验证：有本地包时严格断言，无包 SKIP（本轮新增）
run_node "packed_asar_wiring"   ../deep/packed_asar_wiring_test.js
# 备份恢复 / 损坏库识别 / 包升级回滚与损坏包拒绝
run_py   "db_recovery"          perfara/tests/deep/db_recovery_test.py
run_py   "package_lifecycle"    perfara/tests/deep/package_lifecycle_test.py
# UAT 核心旅程的可自动化部分（报告生成 → 图表 → 报告库 → 脱敏分享）
run_node "uat_workflow"         ../deep/uat_workflow_test.js
# E-3：backend 文档覆盖率棘轮（只许升不许降）
run_py   "docstring_floor"      perfara/tests/deep/docstring_floor_test.py

# 过滤模式点名了不存在的用例：直接失败，避免"跑了但什么都没验证"被当成通过。
for _u in $(_unknown_selected); do FAIL_NAMES+=("unknown-case:$_u"); done

echo
echo "==================== 汇总 ===================="
for line in "${SUMMARY[@]}"; do echo "  $line"; done
if [ ${#FAIL_NAMES[@]} -gt 0 ]; then
  echo "--------------------------------------------"
  echo "失败 ${#FAIL_NAMES[@]}/${#SUMMARY[@]}: ${FAIL_NAMES[*]}"
  echo "DEEP_BATCH_FAILED"
  exit 1
fi
echo "全部 ${#SUMMARY[@]} 套通过"
echo "ALL_DEEP_DONE"
exit 0
