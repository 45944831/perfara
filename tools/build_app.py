"""Perfara 客户端 app.asar 瘦身打包工具。

背景：源码树 _client_src/app 里带有大量运行期用不到的文件（echarts 全量发行包含
31MB source map、8MB iOS 调试镜像、3.4MB 推广视频、历史 zip 包等），原 pack 会把
它们原样塞进 asar，导致包体 77MB、启动时要解析上千条 header 条目。

本工具在打包时按规则过滤，**不改动源码树**（源码树仍保留完整依赖，便于开发/回滚），
产出体积减少 90%+ 的 app.asar，并打印剔除明细。

用法：
    python build_app.py                     # 打包并部署到 perfara/ 与 Perfara-Portable/
    python build_app.py --dry-run           # 只看会剔除什么、最终体积多少，不写包
    python build_app.py --out <path.asar>   # 只打包到指定路径，不部署
"""
import json
import os
import struct
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, '_client_src', 'app')

# ── 排除规则 ────────────────────────────────────────────────────────────────
# 1) 整个目录（运行期无任何引用，属开发遗留物 / 素材）
EXCLUDE_DIRS = {
    'devimages',    # iOS DeveloperDiskImage.dmg（8.1MB）。iOS 采集走 `ios image auto` 联网挂载，不读本地镜像
    '推广web',       # 推广页素材，含 3.4MB ads.mp4
    'ios脚本',       # iOS 采集脚本源码副本；运行期实际用的是包外 resources/ios-tools/**/Scripts/*.pyc
    'weaknet',      # 弱网工具二进制（10.8MB）。必须在 asar 外，Electron 无法 spawn asar 内文件；
                    # 运行期从 resources/weaknet/WeakNet.exe 拉起
}
# 2) 后缀
EXCLUDE_SUFFIXES = {
    '.map',   # echarts 发行包里的 source map，占 ~31MB
    '.zip',   # perfara.zip / code.zip，历史归档
    '.dmg',
    '.mp4',
    # 开发态报告目录是 _client_src/app/reports/，停止采集会在那里自动生成
    # Perfara_<应用>_<时间>.xlsx（含真机型号、包名与全部采样值）。
    # 打包态才走 resources/reports/；这里不排除就会把开发机的数据打进 asar。
    '.xlsx', '.xls',
}
# 3) 精确相对路径
EXCLUDE_FILES = {
    'psetsdoc.md',
}

# echarts：运行期只用 dist/echarts.min.js（script 标签直引，不走 require）
# 与 theme/dark.js（5.x 暗色主题，覆盖 6.x 重写后的纯黑内置主题，
# 见 renderer/echarts-loader.js）；其余 dist/*.js、lib/、i18n/、extension/、ssr/ 全不需要。
ECHARTS_KEEP = {
    'node_modules/echarts/package.json',
    'node_modules/echarts/index.js',
    'node_modules/echarts/dist/echarts.min.js',
    'node_modules/echarts/dist/package.json',
    'node_modules/echarts/theme/dark.js',
}

# 整包剔除的目录前缀。
# zrender 2.42MB / 255 个文件：dist/echarts.min.js 是 UMD 构建，已把 zrender
# 打进去了；全仓检索无 require('zrender')，4 个渲染页也只用 script 标签引
# echarts.min.js，所以运行期零引用。
EXCLUDE_PREFIXES = (
    'node_modules/zrender/',
    # 运行期数据：报告库历史（每次采集自动归档）。开发机上的 history/ 里是
    # 真机调试产生的报告（含设备名/包名/测试数据），绝不能打进发布包。
    # 打包后运行时目录是 resources/reports（app.isPackaged 分支），与 asar 无关，
    # 且 history/index.json 不存在时会按空数组处理，剔除不影响功能。
    'reports/history/',
    # 截图缓存（跑报告时生成），同理属运行期产物
    'reports/shots/',
    # 开发态「停止采集」写出的本轮数据（打包态不读 asar 内 reports/）
    'reports/data.js',
    'reports/data.json',
)


