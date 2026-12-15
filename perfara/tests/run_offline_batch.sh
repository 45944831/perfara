#!/bin/bash
# 批量运行离线测试套件（不含真机、不含需外部服务的）
#
# 用法：
#   bash perfara/tests/run_offline_batch.sh                 # 跑全部用例（CI 走这条）
#   bash perfara/tests/run_offline_batch.sh jank_algo a11y  # 只跑点名的用例
#
# 过滤是"先跳过再执行"：未点名的用例不会启动进程，只打印一行 skip，
# 这样局部回归不用等整套跑完。点名了但不存在时会直接报错，避免拼错名字白跑一趟。
_HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$_HERE/env.sh"          # S-09：项目根 / NODE / PY 统一在此解析（原来三套脚本各写一份）
OUT=perfara/tests/_run_out
mkdir -p "$OUT"
# ⚠️ 变量名不能叫 TMP：系统已导出 TMP=<用户 Temp 目录>，重新赋值会保留 export 属性，
#    子进程（尤其 adb）会把 TMP 当目录用而失败。用全新名字。
RUNLOG="$(mktemp)"
FAILED=()
# 用例过滤（S-09：实现在 env.sh，两套批处理共用）。无参数 = 全跑。
SELECTED=("$@")
RAN=()


# ⚠️ 退出码必须直接取被测进程的：写成 `cmd | tail` 再取 $? 拿到的是 tail 的状态，
#    永远 0 —— 之前整套批量「全绿」其实可能是假的。
_emit() {
  local name="$1" code="$2"
  echo "    [exit=$code]"
  [ "$code" -ne 0 ] && FAILED+=("$name(exit=$code)")
  return 0
}

run_node() {
  local name="$1"; shift
  _skip_if_unselected "$name" && return 0
  echo "============================================================"
  echo ">>> [$name]"
  echo "============================================================"
  ( cd perfara/tests && "$NODE" "$@" > "$RUNLOG" 2>&1 )
  local code=$?
  tail -25 "$RUNLOG"
  _emit "$name" "$code"
  sleep 1
}

run_py() {
  local name="$1"; shift
  _skip_if_unselected "$name" && return 0
  echo "============================================================"
  echo ">>> [$name]"
  echo "============================================================"
  "$PY" "$@" > "$RUNLOG" 2>&1
  local code=$?
  tail -25 "$RUNLOG"
  _emit "$name" "$code"
  sleep 1
}

# T-01/D-02：内置 python.exe 与 ios_device 不入库（干净 checkout / CI 预期缺失）。
# 该用例自身在 135 行对无内置 python 做 SKIP，其余断言仍应照跑：
#   - 存在 → 用内置 python（能额外实跑 PC 采集）
#   - 不存在 → 退回项目 venv / 系统 python，显式打印 [fallback]，绝不记成 FAIL
run_bundled() {
  local name="$1"; shift
  _skip_if_unselected "$name" && return 0
  local bundled="perfara/collector/resources/ios-tools/python/python/python.exe"
  echo "============================================================"
  echo ">>> [$name] (bundled python, fallback to venv)"
  echo "============================================================"
  if [ -x "$bundled" ]; then
    "$bundled" "$@" > "$RUNLOG" 2>&1
  else
    echo "    [fallback] 未找到内置 python.exe（未入库）；改用 \$PY_VENV，用例内 iOS 实跑子项会自行 SKIP"
    "$PY_VENV" "$@" > "$RUNLOG" 2>&1
  fi
  local code=$?
  tail -30 "$RUNLOG"
  _emit "$name" "$code"
  sleep 1
}

