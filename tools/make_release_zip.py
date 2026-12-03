"""把构建产物打成 zip。

版本号规范（1.0 → 1.1 → … → 1.10 → 2.0 → … → 2.10 → 3.0 …）由
tools/version_scheme.py 与客户端 src/version-scheme.js 共同定义，两边必须一致。

用法：
    python make_release_zip.py changes <源目录> <输出.zip>   # 只打改动文件
    python make_release_zip.py full    <源目录> <输出.zip>   # 打完整便携版（较大，建议后台跑）
    ... 追加 --app-version=next                             # 按规范递增版本号（并同步源码常量）
    ... 追加 --app-version=1.3                              # 显式指定（补发/重打某个版本）

版本标识写入 <源目录>/collector/resources/version.txt（app.asar 之外），
主进程优先读它，无需重打包 asar。三种取值：
  · 不传参（仅 full）：沿用 src/app-version.js 里的 APP_VERSION，不再按当天日期推断，
    避免又生成日期式版本号、也避免 tag 与包内版本对不上导致误报「新版本」；
    首个序列版本 v1.0 就这样发（源码常量当前为 1.0）。
  · --app-version=next：读当前版本、按 1.10→2.0 规则递增，回写源码常量并写 version.txt，
    同时打印本次应使用的 Release tag（vX.Y）；v1.0 之后的每次发版用它；
  · --app-version=X.Y：严格校验新规范后写 version.txt（只写包内标识，不改源码，
    便于补发历史版本）。日期式（2026.11.02 / 20261102）一律拒绝。

full 模式会剔除「运行期用不到」的体积项（见 PRUNE_PREFIXES / PRUNE_SITE_PKGS /
PRUNE_FLAT_DIRS / PRUNE_SCRIPT_STEMS）。
这些文件仍保留在源目录里（不删本地文件），只是不进发布包 —— 出问题改这里重打即可。
"""
import os
import re
import sys
import time
import zipfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from version_scheme import (  # noqa: E402
    is_valid_version, normalize_version, next_version, to_version_tag,
)

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
APP_VERSION_JS = os.path.join(ROOT, '_client_src', 'app', 'src', 'app-version.js')
APP_VERSION_RE = re.compile(r"(APP_VERSION\s*:\s*')([^']*)(')")
# P0-2：后端 /api/health 返回的版本号也必须在发版时同步，否则永远显示 0.1.0
BACKEND_VERSION_PY = os.path.join(ROOT, 'perfara', 'backend', 'version.py')
BACKEND_VERSION_RE = re.compile(r"^(__version__\s*=\s*['\"])([^'\"]*)(['\"])", re.M)

# 完整便携版里这些是运行期产生的日志/缓存/数据，不进发布包
SKIP_SUFFIX = {
    '.log', '.tmp',
    # SQLite 主库 + WAL 模式（database.py 的 PRAGMA）的 -wal / -shm：
    # 全是运行期数据，绝不能打进发布包（否则等于把别人的数据发出去）。
    # 便携版首次启动会自建空库，无需预置。
    '.db', '.db-wal', '.db-shm', '.db-journal',
    # 2.1 Perfetto 旁路取证的采集产物：capture.perfetto-trace 的
    # os.path.splitext 结果就是 '.perfetto-trace'，后缀匹配可直接命中。
    '.perfetto-trace',
}
# perf.data 不是「扩展名」而是 perf 工具的默认输出文件名：
# os.path.splitext('perf.data') 得到 '.data'，若放进 SKIP_SUFFIX 写成 '.data'
# 会误杀任意 .data 文件；写成整串 'perf.data' 又永远匹配不到（ext 不会等于它）。
# 因此按精确文件名单独剔除，稳妥且不误伤。取证产物一律不进发布包。
SKIP_FILENAMES = {'perf.data'}
SKIP_DIR = {'logs', 'crashDumps', '__pycache__'}
# 只在源目录**顶层**跳过的目录。
# 注意不能放进 SKIP_DIR：`frontend/dist` 是前端构建产物，必须保留。
# 而 perfara/build（PyInstaller 中间产物 37MB）、perfara/dist（22MB 的
# PerfaraServer.exe 副本）只是构建副产物，绝不能进发布包。
# client-patch 是「给旧版 app.asar 打激活移除补丁」的历史说明与补丁文件，
# 激活链路已彻底清除，该目录不再需要随包分发。
SKIP_DIR_ROOT = {'build', 'dist', 'client-patch'}