def rel_posix(full):
    return os.path.relpath(full, SRC).replace('\\', '/')


def is_excluded(rel):
    """返回剔除原因；None 表示保留。仅对文件调用。"""
    parts = rel.split('/')
    if parts[0] in EXCLUDE_DIRS:
        return '目录 ' + parts[0]
    for pref in EXCLUDE_PREFIXES:
        if rel.startswith(pref):
            return '目录 ' + pref.rstrip('/').split('/')[-1]
    # node_modules 按白名单放行：运行期只用 ECHARTS_KEEP 里这几个文件（4 个渲染页
    # 用 script 标签直引 echarts，全仓没有第三方 require）。
    # 为什么是白名单：npm install 会把 devDependencies 的整棵依赖树铺进来
    # （electron / playwright-core / undici / @types / semver …，上千个文件、几十 MB），
    # 按黑名单逐个挡，下次新增一个 devDependency 就又漏进包里。这里只认 KEEP。
    if parts[0] == 'node_modules' and len(parts) > 1:
        if rel in ECHARTS_KEEP:
            return None
        return 'node_modules 非运行期依赖'
    if rel in EXCLUDE_FILES:
        return '文档'
    ext = os.path.splitext(rel)[1].lower()
    if ext in EXCLUDE_SUFFIXES:
        return '后缀 ' + ext
    return None


def dir_size(full):
    """统计目录内所有文件的总大小（被整个剔除的目录用于报告）。"""
    total = 0
    for root, _dirs, names in os.walk(full):
        for n in names:
            try:
                total += os.path.getsize(os.path.join(root, n))
            except OSError:
                pass
    return total


def collect():
    kept, dropped = [], []
    for root, dirs, names in os.walk(SRC, topdown=True):
        dirs.sort()
        rel_root = rel_posix(root)
        depth0 = rel_root == '.'
        # 顶层目录整体剔除：不再递归，但要统计体积写进报告
        if depth0:
            remain = []
            for d in dirs:
                if d in EXCLUDE_DIRS:
                    dropped.append((d + '/', dir_size(os.path.join(root, d)), '目录 ' + d))
                else:
                    remain.append(d)
            dirs[:] = remain
        for n in sorted(names):
            full = os.path.join(root, n)
            rel = rel_posix(full)
            reason = is_excluded(rel)
            (dropped if reason else kept).append((rel, os.path.getsize(full), reason))
    return kept, dropped


def pack(files, out_asar):
    """按给定清单打包（offset 顺序分配，格式与 Electron asar 一致）。"""
    tree = {}
    blobs = []
    offset = 0
    for rel, size, _ in sorted(files, key=lambda x: x[0]):
        full = os.path.join(SRC, rel)
        node = tree
        parts = rel.split('/')
        for p in parts[:-1]:
            node = node.setdefault(p, {'files': {}})['files']
        node[parts[-1]] = {'size': size, 'offset': str(offset)}
        offset += size
        blobs.append(full)

    js = json.dumps({'files': tree}, separators=(',', ':'), ensure_ascii=False).encode('utf-8')
    L = len(js)
    with open(out_asar, 'wb') as f:
        f.write(struct.pack('<I', 4))
        f.write(struct.pack('<I', 8 + L))
        f.write(struct.pack('<I', 4 + L))
        f.write(struct.pack('<I', L))
        f.write(js)
        for b in blobs:
            with open(b, 'rb') as g:
                while True:
                    chunk = g.read(1024 * 1024)
                    if not chunk:
                        break
                    f.write(chunk)
    return len(blobs), offset


def human(n):
    for u in ('B', 'KB', 'MB', 'GB'):
        if n < 1024 or u == 'GB':
            return f'{n:.0f}{u}' if u == 'B' else f'{n:.1f}{u}'
        n /= 1024.0


