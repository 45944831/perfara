# 构建与发布

发布包必须由构建脚本生成，并通过打包前、打包后两段守卫。

## 构建顺序

```bash
python tools/project.py build asar
python tools/project.py build server
python tools/project.py build frontend verify
python tools/project.py release pre
python tools/make_release_zip.py full perfara release/Perfara_vX.Y.zip --app-version=next
python tools/project.py release post --zip release/Perfara_vX.Y.zip
```

如果改动了 SPA 源码或产物，先按 [frontend/BUILD.md](../perfara/frontend/BUILD.md) 处理构建和五个 patch，再执行 release gate。

## 什么时候需要重建

| 改动 | 需要的动作 |
| --- | --- |
| `_client_src/app/src`、`renderer` | 重建 asar，并跑客户端 / 离线回归 |
| `perfara/backend` | 重建后端 exe，并跑 API / 深度回归 |
| `perfara/collector/resources/reports` | 跑报告相关离线和深度测试 |
| `perfara/frontend` | 验证产物清单；源码存在时重新 build 和 patch |
| 仅文档、测试说明、静态入口 | 不需要重建运行包 |

## 发布前检查

- 版本号、schema 和构建产物来源一致。
- `BUILD_MANIFEST.json`、`SBOM.json` 已生成并进入 zip。
- 脱敏扫描通过，设备数据、绝对路径和本地数据库没有进入包。
- 发布包内没有开发测试目录、运行期数据库或临时报告。
- 发布说明链接到当前状态和测试结果，而不是只链接历史报告。

## 高风险变更

改变采集字段、schema、发布目录或 SPA patch 逻辑时，应单独写决策记录并扩大真机 / 发布包验证范围。本轮协作性改进不触碰这些边界。

