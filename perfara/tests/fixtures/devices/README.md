# 设备原始样本库

这里存放**真机 `adb shell` 的原始输出**，用于在无设备环境下回放采集链路。

与 `realdevice/_real_android.json` 的区别：

| 文件 | 内容 | 能验证什么 |
| --- | --- | --- |
| `_real_android.json` | 采集后的指标 JSON | 报告渲染、图表、导出 |
| 本目录 | `dumpsys` / `/proc` / `settings` 的原始 stdout | 解析器、指标算法、采集降级 |

## 目录结构

```text
devices/
  <brand>-<model>-<android>-<hz>/
    meta.json          # 设备信息 + 通道到样本文件的映射
    fps_1.txt          # dumpsys SurfaceFlinger --timestats -dump（第 1 次）
    fps_2.txt          # 同上，间隔 ≥1s（增量才有意义）
    cpu_1.txt          # /proc/stat + /proc/<pid>/stat + 频率
    cpu_2.txt
    meminfo.txt        # dumpsys meminfo + /proc/meminfo + /proc/<pid>/status
    thermal.txt        # dumpsys thermalservice
    battery.txt        # dumpsys battery + current_max/current_now
    display.txt        # dumpsys display
    net_1.txt          # /proc/net/dev
    net_2.txt
    framestats.txt     # dumpsys gfxinfo <pkg> framestats
    exit_info.txt      # dumpsys activity exit-info <pkg>
```

`meta.json` 的 `samples` 字段声明通道到文件的映射；缺哪个通道就跳过哪项，
不会把「没录」误判成「解析失败」。

```json
{
  "schema": 1,
  "source": "real-device",
  "device": {
    "serial": "<DEVICE_SERIAL>",
    "brand": "Generic",
    "model": "AndroidDevice",
    "android": "13",
    "sdk": 33,
    "refreshRate": 120,
    "resolution": "1080x2400"
  },
  "app": { "package": "com.example.app" },
  "samples": {
    "fps": ["fps_1.txt", "fps_2.txt"],
    "cpu": ["cpu_1.txt", "cpu_2.txt"],
    "meminfo": "meminfo.txt",
    "thermal": "thermal.txt",
    "battery": "battery.txt",
    "display": "display.txt",
    "framestats": "framestats.txt",
    "exitInfo": "exit_info.txt"
  }
}
```

`source` 取值：

- `real-device`：真机录制，回放时做数值范围断言；
- `seed`：从仓库既有测试常量或公开取证整理，只做「不崩、结构完整」烟雾断言，
  不冒充某台具体设备。

## 录制

```bash
# 列出设备
python tools/record_device_samples.py --list

# 录制（默认输出到 fixtures/devices/<brand>-<model>-<android>-<hz>/）
python tools/record_device_samples.py --device <serial> --package com.example.app

# 指定输出目录 / 采样间隔
python tools/record_device_samples.py --device <serial> --package com.example.app \
  --out perfara/tests/fixtures/devices/seed-a13-120 --interval 1.2
```

录制脚本会自动脱敏：设备序列号、包名（含系统组件包名）、UID、应用私有路径、
真实品牌 / 型号 / 设备代号。dumpsys 里的纳秒时间戳（`Stats since:` / framestats
单调时钟列）是解析器必需数据，保留不算设备标识。**不要手工把未脱敏样本入库。**

## 回放

```bash
node perfara/tests/deep/device_sample_replay_test.js
```

新增设备样本后无需改测试代码，回放脚本会遍历本目录下所有含 `meta.json` 的子目录。
