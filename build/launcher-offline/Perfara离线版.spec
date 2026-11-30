# -*- mode: python ; coding: utf-8 -*-


a = Analysis(
    ['../../tools/launcher_client.py'],
    pathex=[],
    binaries=[],
    datas=[],
    hiddenimports=[],
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=[],
    noarchive=False,
    optimize=0,
)
pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    a.binaries,
    a.datas,
    [],
    name='Perfara离线版',
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,  # 与 perfara/*.spec 统一：UPX 会让杀软误报，服务端/启动器都不用
    upx_exclude=[],
    runtime_tmpdir=None,
    console=False,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
)