# ── 发布包体积剔除清单 ──────────────────────────────────────────────────────
# 依据 docs/优化方案-体积与性能.md 的 S1 / S2。
# 均为「运行期零引用」项；本地源目录不做删除，只是不放进 zip。
_PY = 'collector/resources/ios-tools/python'
PRUNE_PREFIXES = (
    # S0：data/ 下**全部**运行期产物，整目录剔除。
    # 只挡 `.db` 不够：`webperf.db.bak-20261023-111846` 这种手工备份后缀不是 .db，
    # 会连库里的测试记录（owner_uid、iOS UDID、采集数据）一起打进发布包。
    # data/ 由 backend.paths.ensure_data_dir() 首次启动自建，无需预置任何文件。
    #
    # 注意：**种子库不在这里**。exe 首次启动用的种子库是编进 PerfaraServer.exe 的
    # `_seed/webperf.db`（见 perfara_server.spec），与本目录的 data/ 无关。
    'data/',
    # _seed/ 是构建期输入（build_exe.bat 把它编进 PerfaraServer.exe），运行期不读；
    # 随包再放一份等于同一个库发两遍。
    '_seed/',
    # S0-④：报告目录里的运行期产物（最近一次 data.js、本地报告库、低谷截图）。
    # 这些文件带着打包机上的绝对路径（截图 url=file:///E:/...）和自测数据；
    # 用户端由「停止采集」自己生成，首次打开时缺失是正常状态。
    # 采集结束生成的 Excel 由下方 PRUNE_FLAT_DIRS 按扩展名整体剔除。
    'collector/resources/reports/data.js',
    'collector/resources/reports/data.json',
    'collector/resources/reports/shots/',
    'collector/resources/reports/history/',
    # 旁路取证片段（Perfetto / simpleperf）。一段 10s 约 1~8MB，且 trace 里带真实
    # 包名、线程名与设备时间线，属于典型的「绝不能随包发出去」的产物。
    # 必须显式整目录剔除：S-04 白名单只拦该层直接子文件（`'/' not in tail`），
    # 嵌套的 traces/xxx.perfetto-trace 会从白名单缝隙里漏过去。
    'collector/resources/reports/traces/',
    # 启动器为子进程准备的运行期临时目录（PyInstaller onefile 的 _MEI 解包产物）。
    # 每次启动都会重建，绝不能打进发布包。
    '.run/',
    # S0-②：测试套件不随包分发（58 条目，含 realdevice/_shots 下的界面截图）。
    # 用户不需要，也没人会在解压后的便携包里跑测试。
    'tests/',
    # S0-③：iOS 开发者镜像（8.46MB）纯死重。
    # 全仓检索 devimage / DeveloperDiskImage：源码、backend、app.asar、内置 Python 的
    # site-packages 均 0 处引用；ios-collector.js 走的是 `ios image auto`（联网下载并挂载）。
    # 且该 dmg 自身已压缩，zip 内几乎不缩（8,464,365 → 8,456,926），8.46MB 原样计入包体。
    'collector/resources/ios-tools/devimages/',
    # S1：27.7MB 的 GPU 采样样例 JSON。全仓无读取代码，ios_gpulow.exe 也不按名读它
    # （二进制内检索无 "lowgpu.json" 字面量，只有模块名 ios_lowgpucounters）。
    'collector/resources/ios-tools/bin/lowgpu.json',
    # S2-①：纯运行期无用
    _PY + '/python/tcl/',            # 9.0MB tkinter 运行时
    _PY + '/python/DLLs/tcl86t.dll',
    _PY + '/python/DLLs/tk86t.dll',
    _PY + '/python/include/',        # 2.3MB C 头文件，运行期无用
    _PY + '/python/libs/',           # 556K 导入库
    _PY + '/python/Lib/idlelib/',
    _PY + '/python/Lib/ensurepip/',
    _PY + '/python/Lib/pydoc_data/',
    _PY + '/python/Lib/venv/',
    _PY + '/python/Lib/test/',
    _PY + '/notebooks/',
    # S2-⑤：内置 Python 随包携带的 psets/pdm 开发期副本里，demo/ 与 tests/
    # 是纯示例与测试，运行期零引用，可安全剔除。
    # ⚠️ 同目录的 ios_device/ 是 collect_ios.py 通过 sys.path.insert 引用的
    # 运行期依赖（51 个 .py），绝不能裁 —— 详见 tools/inventory_package.py 的清点。
    _PY + '/python/Scripts/psets/pdm/demo/',
    _PY + '/python/Scripts/psets/pdm/tests/',
)