def sync_pc_bytecode():
    """构建时统一重编 PC 采集脚本的 .pyc。

    pyc 在 asar 之外（collector/resources/ios-tools/.../Scripts/），所以这一步
    不影响 asar 内容，只是保证「源码 → 运行期字节码」不会漂移。
    2026-11-26：内置解释器与系统解释器 magic 错配曾让修复静默不生效，
    因此重编失败改为中断构建，不再靠运行期回退兜底。
    """
    try:
        import compile_pc_collector as cpc
        rc = cpc.main()
        if rc != 0:
            raise SystemExit('PC 采集脚本重编失败（rc=%s），请检查解释器版本与 magic' % rc)
    except SystemExit:
        raise
    except Exception as e:  # 缺源文件 / 无写权限
        raise SystemExit('PC 采集脚本重编跳过：%s' % e)


def main():
    # 前置依赖：干净 clone 后 node_modules 不存在，echarts 会静默从报告里消失。
    echarts = os.path.join(SRC, 'node_modules', 'echarts', 'dist', 'echarts.min.js')
    if not os.path.isfile(echarts):
        raise SystemExit('缺少 %s；请先在 _client_src/app 执行 npm ci' % echarts)
    args = sys.argv[1:]
    dry = '--dry-run' in args
    # CI 用 --no-pyc 从源码构建一份临时 asar 做一致性校验：内置 python 的
    # Scripts 目录不入 git，CI 里无法重编 .pyc；pyc 在 asar 之外，不影响校验。
    no_pyc = '--no-pyc' in args
    out = None
    if '--out' in args:
        out = args[args.index('--out') + 1]

    # 统一重编放在 collect() 之前：pyc 不在源码树内，但必须与本次源码同步
    if not dry and not no_pyc:
        sync_pc_bytecode()

    kept, dropped = collect()
    ksize = sum(s for _, s, _ in kept)
    dsize = sum(s for _, s, _ in dropped)
    total = ksize + dsize

    print('=' * 62)
    print(f'源码树    {human(total)}  ({len(kept) + len(dropped)} 个文件)')
    print(f'打进包    {human(ksize)}  ({len(kept)} 个文件)')
    print(f'剔除      {human(dsize)}  ({len(dropped)} 个文件, {dsize * 100.0 / max(total, 1):.1f}%)')
    print('-' * 62)
    by_reason = {}
    for _, s, reason in dropped:
        by_reason.setdefault(reason, [0, 0])
        by_reason[reason][0] += 1
        by_reason[reason][1] += s
    for reason, (cnt, size) in sorted(by_reason.items(), key=lambda x: -x[1][1]):
        print(f'  {reason:<22} {cnt:>5} 个  {human(size):>9}')
    print('=' * 62)

    if dry:
        return

    dest = out or os.path.join(ROOT, '_asar_build', 'app.asar')
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    n, size = pack(kept, dest)
    print(f'已打包 -> {dest}  ({n} 个文件, {human(size)})')

    if out:
        return

    targets = [
        os.path.join(ROOT, 'perfara', 'collector', 'resources', 'app.asar'),
        os.path.join(ROOT, 'Perfara-Portable', 'collector', 'resources', 'app.asar'),
    ]
    import shutil
    for t in targets:
        if os.path.exists(os.path.dirname(t)):
            shutil.copyfile(dest, t)
            print(f'已部署 -> {t}')

    # 构建后立即自检：源码与 asar 漂移（漏重打）必须当场暴露，不能等到发版后才发现。
    import subprocess
    guard = os.path.join(ROOT, 'tools', 'check_asar_sync.py')
    if os.path.isfile(guard):
        rc = subprocess.call([sys.executable, guard])
        if rc:
            raise SystemExit('asar 一致性守卫失败，请检查上面的 diff 列表')


if __name__ == '__main__':
    main()
