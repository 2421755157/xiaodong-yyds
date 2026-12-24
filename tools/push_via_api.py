#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""通过 GitHub Git Data API 推送本地提交（git push 通道不通时的兜底）

背景：本机 github.com 常被代理/防火墙拦死（CONNECT 502 / Empty reply），
      api.github.com 仍然可达。常规 `git push` 走不了时，用 Git Data API
      直接在远端建 blob/tree/commit 并快进 main。

保真：每个提交都按本地 git 对象逐字节重建——
      · 文件内容取 `git cat-file blob`（对象库字节，不是工作区字节：autocrlf 下两者不同）
      · 提交信息保留原始字节（含末尾换行，不能 strip）
      · author / committer 各自的姓名、邮箱、时间分别从提交对象读取
      · 删除的文件也在 tree 里显式标 sha=null 删掉
      这样远端生成的 commit SHA 与本地完全相同，本地/远端不分叉，核对 ref 即相等。
      推送前要求远端 main 是本地 HEAD 的祖先（只做快进，不覆盖远端别人的提交）。

用法：
  python tools/push_via_api.py            # 推送 远端main..HEAD 并更新远端 main
  python tools/push_via_api.py --dry-run  # 只在远端建对象并核对 SHA，不动分支引用
"""
import base64
import datetime
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request

REPO = '2421755157/xiaodong-yyds'
API = 'https://api.github.com'
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def get_cred():
    """从 GCM 取 github.com 凭据"""
    p = subprocess.run(['git', 'credential', 'fill'], input='protocol=https\nhost=github.com\n\n',
                       capture_output=True, text=True, timeout=60, encoding='utf-8')
    user = pw = ''
    for line in p.stdout.splitlines():
        if line.startswith('username='):
            user = line[9:]
        elif line.startswith('password='):
            pw = line[9:]
    return user, pw


def api(method, path, token, data=None, raw=False):
    url = API + path
    body = json.dumps(data).encode('utf-8') if data is not None else None
    req = urllib.request.Request(url, data=body, method=method, headers={
        'Authorization': 'Bearer ' + token,
        'User-Agent': 'workbuddy-push',
        'Accept': 'application/vnd.github+json',
        'Content-Type': 'application/json',
    })
    try:
        with urllib.request.urlopen(req, timeout=120) as r:
            t = r.read()
    except urllib.error.HTTPError as e:
        detail = e.read().decode('utf-8', 'ignore')[:400]
        raise RuntimeError('%s %s → HTTP %s\n%s' % (method, path, e.code, detail))
    return t if raw else json.loads(t.decode('utf-8'))


def git_bytes(*args):
    """跑 git 并拿原始字节（不做任何编码转换/换行处理）"""
    p = subprocess.run(['git'] + list(args), cwd=ROOT, capture_output=True)
    if p.returncode != 0:
        raise RuntimeError('git %s 失败: %s' % (' '.join(args), p.stderr.decode('utf-8', 'ignore').strip()))
    return p.stdout


def git_text(*args):
    return git_bytes(*args).decode('utf-8').strip()


def parse_ident(raw):
    """解析提交对象里的身份行：Name <email> 1798096534 +0800 → API 的 author/committer 对象"""
    who, ts = raw.rsplit(b'> ', 1)
    name, email = who.rsplit(b' <', 1)
    epoch, tz = ts.split()
    sign = -1 if tz[:1] == b'-' else 1
    off = datetime.timedelta(hours=int(tz[1:3]), minutes=int(tz[3:5])) * sign
    dt = datetime.datetime.fromtimestamp(int(epoch), datetime.timezone(off))
    return {'name': name.decode('utf-8'), 'email': email.decode('utf-8'), 'date': dt.isoformat()}


def parse_commit(raw):
    """把 git cat-file commit 的输出拆成：树、父提交、身份、原始 message 字节"""
    head, _, body = raw.partition(b'\n\n')
    tree = None
    parents = []
    ident = {}
    for line in head.split(b'\n'):
        if line.startswith(b'tree '):
            tree = line[5:].decode()
        elif line.startswith(b'parent '):
            parents.append(line[7:].decode())
        elif line.startswith(b'author '):
            ident['author'] = parse_ident(line[7:])
        elif line.startswith(b'committer '):
            ident['committer'] = parse_ident(line[10:])
    if tree is None or 'author' not in ident or 'committer' not in ident:
        raise RuntimeError('提交对象格式异常，缺少必要头部')
    return tree, parents, ident, body.decode('utf-8')


def changed_entries(parent, commit, token):
    """按 diff-tree 的原始输出建 tree_entries：改/增上传 blob，删标 sha=None"""
    raw = git_bytes('diff-tree', '-r', '-z', '--raw', '--no-renames', parent, commit)
    toks = raw.split(b'\0')
    entries = []
    for i in range(0, len(toks) - 1, 2):
        if not toks[i]:
            continue
        meta = toks[i].decode('utf-8').lstrip(':').split()
        path = toks[i + 1].decode('utf-8')
        # meta = [oldmode, newmode, oldsha, newsha, status]
        old_mode, new_mode, new_sha, status = meta[0], meta[1], meta[3], meta[4]
        if status == 'D':
            entries.append({'path': path, 'mode': old_mode, 'type': 'blob', 'sha': None})
            continue
        # 对象库里的原始字节（不是工作区文件：autocrlf 下工作区是 CRLF、库里是 LF）
        content = git_bytes('cat-file', 'blob', new_sha)
        blob = api('POST', '/repos/%s/git/blobs' % REPO, token, {
            'content': base64.b64encode(content).decode('ascii'),
            'encoding': 'base64',
        })
        entries.append({'path': path, 'mode': new_mode, 'type': 'blob', 'sha': blob['sha']})
    return entries


def main():
    dry_run = '--dry-run' in sys.argv[1:]
    user, pw = get_cred()
    if not pw:
        print('取不到凭据')
        return 1
    print('凭据用户: %s' % user)

    head = git_text('rev-parse', 'HEAD')
    ref = api('GET', '/repos/%s/git/ref/heads/main' % REPO, pw)
    remote_sha = ref['object']['sha']
    print('本地 HEAD  : %s' % head)
    print('远端 main  : %s' % remote_sha)

    if head == remote_sha:
        print('远端已是最新，无需推送')
        return 0

    # 远端提交必须已在本地对象库里，且是 HEAD 的祖先：只做快进，绝不覆盖远端
    if subprocess.run(['git', 'cat-file', '-e', remote_sha + '^{commit}'], cwd=ROOT,
                      capture_output=True).returncode != 0:
        print('远端 main（%s）不在本地对象库，先 git fetch 再推' % remote_sha[:10])
        return 1
    if subprocess.run(['git', 'merge-base', '--is-ancestor', remote_sha, head], cwd=ROOT,
                      capture_output=True).returncode != 0:
        print('远端 main 有本地没有的提交，拒绝推送（请先同步远端）')
        return 1

    commits = git_text('rev-list', '--reverse', '%s..HEAD' % remote_sha).splitlines()
    print('待推送提交 %d 个' % len(commits))

    parent_sha = remote_sha
    base_tree = api('GET', '/repos/%s/git/commits/%s' % (REPO, remote_sha), pw)['tree']['sha']
    total_files = 0

    for c in commits:
        tree_local, parents, ident, msg = parse_commit(git_bytes('cat-file', 'commit', c))
        if parents[:1] != [parent_sha]:
            raise RuntimeError('提交 %s 的父提交 %s 与预期 %s 不一致' % (c[:10], parents[:1], parent_sha[:10]))
        entries = changed_entries(parent_sha, c, pw)
        total_files += len(entries)
        if entries:
            tree = api('POST', '/repos/%s/git/trees' % REPO, pw,
                       {'base_tree': base_tree, 'tree': entries})
        else:
            tree = {'sha': base_tree}
        if tree['sha'] != tree_local:
            raise RuntimeError('提交 %s 的 tree 重建后不一致：远端 %s ≠ 本地 %s'
                               % (c[:10], tree['sha'], tree_local))
        # message 保留原始字节（含末尾换行，绝不 strip）；author/committer 分别取
        commit_obj = api('POST', '/repos/%s/git/commits' % REPO, pw, {
            'message': msg,
            'tree': tree['sha'],
            'parents': [parent_sha],
            'author': ident['author'],
            'committer': ident['committer'],
        })
        if commit_obj['sha'] != c:
            raise RuntimeError('提交 %s 重建后 SHA 不一致：远端 %s（branch 未更新）'
                               % (c[:10], commit_obj['sha']))
        print('  commit %s 已重建（%d 个文件变更，SHA 与本地一致）' % (c[:10], len(entries)))
        parent_sha = c
        base_tree = tree['sha']
        time.sleep(0.2)

    if dry_run:
        print('dry-run 完成：共 %d 个文件变更，未更新分支引用' % total_files)
        return 0

    # 快进更新分支引用（force=False：远端若在此期间被别人推进会直接 422，不覆盖）
    api('PATCH', '/repos/%s/git/refs/heads/main' % REPO, pw,
        {'sha': head, 'force': False})
    now = api('GET', '/repos/%s/git/ref/heads/main' % REPO, pw)['object']['sha']
    if now != head:
        raise RuntimeError('远端 main 更新后为 %s，与本地 HEAD %s 不一致' % (now, head))
    print('main 已更新到 %s（与本地 HEAD 一致）' % now)
    subprocess.run(['git', 'update-ref', 'refs/remotes/origin/main', head], cwd=ROOT)
    return 0


if __name__ == '__main__':
    sys.exit(main())