# S2-③ / S2-④：按**包名**剔除，而不是写死 `site-packages/uncompyle6/` 这种完整路径。
# 之前写死路径只删掉了包体，`uncompyle6-3.9.3.dist-info/` 和 `Scripts/uncompyle6.exe`
# 都漏在包里（xdis / spark_parser / pip 同样如此，合计约 1.6MB）。
#   - 反编译工具（uncompyle6 / xdis / spark_parser）：pymobiledevice3 运行期不引用
#   - pip：只在装包时用，ensurepip 已剔除，pip 也不再有意义
# 元数据（*-*.dist-info/）与包体同生命周期，包体没了它只剩噪音。
PRUNE_SITE_PKGS = ('uncompyle6', 'xdis', 'spark_parser', 'pip')
# 被剔包对应的控制台启动器（Scripts/*.exe）。这些 exe 只是
# `python.exe -m <pkg>` 的壳，包体已剔除，留着必然报 ModuleNotFoundError。
PRUNE_SCRIPT_STEMS = ('uncompyle6', 'pydisasm', 'spark-parser-coverage', 'pip')

_SP = _PY + '/python/Lib/site-packages/'
_SCRIPTS = _PY + '/python/Scripts/'

# WinPython 启动器（Spyder / VS Code / Jupyter 快捷方式），采集端从不调用。
# 只剔除 `ios-tools/python/` **这一层**的 exe，绝不碰 python/python/python.exe。
# 注意不能用 fnmatch('dir/*.exe')：fnmatch 的 `*` 会跨 `/` 匹配，
# 那样会把 python/python/python.exe 一起剔掉，iOS 采集直接失效。
PRUNE_FLAT_DIRS = {
    _PY + '/': ('.exe',),
    # 报告目录不在这里 —— 它已改成白名单（见下方 REPORTS_ALLOW）。
    # 原来写的是 ('.xlsx', '.xls')，属「扩展名黑名单」：将来新增产物类型
    # （.csv 导出 / .png 低谷截图 / .json 诊断包）不会被拦住，会直接进包。
}

# ── S-04：报告目录改成白名单放行 ───────────────────────────────────────────
# `collector/resources/reports/` 同时是「交付资源目录」和「运行期输出目录」：
# 交付资源只有下面这几个文件，其余全是采集过程写出来的东西（data.js 带真实
# 设备序列号、history/ 是本地报告库、shots/ 是低谷截图、*.xlsx 是导出的表）。
#
# 原来靠三条排除规则（data.js / history/ / *.xlsx）挡住，方向是「黑名单」——
# 只要将来多出一种产物就漏。这里反转成白名单：**只放行下面这几个文件**，
# 其余一律剔除并在打包日志里打一行告警，让「多出来的文件」当场显形。
REPORTS_DIR = 'collector/resources/reports/'
REPORTS_ALLOW = {
    'perf.html',        # 报告页
    'library.html',     # 报告库 / 多报告对比
    'echarts.min.js',   # build_app.py 从 node_modules/echarts/dist 拷入
    'echarts-dark-theme.js',  # 5.x 暗色主题定义，覆盖 6.x 重写后的纯黑内置 dark
    # perf2.html 不在列：源码保留（schema_version_test.js 仍在守卫它的口径版本），
    # 但已停用，不再随包分发（S-03）。
}

# 保守起见不动的东西（写在这里是为了让后来人知道「不是漏了」）：
#   site-packages/setuptools + _distutils_hack + distutils-precedence.pth
#   —— .pth 在解释器启动时就会被 site.py 执行，删 setuptools 而不删 .pth
#   会让每次启动都往 stderr 打 traceback，可能干扰采集输出解析。
#   site-packages/pkg_resources —— 同上，与 setuptools 同生命周期。


