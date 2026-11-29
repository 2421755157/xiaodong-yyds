#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""景点改名：把「泛称裸名」改成真名，并处理旧键上已抓到的资料。

为什么非要改名，而不是只改显示：
    景点名是整条抓取链的检索词。叫「城墙」的景点，百科/图搜必然返回
    「城墙」这个概念本身 —— 拿回来的简介在讲古代防御设施，主图是从泰安
    望泰山，历史沿革是城墙通论。地区的省市校验只能挡住「别省」的照片，
    挡不住「同一个词条的通用概念」，于是页面看上去有字有图，其实全不相干。
    改名后（西安城墙 / 大理古城 / 羌塘草原…）检索词唯一指向本地那处景观，
    资料才是真的。

    旧键上已经抓到的资料不一定都对：改名时逐条判断 —— 讲本地那处的留下
    （迁移到新键），讲概念的、讲同省别处的丢掉（后面重抓）。

清单在 data/spot_renames.json，每条写明旧键、新名、以及五类资料的去留：
    desc / long / img / coords / panorama = "keep" 迁移到新键，"drop" 丢旧键重抓

用法：
    python tools/rename_spots.py --dry-run    # 只看会改什么
    python tools/rename_spots.py             # 执行（幂等：已改过的条目跳过）
"""
import argparse
import glob
import io
import json
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import DATA, ROOT, load_json, save_json

MANIFEST = os.path.join(DATA, 'spot_renames.json')
DATA_FILES = ['desc_db', 'long_db', 'img_db', 'coords', 'panorama_db']


def rename_in_js(old, new, city, dry):
    """在 js/data/*.js 的该城市 spots 数组里把 n: '旧' 换成 n: '新'。

    按「城市块 + spots 数组」定位而不是全文替换：景点名会同时出现在
    简介文案和别的城市里（「古城」在好几个城市都有），全文替换会连文案一起改。
    """
    files = sorted(glob.glob(os.path.join(ROOT, 'js', 'data', '*.js')))
    hits = 0
    for fp in files:
        src = io.open(fp, encoding='utf-8').read()
        m = re.search(r"\{ n: '%s',.*?spots: \[" % re.escape(city), src, re.S)
        if not m:
            continue
        end = src.find('] },', m.end())
        if end < 0:
            continue
        block = src[m.end():end]
        pat = re.compile(r"n: '%s'," % re.escape(old))
        if not pat.search(block):
            continue
        n = len(pat.findall(block))
        if n != 1:
            print('  ! %s 的 %s 里「%s」出现 %d 次，跳过（需人工确认）'
                  % (os.path.basename(fp), city, old, n))
            continue
        block2 = pat.sub("n: '%s'," % new, block, count=1)
        if not dry:
            io.open(fp, 'w', encoding='utf-8').write(src[:m.end()] + block2 + src[end:])
        print('  %s %s/%s: %s → %s' % ('[dry]' if dry else '改名',
                                       city, os.path.basename(fp), old, new))
        hits += 1
    return hits


def old_keys_of(db, prov, city, old):
    """旧名在库里可能同时存在两种键：分城键「省|市|旧」与裸名「旧」。

    2026-11-29 之前，唯一景点存裸名、重名景点才存分城键；改名后两种都要收掉，
    否则前端库会留下一批没有景点引用的死条目（还把图算进站点体积）。
    只收本省本市的键 + 裸名键，避免误删别城同名景点。
    """
    out = []
    for k in db:
        if k == old or k == '%s|%s|%s' % (prov, city, old):
            out.append(k)
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--dry-run', action='store_true')
    args = ap.parse_args()
    dry = args.dry_run

    items = load_json(MANIFEST, {}).get('renames', [])
    if not items:
        print('清单为空：data/spot_renames.json 里没有 renames')
        return

    dbs = {n: load_json(os.path.join(DATA, n + '.json'), {}) for n in DATA_FILES}
    changed = 0

    for it in items:
        key, new = it['key'], it['to']
        prov, city, old = key.split('|')
        print('\n## %s → %s（%s/%s）' % (key, new, prov, city))

        changed += rename_in_js(old, new, city, dry)

        # 新键规则与前端一致：重名景点用「省|市|名」，唯一景点用裸名。
        # 本清单的新名都在全国范围内唯一，因此统一用裸名。
        for db_name in DATA_FILES:
            db = dbs[db_name]
            # 清单里的字段叫 desc/img/long/coords/panorama，库文件名多一个 _db 后缀
            act = it.get(db_name[:-3] if db_name.endswith('_db') else db_name, 'drop')
            olds = [k for k in old_keys_of(db, prov, city, old) if k != new]
            if not olds:
                continue
            if act == 'keep':
                # 有分城键优先迁移分城键的内容，其次裸名键
                src = min(olds, key=lambda k: (k == old))
                if new not in db:
                    db[new] = db[src]
                for k in olds:
                    del db[k]
                extra = [k for k in olds if k != src]
                print('  %-9s 迁移 %s → %s%s' % (
                    db_name, src, new, '（收掉旧键 %s）' % '、'.join(extra) if extra else ''))
            else:
                for k in olds:
                    del db[k]
                print('  %-9s 丢弃 %s（讲的是别的对象，重抓）' % (db_name, '、'.join(olds)))
            changed += 1

    if dry:
        print('\n[dry-run] 未写盘；共 %d 处待改' % changed)
        return
    for n in DATA_FILES:
        save_json(os.path.join(DATA, n + '.json'), dbs[n])
    print('\n完成：%d 处改动（js/data 与 data/*.json 均已写盘）' % changed)


if __name__ == '__main__':
    main()
