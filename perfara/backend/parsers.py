from typing import Dict, Any, List, Tuple, DefaultDict, Optional
import json
from collections import defaultdict
from sqlalchemy.orm import Session
from fastapi import HTTPException
from .models import TestRun, MetricBlob, Project
from .utils import (
    as_text,
    compute_content_hash,
    fps_stats_excluding_loading,
    sanitize_non_finite,
)
from . import parser_rules as _parser_rules
from . import parser_series as _parser_series
from . import parser_validation as _parser_validation




def _avg(values: List[Any]) -> float:
    """求数值列表均值，空列表返回 None。"""
    nums = [v for v in values if isinstance(v, (int, float))]
    return (sum(nums) / len(nums)) if nums else None


def _fps_summary_fields(values: List[Any]) -> Dict[str, Any]:
    """入库 summary 的 FPS 字段：fpsAvg 剔除加载段，fpsAvgRaw 保留全程均值。

    加载段（冷启动 / 换场景时的连续低帧）不代表游戏内表现，混进 fpsAvg 会把
    看板列表与趋势整体拉低；原始值一并入库，便于对照与排查。
    规则见 utils.fps_stats_excluding_loading（与客户端 fps-loading.js 一致）。
    """
    st = fps_stats_excluding_loading(values)
    return {"fpsAvg": st["avg"], "fpsAvgRaw": st["avgRaw"]}



# Compatibility facade: the public parser module keeps its historical imports,
# while the implementations now live in focused modules.  Keep these aliases
# immediately before the orchestration functions so every call below uses the
# shared rules and helpers rather than a second implementation.
METRIC_GROUPS = _parser_rules.METRIC_GROUPS
METRIC_SERIES_MAP = _parser_rules.METRIC_SERIES_MAP
SUMMARY_GROUP = _parser_rules.SUMMARY_GROUP
MAX_LABEL_LEN = _parser_series.MAX_LABEL_LEN
normalize_metric_config = _parser_series.normalize_metric_config
normalize_metric_order = _parser_series.normalize_metric_order
filter_series_by_metric_config = _parser_series.filter_series_by_metric_config
filter_perf_items_for_raw = _parser_series.filter_perf_items_for_raw
canonical_payload_for_hash = _parser_series.canonical_payload_for_hash
parse_timestamp = _parser_validation.parse_timestamp
normalize_device = _parser_validation.normalize_device
_ensure = _parser_validation._ensure
validate_schema_and_get_category = _parser_validation.validate_schema_and_get_category
_validate_tag = _parser_validation.validate_tag


def canonical_content_hash(payload: Dict[str, Any]) -> str:
    """校验 schema 后，按最终落库形态计算去重哈希。"""
    category = validate_schema_and_get_category(payload)
    mc = normalize_metric_config(payload)
    return compute_content_hash(canonical_payload_for_hash(payload, category, mc))