SKIP_FILENAMES = SKIP_FILENAMES | {
    # P2-3：弱网引擎的本机身份文件（实例 id + 分享 PIN）。打包机上跑过引擎就会
    # 生成，若随包分发，所有用户共享同一实例 id 和 4 位 PIN。引擎首次运行会
    # 用 secrets 随机生成，剔除后不影响功能。
    'weaknet_settings.json',
}


def pruned(rel):
    """返回剔除原因；None 表示保留。rel 为 posix 风格相对路径。"""
    for pref in PRUNE_PREFIXES:
        if rel == pref or rel.startswith(pref):
            return 'S1/S2 体积剔除'
    # S-04：报告目录走白名单（只放行 REPORTS_ALLOW），必须先于通用规则判断。
    # 只看该层直接子文件：history/ shots/ 已在上面的 PRUNE_PREFIXES 里整目录剔除。
    if rel.startswith(REPORTS_DIR):
        tail = rel[len(REPORTS_DIR):]
        if '/' not in tail and tail not in REPORTS_ALLOW:
            return 'S-04 报告目录非白名单文件'
    for base, exts in PRUNE_FLAT_DIRS.items():
        if rel.startswith(base):
            tail = rel[len(base):]
            if '/' in tail:
                continue          # 只处理该目录下的直接子文件，不跨层
            for ext in exts:
                if tail.lower().endswith(ext):
                    return '运行期产物 / WinPython 启动器剔除'
    # site-packages 下被剔包的包体 + 同名 dist-info（版本号不写死）
    if rel.startswith(_SP):
        tail = rel[len(_SP):]
        for pkg in PRUNE_SITE_PKGS:
            if tail.startswith(pkg + '/'):
                return 'S2 反编译/pip 包体'
            if tail.startswith(pkg + '-') and '.dist-info/' in tail:
                return 'S2 反编译/pip 元数据'
    # 被剔包在 Scripts/ 下的控制台启动器（只看该层直接子文件）
    if rel.startswith(_SCRIPTS):
        tail = rel[len(_SCRIPTS):]
        if '/' not in tail and tail.lower().endswith('.exe'):
            stem = tail[:-4].lower()
            for s in PRUNE_SCRIPT_STEMS:
                if stem == s or stem.startswith(s):
                    return 'S2 反编译/pip 启动器'
    return None


def add(zf, src, mode):
    n = 0
    total = 0
    skipped = 0
    skipped_bytes = 0
    for root, dirs, files in os.walk(src):
        if mode == 'full':
            depth0 = os.path.abspath(root) == os.path.abspath(src)
            skip = set(SKIP_DIR) | (SKIP_DIR_ROOT if depth0 else set())
            dirs[:] = [d for d in dirs if d not in skip]
        for f in sorted(files):
            full = os.path.join(root, f)
            rel = os.path.relpath(full, src).replace('\\', '/')
            if mode == 'full':
                ext = os.path.splitext(f)[1].lower()
                if ext in SKIP_SUFFIX or f.lower() in SKIP_FILENAMES:
                    continue
                reason = pruned(rel)
                if reason:
                    try:
                        skipped_bytes += os.path.getsize(full)
                    except OSError:
                        pass
                    skipped += 1
                    if reason.startswith('S-04'):
                        # 白名单剔除必须看得见：这里每多一条，要么是「交付资源忘了
                        # 加进白名单」，要么是「新增了一种运行期产物」——都得有人确认。
                        print(f'  ⚠ 报告目录剔除（不在白名单）: {rel}')
                    continue
            try:
                zf.write(full, rel, zipfile.ZIP_DEFLATED)
                n += 1
                total += os.path.getsize(full)
            except OSError as e:
                print('  跳过（被占用）:', rel, e)
    return n, total, skipped, skipped_bytes


