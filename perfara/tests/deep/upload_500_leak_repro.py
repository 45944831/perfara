"""回归守卫：上传链路遇到异常时不得 500，且回错不得回显内部细节。

T-02：此前本文件是「缺陷取证」脚本（只有 print、无断言、恒 exit 0），却被
run_deep_batch.sh 当常规回归登记，给 CI 制造虚假覆盖。现在改为真断言，
失败时 sys.exit(1)，由批处理汇总为 FAIL。

T-01：原用例上传 `device.name = ["NOT","A","STRING"]` 以期待触发入库失败，
但后端 `normalize_device()` 已把非标量字段清洗成空串（parsers.py:199-207），
实测返回 200 且 `device: ""` —— 「status != 500」这条断言从此必然成立，
名义覆盖面大于实际。现在拆成两条语义明确的用例：

  A. 非标量 device.name → 断言后端**清洗**为 ""（200），且响应无泄漏；
  B. 必然触发入库异常的输入（perf 里的 cpu 不是对象 → 解析期 AttributeError）
     → 断言走 upload.py 的通用异常分支：400 + code=parse_error，
       且响应不得回显异常原文（AttributeError/str has no attribute …）、
       不得含 SQL 语句 / 绑定参数 / 栈信息。

两条都不得出现 500。
"""
import json
import os
import socket
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request

TMP = tempfile.mkdtemp(prefix="perfara_leak_guard_")
os.environ["WEB_PERF_DB"] = os.path.join(TMP, "guard.db")
os.environ["PERFARA_HOME"] = TMP
sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..")))

import uvicorn
from backend.app import app

s = socket.socket()
s.bind(("127.0.0.1", 0))
PORT = s.getsockname()[1]
s.close()

cfg = uvicorn.Config(app, host="127.0.0.1", port=PORT, log_level="critical")
server = uvicorn.Server(cfg)
threading.Thread(target=server.run, daemon=True).start()
for _ in range(100):
    if server.started:
        break
    time.sleep(0.1)


def post_multipart(payload, filename="a.json"):
    """以 multipart/form-data 上传，返回 (status, body_text)。"""
    body = json.dumps(payload).encode()
    boundary = "----guard"
    multipart = (
        f'--{boundary}\r\nContent-Disposition: form-data; name="uid"\r\n\r\nleek\r\n'
        f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="{filename}"\r\n'
        f"Content-Type: application/json\r\n\r\n".encode() + body +
        f"\r\n--{boundary}--\r\n".encode()
    )
    req = urllib.request.Request(
        f"http://127.0.0.1:{PORT}/api/upload", data=multipart, method="POST",
        headers={"Content-Type": f"multipart/form-data; boundary={boundary}"})
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return r.status, r.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode("utf-8", "replace")


# 注意：owner_uid 是 TestRunOut 的正常响应字段，不算泄漏；只查 SQL / 绑定参数 / 栈。
LEAK_TOKENS = ["INSERT INTO", "[SQL:", "[parameters:", "raw_json",
               "sqlite3.ProgrammingError", "PendingRollbackError", "Traceback"]
# 通用异常分支不得回显的原文特征
ECHO_TOKENS = ["AttributeError", "has no attribute", "Traceback", "object has no"]

pass_n = 0
fail_n = 0


def check(name, cond, detail=None):
    global pass_n, fail_n
    if cond:
        pass_n += 1
        print("  PASS  " + name)
    else:
        fail_n += 1
        print("  FAIL  %s  %s" % (name, str(detail)[:400]))


def leaked_tokens(txt):
    return [k for k in LEAK_TOKENS if k in txt]


def echo_tokens(txt):
    return [k for k in ECHO_TOKENS if k in txt]


# ── A. 非标量 device.name：后端应清洗，而不是 500 ──────────────────────────
case_a = {
    "device": {"category": "android", "bundleId": "com.example.victim",
               "appName": "VictimApp", "name": ["NOT", "A", "STRING"]},
    "perf": [{"timestamp": 1761600000000, "fps": 30, "cpuUsage": 12}],
}
st_a, txt_a = post_multipart(case_a)
check("A 非标量 device.name 不返回 500", st_a != 500,
      "status=%d body=%s" % (st_a, txt_a[:300]))
check("A 非标量 device.name 被清洗为空串（而非入库失败）",
      st_a == 200 and '"device":""' in txt_a.replace(" ", ""),
      "status=%d body=%s" % (st_a, txt_a[:300]))
check("A 响应不回显 SQL / 绑定参数 / 栈", not leaked_tokens(txt_a),
      "status=%d leaked=%s" % (st_a, leaked_tokens(txt_a)))

# ── B. 必然触发入库异常的输入：走通用异常分支，不得回显原文 ─────────────────
# perf 里的 cpu 不是对象 → 解析期 cpu.get(...) 抛 AttributeError
case_b = {
    "device": {"category": "android", "bundleId": "com.example.victim",
               "appName": "VictimApp", "name": "real-device"},
    "perf": [{"timestamp": 1761600000000, "fps": 30, "cpu": "NOT_AN_OBJECT"}],
}
st_b, txt_b = post_multipart(case_b)
check("B 入库异常不返回 500", st_b != 500, "status=%d body=%s" % (st_b, txt_b[:300]))
check("B 入库异常走通用异常分支（400 + parse_error）",
      st_b == 400 and "parse_error" in txt_b,
      "status=%d body=%s" % (st_b, txt_b[:300]))
check("B 响应不回显异常原文", not echo_tokens(txt_b),
      "status=%d echo=%s body=%s" % (st_b, echo_tokens(txt_b), txt_b[:300]))
check("B 响应不回显 SQL / 绑定参数 / 栈", not leaked_tokens(txt_b),
      "status=%d leaked=%s" % (st_b, leaked_tokens(txt_b)))

server.should_exit = True
print("RESULT: %d passed, %d failed" % (pass_n, fail_n))
sys.exit(1 if fail_n else 0)
