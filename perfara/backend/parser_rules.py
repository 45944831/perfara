"""上传数据解析的共享规则。

规则单独放置，避免校验、series 展开和入库编排各自维护一份字段映射。

采集参数配置（metricConfig）：
  与客户端 renderer/metric-settings.js 的组定义一致。用户在采集界面移除某组参数后：
    · 采集器不再产出该组字段（payload.perf 中相应键缺失）；
    · 本模块把该组的 series 整体删除 → classic 视图 R0() 自动跳过无数据图表组，
      列表/趋势/对比页也不再出现该指标；
    · summary 对应项置 null。
  旧数据无 metricConfig：不过滤，全部展示（向后兼容）。
"""

METRIC_GROUPS = ("fps", "cpu", "mem", "net", "gpu", "temp", "battery", "disk", "events", "proc")

# category → 组 → series 键匹配规则（"xxx." 结尾表示前缀匹配）
METRIC_SERIES_MAP = {
    "android": {
        "fps": ["fps", "jank", "bigJank"],
        "cpu": ["cpu.sysCpu", "cpu.procCpu", "cpuCores."],
        "mem": ["mem."],
        "net": ["net."],
        "gpu": ["gpu"],
        "temp": ["temperature"],
        "battery": ["battery."],
    },
    "ios": {
        "fps": ["fps", "jank", "bigjank"],
        "cpu": ["cpuUsage", "cpuTotalSystem", "cpuTotalUser"],
        "mem": ["physFootprint", "memResidentSize", "memRPrvt", "memRShrd", "memAnon", "memCompressed", "memPurgeable"],
        "disk": ["_diskReadKBps", "_diskWriteKBps"],
        "events": ["_ctxSwitchPs", "_intWakeupsPs", "_vmPageInsPs"],
    },
    "ios_gpu": {
        "gpu": ["Vertex Occupancy", "Fragment Occupancy", "ALU Utilization"],
    },
    "pc": {
        "fps": ["fps", "jank", "bigJank", "jankRate", "pcExtra.fpsFloat"],
        "cpu": ["cpu.sysCpu", "cpu.procCpu", "cpuCores."],
        "mem": ["mem."],
        "net": ["net."],
        "gpu": ["gpu"],
        "temp": ["temperature"],
        "battery": ["battery."],
        "disk": ["pcExtra.diskReadKBps", "pcExtra.diskWriteKBps"],
        "proc": ["pid"],
    },
}

# summary 键 → 参数组（该组被移除时 summary 项置 null）
SUMMARY_GROUP = {
    "fpsAvg": "fps",
    "fpsAvgRaw": "fps",
    "cpuProcAvg": "cpu",
    "memPssAvg": "mem",
    "memFootprintAvg": "mem",
    "tempAvg": "temp",
    "vertexOccAvg": "gpu",
    "fragOccAvg": "gpu",
    "aluUtilAvg": "gpu",
}