def read_source_app_version():
    """读 src/app-version.js 里的 APP_VERSION；读不到或格式不对直接中止打包。"""
    try:
        with open(APP_VERSION_JS, encoding='utf-8') as f:
            m = APP_VERSION_RE.search(f.read())
    except OSError as e:
        sys.exit(f'  错误：读不到源码版本常量 {APP_VERSION_JS}: {e}')
    if not m or not is_valid_version(m.group(2)):
        sys.exit(f'  错误：{APP_VERSION_JS} 里的 APP_VERSION 不合新规范（应为 1.0~x.10）')
    return normalize_version(m.group(2))


def write_source_app_version(ver):
    """--app-version=next 时同步源码常量，保证开发态与发布包显示同一版本号。"""
    # newline='' 保留原文件的 CRLF/LF，避免回写时把整个文件换行风格改掉造成全量 diff
    with open(APP_VERSION_JS, encoding='utf-8', newline='') as f:
        text = f.read()
    new_text, n = APP_VERSION_RE.subn(
        lambda m: m.group(1) + ver + m.group(3), text, count=1)
    if n != 1:
        sys.exit('  错误：源码版本常量替换失败，已中止（未写入任何版本号）')
    with open(APP_VERSION_JS, 'w', encoding='utf-8', newline='') as f:
        f.write(new_text)


def write_backend_version(ver):
    """同步 backend/version.py，让 /api/health 与包内版本一致（P0-2）。

    与 write_source_app_version 对称：--app-version=next 递增、--app-version=X.Y
    补发都要写；不写的话健康接口永远返回旧值，启动器探活/运维排查会误判。
    """
    try:
        with open(BACKEND_VERSION_PY, encoding='utf-8', newline='') as f:
            text = f.read()
    except OSError as e:
        sys.exit(f'  错误：读不到后端版本常量 {BACKEND_VERSION_PY}: {e}')
    new_text, n = BACKEND_VERSION_RE.subn(
        lambda m: m.group(1) + ver + m.group(3), text, count=1)
    if n != 1:
        sys.exit('  错误：backend/version.py 版本常量替换失败，已中止')
    with open(BACKEND_VERSION_PY, 'w', encoding='utf-8', newline='') as f:
        f.write(new_text)


def ensure_echarts_asset(src):
    """echarts.min.js 是第三方库（1.1MB）、不入库，干净 checkout 里必然没有。

    以前只校验「文件在不在」，缺了就直接中止，但没告诉人从哪补 —— 实际做法是
    手工从 node_modules 拷一份，换台机器就卡住。这里改成自动补齐：版本由
    `_client_src/app/package.json` 锁定，与 reports/echarts-dark-theme.js 配套。
    """
    dst = os.path.join(src, REPORTS_DIR, 'echarts.min.js')
    if os.path.exists(dst):
        return
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    cand = os.path.join(root, '_client_src', 'app', 'node_modules',
                        'echarts', 'dist', 'echarts.min.js')
    if not os.path.isfile(cand):
        sys.exit('  错误：缺少 reports/echarts.min.js，node_modules 里也没有；'
                 '请先在 _client_src/app 执行 npm ci')
    import shutil
    shutil.copy2(cand, dst)
    print('  已从 node_modules 补入 echarts.min.js（%d B）' % os.path.getsize(dst))


def check_reports_assets(src):
    """白名单是「放行清单」，名字写错就会把交付资源一起挡掉（页面直接 404）。
    打包前先确认这几个文件真的在，缺一个就中止，别等用户打开报告页才发现。"""
    ensure_echarts_asset(src)
    miss = sorted(n for n in REPORTS_ALLOW
                  if not os.path.exists(os.path.join(src, REPORTS_DIR, n)))
    if miss:
        sys.exit('  错误：报告目录白名单里的文件不存在: ' + ', '.join(miss))


def check_binary_assets(src):
    """WeakNet.exe 不入 git，缺件/旧版会让弱网功能静默失效；这里硬校验后再打。"""
    import hashlib
    from release_assets import WEAKNET
    p = os.path.join(src, *WEAKNET['rel'].split('/'))
    if not os.path.isfile(p):
        sys.exit('  错误：缺少弱网引擎 %s（需手工放到位，见 tools/release_assets.py）' % WEAKNET['rel'])
    size = os.path.getsize(p)
    with open(p, 'rb') as f:
        digest = hashlib.sha256(f.read()).hexdigest()
    if size != WEAKNET['size'] or digest != WEAKNET['sha256']:
        sys.exit('  错误：弱网引擎与期望值不符（version=%s, size=%d, sha256=%s）；'
                 '升级后请同步 tools/release_assets.py'
                 % (WEAKNET['version'], size, digest))
    print('  弱网引擎校验通过: %s (%s, %d B)' % (WEAKNET['rel'], WEAKNET['version'], size))


