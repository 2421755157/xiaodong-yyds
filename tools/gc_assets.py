#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""孤儿资产清理：把 img/ 下「没人引用」的图连同指向它们的账本条目一起收掉。

为什么需要：
  抓图/换图/改名的过程会不断留下两类垃圾 ——
    · 图本身：换掉的旧主图、被撤景点的图、旧封面的原图、以及由它们派生出来的
      img/card/*.webp 与 img/thumb/baike/*@240.webp（这两类是按源图文件名拼出来
      的，源图一死它们就永远没人再请求）；
    · 账本条目：data/img_db.json / card_webp.json / cover_webp.json /
      baike_img_local.json 里还留着指向这些文件的记录。
  2026-12-11 实测 360 个无人引用的文件、14.7MB，其中 289 个（10.5MB）连账本都
  不需要它们了。留着不只是占仓库体积：巡检/审计脚本顺着 img_db 读到的是一堆
  早已不上线的记录，判断"某处有没有主图"时会看到并不存在的那一张。

怎么判定「有人引用」（KEEP 四条，缺一不可）：
  1) 运行时导出层里出现过（js/ 与 index.html 里的 img/ 路径），
     以及由它派生出的 card / thumb 变体路径；
  2) 是某个**仍在用**的变体的源图（card_webp/cover_webp 账本里的 src）——
     重新编码变体时还要读它；
  3) 挂在 data/img_db.json 的 u 上（还没导出、或重名裸名键暂不导出的原图，
     属于"下载好了，将来还要用"）；
  4) 是 data/cover_cache.json 记着的封面原图（改选图时用它复核，免得重搜）。
  其余一律算孤儿。删之前还会做一次反向核验：候选文件的名字如果在任何**不打算
  一起清理**的文本文件里出现过，就停下来不删（宁可漏，不可错杀）。

用法：
  python tools/gc_assets.py              # 只体检（默认 dry-run），打印分组与明细
  python tools/gc_assets.py --check      # 只判有没有孤儿，有则退出码 1（巡检用）
  python tools/gc_assets.py --apply      # 真删：先清账本条目，再删文件，写 manifest
  python tools/gc_assets.py --apply --keep img/baike/xxx.jpg   # 临时保留（可多次）

manifest：data/img_gc.json（删了什么、多大、清掉多少账本条目）
"""
import io
import json
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
IMG = os.path.join(ROOT, 'img')
DATA = os.path.join(ROOT, 'data')
MANIFEST = os.path.join(DATA, 'img_gc.json')

# 代码里出现的图片路径。只认 img/ 开头（外链走 CDN，不归这里管）。
IMG_RE = re.compile(r'img/[A-Za-z0-9_./@%\-]+\.(?:jpe?g|png|webp|svg)', re.I)
BAIKE_RE = re.compile(r'img/baike/(.+)\.(jpe?g|png|webp)$', re.I)
# 有两档宽度的卡片变体（tools/card_webp.py / cover_webp.py）：
# img/card/x.webp ↔ img/card/x-320.webp、img/cover/pv-h.webp ↔ img/cover/pv-h-320.webp
SMALL_OK = re.compile(r'^img/(card|cover)/[^/]+\.webp$')

# 扫描「引用」的文本范围：前端代码与页面。js/vendor 也扫 —— 多扫只会多保留。
CODE_GLOBS = ('js', 'index.html')
# 会被本工具一并清理的账本（反向核验时不算"提到"）
LEDGERS = ('card_webp.json', 'cover_webp.json', 'detail_webp.json', 'baike_img_local.json')


def load_json(path, default=None):
    try:
        return json.load(io.open(path, encoding='utf-8'))
    except (OSError, ValueError):
        return {} if default is None else default


def dump_json(path, obj, style='indent1'):
    """按文件原本的写法回写，别把整本账本重排一遍（否则 diff 里全是格式噪声）。

    style：
      indent0  —— 每个键各占一行、不缩进（card_webp.json 就是这样写的）
      compact  —— 整个对象一行（cover_webp.json / baike_img_local.json）
      indent1  —— 本工具新写的文件（img_gc.json）
    """
    tmp = path + '.tmp'
    kw = dict(ensure_ascii=False)
    if style == 'indent0':
        kw['indent'] = 0
    elif style == 'compact':
        kw['separators'] = (', ', ': ')
    else:
        kw['indent'] = 1
        kw['sort_keys'] = True
    with io.open(tmp, 'w', encoding='utf-8', newline='\n') as f:
        json.dump(obj, f, **kw)
        f.write('\n')
    os.replace(tmp, path)


LEDGER_STYLE = {
    'card_webp.json': 'indent0',
    'cover_webp.json': 'compact',
    'detail_webp.json': 'indent0',
    'baike_img_local.json': 'compact',
}


def code_files():
    out = []
    for sub in CODE_GLOBS:
        p = os.path.join(ROOT, sub)
        if os.path.isfile(p):
            out.append(p)
            continue
        for dp, _dirs, fns in os.walk(p):
            for fn in fns:
                if fn.endswith(('.js', '.mjs', '.css', '.html')):
                    out.append(os.path.join(dp, fn))
    return out


def runtime_refs():
    """导出层真正会请求的路径（含按文件名派生的 card / thumb / 320 小档变体）。"""
    refs = set()
    for p in code_files():
        try:
            s = io.open(p, encoding='utf-8', errors='ignore').read()
        except OSError:
            continue
        refs.update(IMG_RE.findall(s))
    # 派生变体：源路径决定变体路径（js/spot-images.js 的 cardVariant / detailVariant、
    # js/thumb.js 的 thumbUrl 各抄了一条同样的规则，这里跟它们对齐）
    for r in list(refs):
        m = BAIKE_RE.match(r)
        if m:
            refs.add('img/card/%s.webp' % m.group(1))
            refs.add('img/detail/%s.webp' % m.group(1))
            refs.add('img/thumb/baike/%s@240.webp' % m.group(1))
    # 320 小档：js/img-srcset.js 只按 "-320.webp" 拼路径，不读账本 —— 1x 屏会
    # 真的请求它，所以它跟 640 档一样必须算"有人引用"，否则会被当成孤儿删掉。
    for r in list(refs):
        if SMALL_OK.match(r) and not r.endswith('-320.webp'):
            refs.add(r[:-len('.webp')] + '-320.webp')
    return refs


def keep_set(refs=None):
    refs = runtime_refs() if refs is None else refs
    keep = set(refs)
    card = load_json(os.path.join(DATA, 'card_webp.json'))
    cover = load_json(os.path.join(DATA, 'cover_webp.json'))
    detail = load_json(os.path.join(DATA, 'detail_webp.json'))
    # 仍在用的变体，其源图要留（重编码时读它）
    for led in (card, cover, detail):
        for k, v in led.items():
            if k in refs and isinstance(v, dict) and v.get('src'):
                keep.add(v['src'])
    # img_db 里的原图：还没导出 / 重名裸名键暂不上线，但属于"已下载待用"
    for v in load_json(os.path.join(DATA, 'img_db.json')).values():
        if isinstance(v, dict) and v.get('u'):
            keep.add(v['u'])
            # 主图的 240px 缩略图也要留：巡检/单测守着「每张本地主图都有缩略图」
            # 这条不变量（详情页「同城别处」那排格的取图规则也按文件名派生），
            # 只留主图会把缩略图判成孤儿 —— 2026-12-11 首跑就踩了这个坑（37 张）。
            m = BAIKE_RE.match(v['u'])
            if m:
                keep.add('img/thumb/baike/%s@240.webp' % m.group(1))
            # 图组里的站内补充图（tools/localize_gallery_imgs.py 转的 BMP → WebP）：
            # 导出前 js/ 里还没有它们，只认 runtime_refs 会把刚转好的图判成孤儿。
            for u in (v.get('extra') or []):
                if isinstance(u, str) and u.startswith('img/'):
                    keep.add(u)
    # 封面缓存记着的原图（改选图时复核用）
    for v in load_json(os.path.join(DATA, 'cover_cache.json')).values():
        if isinstance(v, dict) and v.get('file'):
            keep.add(v['file'])
    return keep


def disk_files():
    out = []
    for dp, _dirs, fns in os.walk(IMG):
        for fn in fns:
            full = os.path.join(dp, fn)
            rel = os.path.relpath(full, ROOT).replace(os.sep, '/')
            out.append((rel, os.path.getsize(full)))
    return out


def audit(keep=None, extra_keep=()):
    """返回 (候选列表, 保留集合)。候选 = 磁盘上有、但四条 KEEP 都不认的文件。"""
    keep = keep_set() if keep is None else keep
    keep = set(keep) | set(extra_keep)
    cand = [(rel, size) for rel, size in disk_files()
            if rel not in keep and rel.startswith('img/')]
    return sorted(cand, key=lambda x: -x[1]), keep


def surprise_mentions(cand):
    """反向核验：候选名是否还出现在「不会一起清理」的文本里。

    会一起清理的：img/ 本身（当然）、以及本工具要改的四个账本。
    其余任何文本文件（data 里别的账本、tools、README、js…）提到它就停下来。
    """
    names = {os.path.basename(p) for p, _ in cand}
    if not names:
        return []
    hits = []
    for dp, dirs, fns in os.walk(ROOT):
        dirs[:] = [d for d in dirs if d not in ('.git', 'img', 'node_modules', '__pycache__')]
        for fn in fns:
            if fn in LEDGERS or fn == 'img_gc.json':
                continue
            p = os.path.join(dp, fn)
            if os.path.getsize(p) > 4 * 1024 * 1024:
                continue
            try:
                s = io.open(p, encoding='utf-8', errors='ignore').read()
            except OSError:
                continue
            for n in names:
                if n in s:
                    hits.append((os.path.relpath(p, ROOT).replace(os.sep, '/'), n))
    return hits


def prune_ledgers(deleted):
    """把指向已删文件的账本条目一起收掉，返回每本清了多少条。"""
    refs = runtime_refs()
    gone = set(deleted)
    pruned = {}
    p = os.path.join(DATA, 'card_webp.json')
    card = load_json(p)
    keep_card = {k: v for k, v in card.items() if k in refs and k not in gone}
    pruned['card_webp'] = len(card) - len(keep_card)
    if len(keep_card) != len(card):
        dump_json(p, keep_card, LEDGER_STYLE['card_webp.json'])

    p = os.path.join(DATA, 'cover_webp.json')
    cover = load_json(p)
    keep_cover = {k: v for k, v in cover.items() if k in refs and k not in gone}
    pruned['cover_webp'] = len(cover) - len(keep_cover)
    if len(keep_cover) != len(cover):
        dump_json(p, keep_cover, LEDGER_STYLE['cover_webp.json'])

    p = os.path.join(DATA, 'detail_webp.json')
    detail = load_json(p)
    keep_detail = {k: v for k, v in detail.items() if k in refs and k not in gone}
    pruned['detail_webp'] = len(detail) - len(keep_detail)
    if len(keep_detail) != len(detail):
        dump_json(p, keep_detail, LEDGER_STYLE['detail_webp.json'])

    p = os.path.join(DATA, 'baike_img_local.json')
    local = load_json(p)
    keep_local = {k: v for k, v in local.items()
                  if v not in gone and os.path.exists(os.path.join(ROOT, v))}
    pruned['baike_img_local'] = len(local) - len(keep_local)
    if len(keep_local) != len(local):
        dump_json(p, keep_local, LEDGER_STYLE['baike_img_local.json'])
    return pruned


def selftest():
    """判据自检：真被引用的文件不能被当成孤儿，孤立的探针必须被抓到。"""
    refs = runtime_refs()
    probe_ref = sorted(r for r in refs if r.startswith('img/baike/'))
    if not probe_ref:
        return False
    keep = keep_set(refs)
    if probe_ref[0] not in keep:
        return False
    # 派生变体也必须认（cardVariant / thumbUrl 的规则）
    src = probe_ref[0]
    m = BAIKE_RE.match(src)
    if m:
        if 'img/card/%s.webp' % m.group(1) not in keep:
            return False
        if 'img/detail/%s.webp' % m.group(1) not in keep:
            return False
        if 'img/thumb/baike/%s@240.webp' % m.group(1) not in keep:
            return False
        # 320 小档（1x 屏 srcset 选的），由 640 档路径派生
        if 'img/card/%s-320.webp' % m.group(1) not in keep:
            return False
    # 凭空造一条引用不存在的路径，必须判为孤儿
    fake = 'img/baike/__gc_probe_not_exist__.jpg'
    if fake in keep:
        return False
    # img_db 里的原图必须被保留（还没导出/暂不上线的那批），
    # 连同它的 240px 缩略图（单测/巡检的不变量：每张本地主图都有缩略图）
    for v in load_json(os.path.join(DATA, 'img_db.json')).values():
        if isinstance(v, dict) and v.get('u'):
            if v['u'] not in keep:
                return False
            m = BAIKE_RE.match(v['u'])
            if m and 'img/thumb/baike/%s@240.webp' % m.group(1) not in keep:
                return False
            for u in (v.get('extra') or []):
                if isinstance(u, str) and u.startswith('img/') and u not in keep:
                    return False
    return True


def main(argv):
    apply_ = '--apply' in argv
    check_only = '--check' in argv
    keeps = [argv[i + 1] for i, a in enumerate(argv) if a == '--keep' and i + 1 < len(argv)]

    if not selftest():
        print('判据自检失败：引用闭合算错了，不删任何东西')
        return 2

    cand, keep = audit(extra_keep=keeps)
    if not cand:
        print('没有孤儿资产：img/ 下每个文件都能追到引用或账本')
        return 0
    total = sum(s for _, s in cand)
    print('孤儿资产 %d 个、%.2f MB（kept %d 条引用）' % (len(cand), total / 1048576, len(keep)))
    by_dir = {}
    for rel, size in cand:
        d = rel.rsplit('/', 1)[0]
        n, b = by_dir.get(d, (0, 0))
        by_dir[d] = (n + 1, b + size)
    for d, (n, b) in sorted(by_dir.items(), key=lambda kv: -kv[1][1]):
        print('  %-18s %4d 个 %7.2f MB' % (d, n, b / 1048576))
    for rel, size in cand[:10]:
        print('    %7.1f KB  %s' % (size / 1024, rel))

    hits = surprise_mentions(cand)
    if hits:
        print('\n⚠ 有 %d 处「不在清理范围内」的文本提到了这些文件，停止：' % len(hits))
        for f, n in hits[:10]:
            print('    %s 提到 %s' % (f, n))
        print('  确认无误后把这些文件加进 --keep，或把对应账本纳入清理范围。')
        return 1

    if check_only and not apply_:
        print('\n提示：python tools/gc_assets.py --apply 清理')
        return 1
    if not apply_:
        print('\n(dry-run，未改动任何文件)')
        return 0

    deleted = []
    for rel, size in cand:
        p = os.path.join(ROOT, rel.replace('/', os.sep))
        if not os.path.exists(p):
            continue
        os.remove(p)
        deleted.append({'p': rel, 'b': size})
    pruned = prune_ledgers([d['p'] for d in deleted])

    old = load_json(MANIFEST) if os.path.exists(MANIFEST) else {}
    man = {
        'ts': __import__('time').strftime('%Y-%m-%d %H:%M:%S'),
        'deleted': deleted,
        'bytes': sum(d['b'] for d in deleted),
        'pruned': pruned,
        'runs': int(old.get('runs', 0)) + 1,
        'totalBytes': int(old.get('totalBytes', 0)) + sum(d['b'] for d in deleted),
    }
    dump_json(MANIFEST, man)
    print('\n已删 %d 个、%.2f MB；账本清理：%s'
          % (len(deleted), man['bytes'] / 1048576,
             '、'.join('%s %d 条' % (k, v) for k, v in pruned.items())))
    print('manifest：data/img_gc.json（累计 %.2f MB）' % (man['totalBytes'] / 1048576))
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
