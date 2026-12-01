"""发布包内二进制资产的期望值（可入库的真值源）。

WeakNet.exe 被 .gitignore 排除，不在 git 里，因此发布前必须靠这里的
SHA-256 / 体积校验，防止打包时静默缺件或混入旧版引擎。
升级引擎时：替换本地 exe → 更新下面三个常量 → 跑 make_release_zip.py full。
"""
WEAKNET = {
    'rel': 'collector/resources/weaknet/WeakNet.exe',
    'version': '1.1.22',
    'size': 10911325,
    'sha256': '91569f6f6ca9d67753d5cfe6f114e39dd6506e39a0c2c6ef16558c38b8b303c9',
}