def main():
    mode = sys.argv[1]
    src = sys.argv[2]
    out = sys.argv[3]
    # 可选：把本次发布版本写进包外 version.txt（app.asar 之外，主进程优先读）。
    # 必须在 os.walk 之前写，否则这一版 zip 里没有版本标识、用户会一直看到「新版本」。
    app_ver_arg = ''
    for arg in sys.argv[4:]:
        if arg.startswith('--app-version='):
            app_ver_arg = arg.split('=', 1)[1].strip()

    app_ver = ''
    if app_ver_arg == 'next':
        # 递增前先校验当前源码常量，避免从一个日期式版本号上继续爬。
        app_ver = next_version(read_source_app_version())
        write_source_app_version(app_ver)
        print(f'  版本已递增并同步源码常量: {app_ver}（Release tag 建议用 {to_version_tag(app_ver)}）')
    elif app_ver_arg:
        # 显式指定只写包内标识，不改源码 —— 便于补发 / 重打历史版本。
        if not is_valid_version(app_ver_arg):
            sys.exit(f'  错误：--app-version={app_ver_arg} 不合版本规范。'
                     '应为「主版本.次版本」（1.0~x.10，次版到 10 进位），'
                     '日期式版本号（2026.11.02 / 20261102）已停用；递增请用 --app-version=next')
        app_ver = normalize_version(app_ver_arg)
    elif mode == 'full':
        # 不再按当天日期推断：沿用源码常量，tag 与包内版本天然一致，
        # 也就不会让刚装上新包的用户一直看到「新版本」。
        app_ver = read_source_app_version()

    t0 = time.time()
    if mode == 'full':
        check_reports_assets(src)      # S-04：白名单里的交付资源必须真的存在
        check_binary_assets(src)       # 弱网引擎：缺件/旧版一律中止打包
    os.makedirs(os.path.dirname(out), exist_ok=True)
    if app_ver:
        vf = os.path.join(src, 'collector', 'resources', 'version.txt')
        os.makedirs(os.path.dirname(vf), exist_ok=True)
        with open(vf, 'w', encoding='utf-8') as f:
            f.write(app_ver + '\n')
        print(f'  写入版本标识: {vf} -> {app_ver}')
        write_backend_version(app_ver)
        print(f'  写入后端健康版本: {BACKEND_VERSION_PY} -> {app_ver}')
    if mode == 'full':
        # P0-3：统一发布闸门打包前段（静态守卫 + 依赖审计 + BUILD_MANIFEST）。
        # 必须在版本写入之后：--app-version=next 会先改 app-version.js / version.txt /
        # backend/version.py，提前跑守卫会因三处暂不一致而误报。
        # 任一守卫失败即中止，不再出现「CI 绿但发版漏跑脱敏」的缺口。
        import release_gate
        rc = release_gate.preflight(src)
        if rc:
            sys.exit('  错误：发布闸门（打包前）未通过，已中止打包')
    with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
        n, total, skipped, skipped_bytes = add(zf, src, mode)
    size = os.path.getsize(out)
    print(f'打包完成: {out}')
    print(f'  文件 {n} 个，原始 {total/1048576:.1f}MB -> 压缩后 {size/1048576:.1f}MB '
          f'(压缩率 {(1 - size / max(total, 1)) * 100:.0f}%)，耗时 {time.time() - t0:.0f}s')
    if mode == 'full' and skipped:
        print(f'  体积剔除 {skipped} 个文件 / {skipped_bytes/1048576:.1f}MB'
              f'（S2 内置 Python 裁剪：tcl/include/libs/idlelib/ensurepip/pydoc_data/venv'
              f' + pip/反编译工具包体及元数据 + WinPython 启动器；源目录未删除）')


if __name__ == '__main__':
    main()
