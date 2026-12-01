#!/bin/bash
# 起一个隔离的临时库服务（8019），跑 test_api_full.py，跑完自动收
set -uo pipefail
_HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$_HERE/env.sh"          # S-09：项目根 / NODE / PY 统一在此解析
PY="$PY_VENV"              # 要 sqlalchemy/uvicorn，用项目内 venv

# T-01/T-04/D-02：perfara/data/webperf.db 含本机真实数据且不入库（干净 checkout 必缺），
# 原先 cp 失败被 set -uo pipefail 吞掉 → 服务在空库上跑出假绿/假红。
# 优先保留本机开发库；缺失时退回已入库的脱敏种子库，并对 cp 失败硬退出。
#
# 2026-12-01 补：只看「文件存在」不够。干净 checkout 上别的测试会先把 data/webperf.db
# 创建成空库（backend/paths.py 的 seed_database 找不到随包种子时返回 False，SQLAlchemy
# 随后建出空表），于是回退分支永不触发，T06b/T08b/T13b/T20/T24 在空库上全红。
# 现在改为按「test_runs 有数据」判定可用性，空库直接跳过。
count_runs() {
  "$PY" - "$1" <<'PYCODE' 2>/dev/null
import sqlite3, sys
try:
    c = sqlite3.connect('file:' + sys.argv[1] + '?mode=ro', uri=True)
    print(c.execute('select count(*) from test_runs').fetchone()[0])
except Exception:
    print(-1)
PYCODE
}
SEEDDB=""
for cand in perfara/data/webperf.db perfara/_seed/webperf.db; do
  [ -f "$cand" ] || { echo "[夹具] 不存在：$cand"; continue; }
  n="$(count_runs "$cand")"
  if [ "${n:-0}" -gt 0 ] 2>/dev/null; then
    SEEDDB="$cand"
    echo "[夹具] 选用 $cand（test_runs=$n）"
    break
  fi
  echo "[夹具] 跳过 $cand（无数据：test_runs=${n:-?}）"
done
[ -n "$SEEDDB" ] || { echo "缺少可用的 API 夹具库（data/ 与 _seed/ 均无数据）" >&2; exit 1; }
TMPDB=$(mktemp -d)/webperf.db
cp "$SEEDDB" "$TMPDB" || { echo "复制夹具库失败：$SEEDDB -> $TMPDB" >&2; exit 1; }
echo "[临时库] $TMPDB（源 $SEEDDB）"

export WEB_PERF_DB="$TMPDB"
export PERFARA_HOME="$(dirname "$TMPDB")"
# 测试夹具：服务端已默认禁用万能 UID，这里显式开启以覆盖超管分支（不代表生产配置）。
export PERFARA_SUPER_UID="perfara-super-test"
# 动态端口：避免与本机其他测试/CI 并行 job 抢占固定 8019。
API_PORT="$("$PY" -c "import socket;s=socket.socket();s.bind(('127.0.0.1',0));print(s.getsockname()[1]);s.close()")"
export PERFARA_BASE="http://127.0.0.1:$API_PORT"
echo "[端口] $API_PORT（动态分配）"

# 后台起服务（必须在 perfara/ 目录下才能 import backend）
# server_header=False 与 launcher.py 保持一致，否则这里测出来的响应头和真实启动不一样
( cd perfara && "$PY" -c "
import uvicorn, sys
from backend.app import app
import os
uvicorn.run(app, host='127.0.0.1', port=int(os.environ['PERFARA_BASE'].rsplit(':', 1)[1]), log_level='warning', server_header=False)
" ) > perfara/tests/_run_out/svc_8019.log 2>&1 &
SVC=$!
echo "[服务] pid=$SVC"

# 等就绪
for i in $(seq 1 40); do
  if curl -s --max-time 2 -o /dev/null "$PERFARA_BASE/api/health"; then
    echo "[就绪] ${i} 次探测后成功"; break
  fi
  sleep 0.5
done

echo "============================================================"
echo ">>> [test_api_full]"
echo "============================================================"
RC=0
$PY perfara/tests/test_api_full.py 2>&1 | tail -40 || RC=$?
echo "    [exit=$RC]"

kill $SVC 2>/dev/null
wait $SVC 2>/dev/null
echo "[服务已停止]"
if [ "$RC" -ne 0 ]; then
  echo "API_BATCH_FAILED  exit=$RC"
  exit 1
fi
echo "ALL_API_DONE"
