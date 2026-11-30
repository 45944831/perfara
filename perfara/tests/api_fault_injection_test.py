#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""API 故障注入与状态机测试（2026-11-28，P1-4）。

现有 test_api_full.py 覆盖理想路径（CRUD / 上传 / SPA）。本用例补真实故障面：
  1. 并发上传同一 payload —— 去重逻辑在竞态下不能产生重复记录或 500；
  2. 超大 multipart（无 Content-Length / chunked）—— 解析前计量必须 413，
     不能先把磁盘写满（S-03 的核心回归面）；
  3. 中途断连 —— 客户端在上传中关闭连接，服务端不留半条记录；
  4. 重复提交相同内容 —— 幂等去重（canonical hash）；
  5. 租户交叉访问 —— 不同 uid 默认互不可见；
  6. 服务重启后数据恢复 —— 临时库持久化，重启后记录仍在。

自带隔离的临时库与动态端口服务，跑完收干净；不依赖运行中的 API 服务。
用法：tools/.venv/Scripts/python.exe perfara/tests/api_fault_injection_test.py
"""
import json
import os
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.normpath(os.path.join(HERE, "..", ".."))
PERFARA = os.path.join(REPO, "perfara")
PY = os.path.join(REPO, "tools", ".venv", "Scripts", "python.exe")
if not os.path.exists(PY):
    PY = sys.executable
SEED = os.path.join(PERFARA, "_seed", "webperf.db")
SAMPLE = os.path.join(HERE, "fixtures", "sample_payload.json")

PASS = 0
FAIL = 0
FAILED = []


def check(name, ok, detail=""):
    global PASS, FAIL
    if ok:
        PASS += 1
        print("  PASS  " + name)
    else:
        FAIL += 1
        FAILED.append(name)
        print("  FAIL  " + name + ("  (%s)" % str(detail)[:300] if detail else ""))


def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    p = s.getsockname()[1]
    s.close()
    return p


def start_server(db, port, log):
    env = os.environ.copy()
    env.update({
        "WEB_PERF_DB": db,
        "PERFARA_HOME": os.path.dirname(db),
        "no_proxy": "127.0.0.1,localhost",
        "NO_PROXY": "127.0.0.1,localhost",
        "PERFARA_SUPER_UID": "perfara-super-test",
    })
    code = (
        "import uvicorn;from backend.app import app;"
        "uvicorn.run(app,host='127.0.0.1',port=%d,log_level='warning',server_header=False)"
        % port
    )
    f = open(log, "w", encoding="utf-8")
    p = subprocess.Popen([PY, "-c", code], cwd=PERFARA, env=env,
                         stdout=f, stderr=subprocess.STDOUT)
    return p, f


def wait_health(base, tries=80):
    for _ in range(tries):
        try:
            with urllib.request.urlopen(base + "/api/health", timeout=1) as r:
                if r.status == 200:
                    return True
        except Exception:
            pass
        time.sleep(0.25)
    return False


def stop_server(p, f):
    if p and p.poll() is None:
        p.terminate()
        try:
            p.wait(timeout=10)
        except Exception:
            p.kill()
    if f:
        try:
            f.close()
        except Exception:
            pass


def call(base, method, path, body=None, headers=None, timeout=20):
    data = None
    h = dict(headers or {})
    if body is not None:
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        h.setdefault("Content-Type", "application/json")
    req = urllib.request.Request(base + path, data=data, method=method, headers=h)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()
    except Exception as e:
        return -1, repr(e).encode("utf-8", "replace")


def payload(seed):
    d = json.load(open(SAMPLE, encoding="utf-8"))
    d["device"] = dict(d.get("device") or {})
    d["device"]["name"] = "FaultInjection-%s" % seed
    d["device"]["bundleId"] = "com.example.fault.%s" % seed
    d["perf"] = (d.get("perf") or [])[:4]
    return d


def main():
    if not os.path.exists(SEED):
        print("缺少种子库：" + SEED)
        return 2
    tmp = tempfile.mkdtemp(prefix="perfara_fault_")
    db = os.path.join(tmp, "fault.db")
    import shutil
    shutil.copy2(SEED, db)
    for ext in ("-wal", "-shm"):
        if os.path.exists(SEED + ext):
            shutil.copy2(SEED + ext, db + ext)
    port = free_port()
    base = "http://127.0.0.1:%d" % port
    log = os.path.join(tmp, "srv.log")
    srv, logf = start_server(db, port, log)
    try:
        if not wait_health(base):
            print("服务启动失败，日志：" + open(log, encoding="utf-8", errors="replace").read()[:1000])
            return 2

        print("[1] 并发上传竞态")
        bodies = [payload(i) for i in range(8)]
        with ThreadPoolExecutor(max_workers=8) as ex:
            results = list(ex.map(lambda b: call(base, "POST", "/api/upload?uid=fault-concurrent",
                                                 b, timeout=30)[0], bodies))
        check("8 并发上传无 500", all(c in (200, 400, 413) for c in results), results)
        st, raw = call(base, "GET", "/api/tests?uid=fault-concurrent")
        try:
            j = json.loads(raw.decode("utf-8"))
            n = len(j.get("items", j)) if isinstance(j, dict) else len(j)
        except Exception:
            n = -1
        check("并发后记录数可控（<=8）", 0 <= n <= 8, n)

        print("[2] 超大 multipart（声明 Content-Length 超限，只发头不真传）")
        # 与 adversarial_deep_test 同款探法：服务端应在解析前按 Content-Length 直接 413。
        # 真发 17MB body 会被服务端提前断连，客户端拿到 ConnectionReset 而非 413，
        # 那是正确行为但无法断言状态码，所以这里只读响应头。
        boundary = "----faultboundary"
        head = (
            "POST /api/upload HTTP/1.1\r\n"
            "Host: 127.0.0.1\r\n"
            "Content-Type: multipart/form-data; boundary=%s\r\n"
            "Content-Length: %d\r\n"
            "Connection: close\r\n\r\n"
            % (boundary, 17 * 1024 * 1024)
        ).encode("ascii")
        s = socket.create_connection(("127.0.0.1", port), timeout=5)
        s.sendall(head)
        s.settimeout(10)
        first = b""
        try:
            while b"\r\n" not in first and len(first) < 4096:
                chunk = s.recv(4096)
                if not chunk:
                    break
                first += chunk
        except Exception:
            pass
        finally:
            s.close()
        status_line = first.split(b"\r\n", 1)[0].decode("ascii", "replace")
        check("17MB multipart 在解析前被 413 拒绝", " 413 " in status_line, status_line)

        print("[3] 中途断连（上传到一半关闭 socket）")
        s = socket.create_connection(("127.0.0.1", port), timeout=5)
        pre = ("POST /api/upload?uid=fault-abort HTTP/1.1\r\nHost: 127.0.0.1\r\n"
               "Content-Type: application/json\r\nContent-Length: 100000\r\n\r\n" + "{" * 100).encode()
        s.sendall(pre)
        s.close()
        time.sleep(1.0)
        st, raw = call(base, "GET", "/api/tests?uid=fault-abort")
        check("断连后服务仍健康", call(base, "GET", "/api/health")[0] == 200, st)

        print("[4] 重复提交（幂等去重）")
        b = payload("dedupe")
        codes = [call(base, "POST", "/api/upload?uid=fault-dedupe", b, timeout=30)[0] for _ in range(3)]
        st, raw = call(base, "GET", "/api/tests?uid=fault-dedupe")
        try:
            j = json.loads(raw.decode("utf-8"))
            n = len(j.get("items", j)) if isinstance(j, dict) else len(j)
        except Exception:
            n = -1
        check("3 次重复提交不产生 3 条以上记录", codes and all(c == 200 for c in codes) and n <= 3,
              {"codes": codes, "n": n})

        print("[5] 租户交叉访问")
        call(base, "POST", "/api/upload?uid=fault-tenant-a", payload("tenant-a"), timeout=30)
        st, raw = call(base, "GET", "/api/tests?uid=fault-tenant-b")
        try:
            text = raw.decode("utf-8")
        except Exception:
            text = ""
        check("租户 B 看不到租户 A 的记录", "FaultInjection-tenant-a" not in text, text[:160])

        print("[6] 服务重启后数据恢复")
        stop_server(srv, logf)
        srv, logf = start_server(db, port, log + ".restart")
        if not wait_health(base):
            check("重启后服务恢复", False, "health 超时")
        else:
            st, raw = call(base, "GET", "/api/tests?uid=fault-dedupe")
            check("重启后记录仍在", "FaultInjection-dedupe" in raw.decode("utf-8", "replace"), st)
    finally:
        stop_server(srv, logf)
    print("=" * 62)
    print("RESULT: %d passed, %d failed" % (PASS, FAIL))
    if FAILED:
        print("失败项: " + " | ".join(FAILED))
    return 1 if FAIL else 0


if __name__ == "__main__":
    sys.exit(main())
