#!/usr/bin/env python3
"""服务端默认不启用万能 UID 的守卫测试。

uid 由调用方自报且服务无鉴权；若内置超管 UID，任何请求方都能拿到全库权限。
本测试用子进程隔离环境变量，分别验证「默认关闭」与「显式开启」两条路径。
"""
import os
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
PERFARA = os.path.abspath(os.path.join(HERE, '..', '..'))

SNIPPET = (
    'from backend.auth_deps import is_super_uid, resolve_uid; '
    'print(is_super_uid("perfara-super-test"), is_super_uid("perfara123"))'
)


def run(env_value):
    env = dict(os.environ)
    if env_value is None:
        env.pop('PERFARA_SUPER_UID', None)
    else:
        env['PERFARA_SUPER_UID'] = env_value
    out = subprocess.check_output([sys.executable, '-c', SNIPPET], cwd=PERFARA, env=env)
    return out.decode('utf-8', 'replace').strip()


def main():
    passed = failed = 0

    def check(name, cond, detail=''):
        nonlocal passed, failed
        if cond:
            passed += 1
            print('  PASS ' + name)
        else:
            failed += 1
            print('  FAIL ' + name + (' -> ' + str(detail) if detail else ''))

    check('默认没有万能 UID（perfara-super-test 只是普通 uid）', run(None) == 'False False', run(None))
    check('显式设置后该 UID 才成为超管', run('perfara-super-test') == 'True False', run('perfara-super-test'))
    check('显式设置为空等价于禁用', run('') == 'False False', run(''))

    print('RESULT: %d passed, %d failed' % (passed, failed))
    return 1 if failed else 0


if __name__ == '__main__':
    sys.exit(main())