run_node "jank_algo"            realdevice/jank_algo_test.js
run_bundled "fps_no_data"       perfara/tests/test_fps_no_data.py
run_node "lazy_module"          realdevice/lazy_module_test.js
run_node "metric_group"         realdevice/metric_group_consistency.js
run_node "serialize_bench"      realdevice/report_serialize_bench.js
run_node "dedupe_metrics"       realdevice/dedupe_metrics_test.js
run_node "compare_report"       realdevice/compare_report_test.js
run_node "shared_report"        realdevice/shared_report_test.js
run_node "chart_perf_bench"     realdevice/chart_perf_bench.js
run_node "fps_legend_overlap"   realdevice/fps_legend_overlap_test.js
run_node "perf_html"            e2e_metric_config/run_perf_html_test.js
# 报告页深色主题配色守卫：会话级指标/卡顿归因/取证片段三区块的浅底浅字回归（2026-11-17 截图 bug）
run_node "report_theme"         e2e_metric_config/run_report_theme_test.js
# 报告页口径提示守卫：schemaVersion=8 无「当前为 2」误报（2026-11-17 截图 bug）
run_node "schema_notice"        e2e_metric_config/run_schema_notice_test.js
run_node "library"              e2e_metric_config/run_library_test.js
run_node "collector_pages"      e2e_metric_config/run_collector_pages_test.js
run_node "metric_order"         e2e_metric_config/run_metric_order_test.js
run_node "foreground_app"       foreground_app_test.js
# 边界测试里有一项要 `import backend.parsers`（传递依赖 sqlalchemy），裸系统 Python 装不上，
# 会和 deep 的 parser_table / p3_hardening 一样走项目 venv；venv 缺失时 env.sh 已回退 $PY。
# 只给这一条用例注入 PERFARA_PYTHON，其余 node 用例仍用默认解释器。
PERFARA_PYTHON="$PY_VENV" run_node "module_boundaries" module_boundaries_test.js
# M-1 四平台状态机 L0：纯 registry 单测 + 静态生命周期契约（通道名按 preload.js）
run_node "platform_registry"    platform_registry_test.js
run_node "platform_registry_stress" platform_registry_stress_test.js
run_node "platform_lifecycle"   platform_lifecycle_contract_test.js
# 主进程启动冒烟：假 electron 下真实 require main.js（防顶层初始化顺序/工厂接线崩溃）
run_node "main_bootstrap"       main_bootstrap_test.js
run_node "foreground_app_ui"    foreground_app_ui_test.js
run_node "adb_server_cleanup"   adb_server_cleanup_test.js
# 采集口径三件套（离线，纯函数 + 源码断言）：
#   thermal_source   温度分层 / 单位换算
#   perf_param_audit 算法算错（comm 错位、热插拔、GPU 累计、滚动窗口）
#   perf_source_audit 采集源本身（错采 / 漏采 / 重复采集）
run_node "thermal_source"       realdevice/thermal_source_test.js
run_node "perf_param_audit"     realdevice/perf_param_audit_test.js
run_node "perf_source_audit"    realdevice/perf_source_audit_test.js
run_node "chart_scroll_perf"    realdevice/chart_scroll_perf_test.js
run_node "version_scheme"       version_scheme_test.js
run_node "metric_schema"        metric_schema_test.js
run_node "pc_script_source"     pc_script_source_test.js
run_node "frame_metrics"        frame_metrics_test.js
run_node "accuracy_fixes"       accuracy_fixes_test.js
# 时间基准守卫：速率类 dt 必须走单调时钟（墙钟回拨会把读数放大 2~10 倍）。
# 漏登记过一次，导致这批断言只在手工跑时生效。
run_node "clock_base"           clock_base_test.js
# 核心纯模块（machine-uid / trial-session）的行为测试，2026-11-26 补齐
run_node "core_modules"         core_modules_test.js
# device-info-strip：四平台共用的设备信息格式化（此前 staticReach 唯一未触达模块）
run_node "device_info_strip"    device_info_strip_test.js
# 低谷截图纯色/黑屏帧过滤：合成位图 + 生产接线守卫（2026-12-15 真机批次暴露）
run_node "trough_frame_validity" trough_frame_validity_test.js
run_node "extract_fn"           extract_fn_test.js
run_node "ipc_guard"            ipc_guard_test.js
# S-01：导航限制（will-navigate / setWindowOpenHandler / will-attach-webview）
run_node "nav_guard"            nav_guard_test.js
# S-02：对外产物脱敏（分享包 / 对比包 / 公开链接 / 内联 Excel）
run_node "redaction"             redaction_test.js
run_node "round2_fixes"         round2_fixes_test.js
# P-01：长报告首屏只渲染一次（锚点必须在第一次 updateMany 之前算好）
run_node "perf_render_once"      perf_render_once_test.js
run_node "overhead_history"     overhead_history_test.js
# P1 采集参数优化：GPU 通道无节点降频（连续 null 后 1/20 探测，恢复即全速）
run_node "gpu_channel_throttle" gpu_channel_throttle_test.js
# P2a 采集参数优化：mem 重通道超时熔断（1200ms 预算，超时回退缓存 PSS + lite）
run_node "mem_channel_timeout"  mem_channel_timeout_test.js
run_node "update_check"         update_check_test.js
run_node "update_notice_ui"     update_notice_ui_test.js
run_node "metric_info"          e2e_metric_config/run_metric_info_test.js
run_node "open_location"        e2e_metric_config/run_open_location_test.js
run_node "check_readability"    e2e_metric_config/check_readability.js
# 无障碍与本地化布局：键盘可达、可访问名、对比度抽查；长文案/多语言不溢出
run_node "a11y"                 a11y_test.js
run_node "i18n_layout"          i18n_layout_test.js
# S-07：这两个此前没登记进任何批处理，等于「写了永远不会被跑」。
# android_start_ux：渲染端「点开始」之后的三类「点了没反应」（playwright + Edge，不需要真机）
run_node "android_start_ux"     e2e_metric_config/run_android_start_ux_test.js
# pc_realdevice：直接驱动内置 Python 采本机进程（12 秒），验字段完整性与「读不到折成 null」
run_node "pc_realdevice"        realdevice/pc_realdevice_test.js
# preflight_breaker：纯逻辑（熔断状态机），不需要真机；原来挂在真机批次导致 CI 从不执行
run_node "preflight_breaker"    realdevice/preflight_breaker_test.js
# S-5：局域网 token 鉴权（本机放行 / 远程需 token），含域名伪装绕过回归
run_py "lan_guard"              perfara/tests/lan_guard_test.py
# P1-1：Host 头守卫（DNS rebinding 防线）+ 跨站同源判定，含 127.0.0.1.evil.com 回归
run_py "host_guard"             perfara/tests/host_guard_test.py
# P2-2 / P2-3：只读安装位置的目录降级 + 打包剔除 weaknet_settings.json
run_py "path_fallback"          perfara/tests/path_fallback_test.py
# P1-2：Electron 版本守卫的负向测试（EOL 版/版本漂移/文件缺失都应被拒）
run_py "electron_version_guard" perfara/tests/electron_version_guard_test.py
# T-1：主进程崩溃留痕（含路径/序列号脱敏），纯 fs 单测
run_node "crash_log"            crash_log_test.js
# Q-3：SPA patch 脚本 hash / 结构守卫（dist 不入库，CI 只能静态验证）
run_node "patch_spa_static"     patch_spa_static_test.js
# 发布闸门 check_spa_dist_patched.py 的负向测试：产物被换回旧版 / patch 漏跑时必须 FAIL
run_py "spa_dist_guard"         perfara/tests/spa_dist_patched_guard_test.py
# P3 加固回归：分享 token 恒定时间比较 / 列表计数索引 / para1·para2 长度上限 /
# 上传上限环境变量健壮回退。需要 sqlalchemy（导入 backend），同样用 venv。
if _skip_if_unselected "p3_hardening"; then :; else
  echo "============================================================"
  echo ">>> [p3_hardening] (venv python)"
  echo "============================================================"
  "$PY_VENV" perfara/tests/p3_hardening_test.py > "$RUNLOG" 2>&1
  _code=$?
  tail -20 "$RUNLOG"
  _emit "p3_hardening" "$_code"
fi

# Q-4：parsers 纯函数表驱动（category 来源/冲突 + 非有限数递归清洗）
# 需要 sqlalchemy，必须用装了依赖的 venv（$PY 是裸系统 Python）。
if _skip_if_unselected "parser_table"; then :; else
  echo "============================================================"
  echo ">>> [parser_table] (venv python)"
  echo "============================================================"
  "$PY_VENV" perfara/tests/parser_table_test.py > "$RUNLOG" 2>&1
  _code=$?
  tail -20 "$RUNLOG"
  _emit "parser_table" "$_code"
fi

rm -f "$RUNLOG"
# 过滤模式点名了不存在的用例：直接失败，避免"跑了但什么都没验证"被当成通过。
for _u in $(_unknown_selected); do FAILED+=("unknown-case:$_u"); done
if [ ${#FAILED[@]} -gt 0 ]; then
  echo "ALL_OFFLINE_DONE  但有失败: ${FAILED[*]}"
  exit 1
fi
echo "ALL_OFFLINE_DONE  全部通过"
