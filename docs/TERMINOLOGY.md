# 术语与命名

| 术语 | 约定含义 |
| --- | --- |
| Perfara | 产品名称和当前仓库名称 |
| PerfAndroid / `perfandroid` | 历史代码或兼容命名，修改时不要顺手全量重命名 |
| collector | 设备和 PC 指标采集层，随发布包提供运行资源 |
| report | 单次采集生成的 HTML 报告及其数据 |
| library | 本地报告库和多报告对比页面 |
| SPA | 外部 Vue/Vite 前端源码构建出的单页应用产物 |
| asar | Electron 客户端资源包，通常由 `tools/build_app.py` 生成 |
| schema version | 报告数据口径版本；采集字段或算法改变时需要评估是否升级 |
| SKIP | 因环境、设备或可选产物缺失而未执行，不等于通过 |
| smoke zip | 用于发布包快速回归的本地 zip，由 `PERFARA_SMOKE_ZIP` 指定 |

历史命名保持兼容，若需要改变产品展示名称、文件名或可执行文件名，必须单独评估升级和发布风险。