def parse_uploaded_json(
    db: Session,
    project: Project,
    payload: Dict[str, Any],
    *,
    owner_uid: str,
    para1: Optional[str] = None,
    para2: Optional[str] = None,
    content_hash: Optional[str] = None,
) -> Tuple[TestRun, List[MetricBlob]]:
    """入库一条测试；owner_uid 为上传方 UID；para1 为可选备用字段；para2 来自上传接口，可为 None。"""
    payload = sanitize_non_finite(payload)
    category = validate_schema_and_get_category(payload)
    perf: List[Dict[str, Any]] = payload["perf"]
    _validate_tag(len(perf), payload.get("tag"))
    started_at = parse_timestamp(perf[0].get("timestamp"))
    ended_at = parse_timestamp(perf[-1].get("timestamp"))
    label = as_text(payload.get("label")) or as_text(payload.get("scenario")) or ""
    if len(label) > MAX_LABEL_LEN:
        raise HTTPException(
            status_code=400,
            detail={"code": "invalid_schema", "field": "label",
                    "message": f"label too long (max {MAX_LABEL_LEN} chars)"},
        )
    device = normalize_device(payload)

    # 采集参数配置（旧数据无配置 → 全部展示）
    mc = normalize_metric_config(payload)
    # 落库快照：按配置剔除被移除参数的字段，使详情页/对比页的 test_raw 视图同步隐藏
    raw_payload = canonical_payload_for_hash(payload, category, mc)

    test_run = TestRun(
        project_id=project.id,
        category=category,
        content_hash=content_hash or compute_content_hash(raw_payload),
        owner_uid=owner_uid,
        para1=para1,
        para2=para2,
        started_at=started_at,
        ended_at=ended_at,
        device=device,
        label=label or as_text(payload.get("file")) or "",
        raw_json=json.dumps(raw_payload, ensure_ascii=False, allow_nan=False),
    )

    timestamps: List[Any] = []
    series: DefaultDict[str, List[Any]] = defaultdict(list)

    if category == "android":
        for it in perf:
            timestamps.append(it.get("timestamp"))
            cpu = it.get("cpu", {})
            mem = it.get("mem", {})
            net = it.get("net", {})
            battery = it.get("battery", {})
            cores = it.get("cpuCores", {})
            series["cpu.sysCpu"].append(cpu.get("sysCpu"))
            series["cpu.procCpu"].append(cpu.get("procCpu"))
            series["mem.totalPss"].append(mem.get("totalPss"))
            series["mem.nativeHeap"].append(mem.get("nativeHeap"))
            series["mem.javaHeap"].append(mem.get("javaHeap"))
            series["mem.code"].append(mem.get("code"))
            series["mem.stack"].append(mem.get("stack"))
            series["mem.graphics"].append(mem.get("graphics"))
            series["mem.privateOther"].append(mem.get("privateOther"))
            series["mem.system"].append(mem.get("system"))
            series["fps"].append(it.get("fps"))
            series["jank"].append(it.get("jank"))
            series["bigJank"].append(it.get("bigJank"))
            series["net.rxKBps"].append(net.get("rxKBps"))
            series["net.txKBps"].append(net.get("txKBps"))
            series["gpu"].append(it.get("gpu"))
            series["temperature"].append(it.get("temperature") if it.get("temperature") is not None else battery.get("temperature"))
            series["battery.currentNow"].append(battery.get("currentNow"))
            series["battery.power"].append(battery.get("power"))
            usage = cores.get("usage") or []
            for idx, v in enumerate(usage):
                series[f"cpuCores.usage.{idx}"].append(v)
            freq = cores.get("freq") or []
            for idx, v in enumerate(freq):
                series[f"cpuCores.freq.{idx}"].append(v)
        summary = {
            **_fps_summary_fields(series["fps"]),
            "cpuProcAvg": _avg(series["cpu.procCpu"]),
            "memPssAvg": _avg(series["mem.totalPss"]),
            "tempAvg": _avg(series["temperature"]),
        }
    elif category == "ios":
        # 新采集 JSON 可能使用 big_jank、diskBytes*、ctxSwitch 等字段；统一写入与 chart-config 一致的 series 键。
        # 磁盘/事件若为累计量，按相邻点时间差换算为 KB/s 或 次/s。
        prev_ts_ms = None
        prev_disk_r = prev_disk_w = None
        prev_ctx = prev_wake = prev_vm = None
        for it in perf:
            ts = it.get("timestamp")
            timestamps.append(ts)
            dt_sec = None
            if prev_ts_ms is not None and ts is not None:
                d = (float(ts) - float(prev_ts_ms)) / 1000.0
                if d > 0:
                    dt_sec = d
            prev_ts_ms = ts

            series["cpuUsage"].append(it.get("cpuUsage"))
            series["cpuTotalSystem"].append(it.get("cpuTotalSystem"))
            series["cpuTotalUser"].append(it.get("cpuTotalUser"))
            series["fps"].append(it.get("fps"))
            series["jank"].append(it.get("jank"))
            bj = it.get("big_jank")
            if bj is None:
                bj = it.get("bigjank")
            series["bigjank"].append(bj)
            series["physFootprint"].append(it.get("physFootprint"))
            series["memResidentSize"].append(it.get("memResidentSize"))
            series["memRPrvt"].append(it.get("memRPrvt"))
            series["memRShrd"].append(it.get("memRShrd"))
            series["memAnon"].append(it.get("memAnon"))
            series["memCompressed"].append(it.get("memCompressed"))
            series["memPurgeable"].append(it.get("memPurgeable"))

            dr = it.get("_diskReadKBps")
            dw = it.get("_diskWriteKBps")
            dbr = it.get("diskBytesRead")
            dbw = it.get("diskBytesWritten")
            if dr is None and prev_disk_r is not None and dbr is not None and dt_sec:
                dr = (dbr - prev_disk_r) / 1024.0 / dt_sec
            if dw is None and prev_disk_w is not None and dbw is not None and dt_sec:
                dw = (dbw - prev_disk_w) / 1024.0 / dt_sec
            series["_diskReadKBps"].append(dr)
            series["_diskWriteKBps"].append(dw)
            if dbr is not None:
                prev_disk_r = dbr
            if dbw is not None:
                prev_disk_w = dbw

            cps = it.get("_ctxSwitchPs")
            ips = it.get("_intWakeupsPs")
            vps = it.get("_vmPageInsPs")
            cs = it.get("ctxSwitch")
            iw = it.get("intWakeups")
            vm = it.get("vmPageIns")
            if cps is None and cs is not None and prev_ctx is not None and dt_sec:
                cps = (cs - prev_ctx) / dt_sec
            if ips is None and iw is not None and prev_wake is not None and dt_sec:
                ips = (iw - prev_wake) / dt_sec
            if vps is None and vm is not None and prev_vm is not None and dt_sec:
                vps = (vm - prev_vm) / dt_sec
            series["_ctxSwitchPs"].append(cps)
            series["_intWakeupsPs"].append(ips)
            series["_vmPageInsPs"].append(vps)
            if cs is not None:
                prev_ctx = cs
            if iw is not None:
                prev_wake = iw
            if vm is not None:
                prev_vm = vm
        summary = {
            **_fps_summary_fields(series["fps"]),
            "cpuProcAvg": _avg(series["cpuUsage"]),
            "memFootprintAvg": _avg(series["physFootprint"]),
        }
    elif category == "ios_gpu":
        numeric_keys = set()
        for it in perf:
            for k, v in it.items():
                if k in ("timestamp", "time"):
                    continue
                if isinstance(v, (int, float)):
                    numeric_keys.add(k)
        for i, it in enumerate(perf):
            ts = it.get("timestamp")
            if isinstance(ts, (int, float)):
                t = float(ts)
                # 整数毫秒：按采样序号拉开为浮点 ms，避免同 ms 多样本在图上重叠；已有小数则保留
                if t.is_integer():
                    t += i * 1e-3
                timestamps.append(t)
            else:
                timestamps.append(ts)
            for k in numeric_keys:
                series[k].append(it.get(k))
        summary = {
            "vertexOccAvg": _avg(series.get("Vertex Occupancy", [])),
            "fragOccAvg": _avg(series.get("Fragment Occupancy", [])),
            "aluUtilAvg": _avg(series.get("ALU Utilization", [])),
        }
    elif category == "pc":
        # 与 json-template/pc_perf.json 一致：Android 式嵌套字段 + pid + pcExtra + jankRate
        for it in perf:
            timestamps.append(it.get("timestamp"))
            cpu = it.get("cpu") or {}
            mem = it.get("mem") or {}
            net = it.get("net") or {}
            battery = it.get("battery") or {}
            cores = it.get("cpuCores") or {}
            pe = it.get("pcExtra") or {}
            series["cpu.sysCpu"].append(cpu.get("sysCpu"))
            series["cpu.procCpu"].append(cpu.get("procCpu"))
            series["mem.totalPss"].append(mem.get("totalPss"))
            series["mem.nativeHeap"].append(mem.get("nativeHeap"))
            series["mem.dalvikHeap"].append(mem.get("dalvikHeap"))
            series["mem.javaHeap"].append(mem.get("javaHeap"))
            series["mem.code"].append(mem.get("code"))
            series["mem.stack"].append(mem.get("stack"))
            series["mem.graphics"].append(mem.get("graphics"))
            series["mem.privateOther"].append(mem.get("privateOther"))
            series["mem.system"].append(mem.get("system"))
            series["fps"].append(it.get("fps"))
            series["jank"].append(it.get("jank"))
            series["bigJank"].append(it.get("bigJank"))
            series["jankRate"].append(it.get("jankRate"))
            series["net.rxKBps"].append(net.get("rxKBps"))
            series["net.txKBps"].append(net.get("txKBps"))
            series["gpu"].append(it.get("gpu"))
            series["temperature"].append(it.get("temperature") if it.get("temperature") is not None else battery.get("temperature"))
            series["battery.currentNow"].append(battery.get("currentNow"))
            series["battery.power"].append(battery.get("power"))
            series["battery.level"].append(battery.get("level"))
            series["pid"].append(it.get("pid"))
            series["pcExtra.diskReadKBps"].append(pe.get("diskReadKBps"))
            series["pcExtra.diskWriteKBps"].append(pe.get("diskWriteKBps"))
            series["pcExtra.fpsFloat"].append(pe.get("fpsFloat"))
            usage = cores.get("usage") or []
            for idx, v in enumerate(usage):
                series[f"cpuCores.usage.{idx}"].append(v)
            freq = cores.get("freq") or []
            for idx, v in enumerate(freq):
                series[f"cpuCores.freq.{idx}"].append(v)
        summary = {
            **_fps_summary_fields(series["fps"]),
            "cpuProcAvg": _avg(series["cpu.procCpu"]),
            "memPssAvg": _avg(series["mem.totalPss"]),
            "tempAvg": _avg(series["temperature"]),
        }
    else:
        raise HTTPException(status_code=400, detail={"code": "invalid_schema", "message": "unsupported category"})

    # 采集参数过滤：被移除组的 series 删除、summary 项置 null；meta 记录配置供前端参考
    # （mc 在函数开头已按 payload 计算）
    filter_series_by_metric_config(series, category, mc)
    if mc:
        for k in list(summary.keys()):
            g = SUMMARY_GROUP.get(k)
            if g and not mc.get(g, True):
                summary[k] = None

    content = {
        "timestamp": timestamps,
        "series": series,
        "meta": {"category": category, "metricConfig": mc, "metricOrder": normalize_metric_order(payload)},
    }
    blob = MetricBlob(test_run=test_run, content=json.dumps(content, ensure_ascii=False, allow_nan=False))
    # 保留 null，列表页可稳定读到 fpsAvg / cpuProcAvg / memFootprintAvg 等键
    test_run.summary = json.dumps(summary, ensure_ascii=False, allow_nan=False)
    return test_run, [blob]