#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""收掉「同一处地方在列表里出现两次」与「挂错城市」。

为什么单开一个工具：
    景点列表是按城市手写维护的，同一处景观换个叫法就会出现两条 ——
    「安吉竹海」与「大竹海」都是安吉的中国大竹海，湖州列表里并排两张卡；
    「天池」与「天山天池」都是博格达峰下那座湖，还分属昌吉和乌鲁木齐两座
    城市（天山天池在昌吉州阜康市，乌鲁木齐只是集散地）。这类重复不会报错，
    页面看着也正常，只是同一处风景被数了两遍、点进去还各有一套资料。

两种动作：
    move  把景点改挂到真正所属的城市；可选 replace=某名字 —— 目的城市里
          那条重复的一并顶掉（位置不变，列表顺序不乱）。
    drop  删掉重复/错误的那条，连同它独占的内容键（简介 / 长介绍 / 主图 /
          坐标 / 全景 / 别名 / 人工裁定）。

清单在 data/spot_dedupe.json。删除的名字若仍被别的城市引用，工具会拒绝执行。

用法：
    python tools/dedupe_spots.py --dry-run
    python tools/dedupe_spots.py            # 幂等：已处理过的条目自动跳过
    node tools/build-spot-index.mjs         # 重算 data/spots_uniq.json（本工具会调）
"""
import argparse
import glob
import io
import json
import os
import re
import subprocess
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import DATA, ROOT, load_json, save_json

MANIFEST = os.path.join(DATA, 'spot_dedupe.json')

# 扁平库：名字 / 「省|市|名」两种键
FLAT_DB = ['desc_db', 'long_db', 'long_db_by_name', 'long_markup', 'long_dup',
           'img_db', 'coords', 'panorama_db']
# 嵌套库：删 items 里以景点名为 key 的条目
NESTED_DB = ['spot_alias', 'img_subject_fix', 'img_gallery_block', 'img_gallery_ok']
# 扁平裁定表：key 就是景点名
JUDGE_DB = ['img_subject_ok', 'img_subject_judge']


def js_files():
    return sorted(glob.glob(os.path.join(ROOT, 'js', 'data', '*.js')))


def city_span(src, city):
    """返回该城市 spots 数组的 (起, 止)；找不到返回 None"""
    m = re.search(r"\{ n: '%s',[^\n]*\n\s*spots: \[" % re.escape(city), src)
    if not m:
        return None
    start = m.end()
    end = src.find('] },', start)
    return (start, end) if end > 0 else None


def spot_line(block, name):
    """在 spots 数组文本里找一行 `{ n: '名字', ...},`"""
    pat = re.compile(r"^[ \t]*\{ n: '%s',[^\n]*\},?[ \t]*\n" % re.escape(name), re.M)
    m = pat.search(block)
    return m


def edit_js(act, dry):
    """在 js/data 里落地一条动作；返回改动行数"""
    name = act['name']
    if act['action'] == 'drop':
        city = act['city'].split('|')[1]
        want = None
        for fp in js_files():
            src = io.open(fp, encoding='utf-8').read()
            span = city_span(src, city)
            if not span:
                continue
            m = spot_line(src[span[0]:span[1]], name)
            if not m:
                continue
            a, b = span[0] + m.start(), span[0] + m.end()
            if not dry:
                io.open(fp, 'w', encoding='utf-8').write(src[:a] + src[b:])
            print('  %s删除 %s/%s ← %s' % ('[dry] ' if dry else '',
                                            city, name, os.path.basename(fp)))
            want = True
            break
        return 1 if want else 0

    # move
    src_city = act['from'].split('|')[1]
    dst_city = act['to'].split('|')[1]
    line = None
    for fp in js_files():
        src = io.open(fp, encoding='utf-8').read()
        span = city_span(src, src_city)
        if not span:
            continue
        m = spot_line(src[span[0]:span[1]], name)
        if not m:
            continue
        line = src[span[0] + m.start():span[0] + m.end()]
        if not dry:
            io.open(fp, 'w', encoding='utf-8').write(
                src[:span[0] + m.start()] + src[span[0] + m.end():])
        print('  %s摘出 %s/%s' % ('[dry] ' if dry else '', src_city, name))
        break
    if line is None:
        return 0

    for fp in js_files():
        src = io.open(fp, encoding='utf-8').read()
        span = city_span(src, dst_city)
        if not span:
            continue
        block = src[span[0]:span[1]]
        rep = act.get('replace')
        if rep:
            m = spot_line(block, rep)
            if m:
                a, b = span[0] + m.start(), span[0] + m.end()
                if not dry:
                    io.open(fp, 'w', encoding='utf-8').write(src[:a] + line + src[b:])
                print('  %s%s/%s 顶替掉重复的「%s」'
                      % ('[dry] ' if dry else '', dst_city, name, rep))
                return 1
        # 没有可顶替的：插到数组末尾
        insert = line if line.endswith('\n') else line + '\n'
        at = span[1]
        if not dry:
            io.open(fp, 'w', encoding='utf-8').write(src[:at] + insert + src[at:])
        print('  %s%s/%s 追加到末尾' % ('[dry] ' if dry else '', dst_city, name))
        return 1
    return 0


def known_names():
    """当前 js/data 里还有哪些景点名（用来判断内容键能不能删）"""
    names = set()
    for fp in js_files():
        src = io.open(fp, encoding='utf-8').read()
        names.update(re.findall(r"\{ n: '([^']+)', t:", src))
    return names


def clean_db(names, city_key, dry):
    """删掉这些名字独占的内容键：裸名 + 指定城市的「省|市|名」"""
    keys = set(names)
    remain = known_names() if dry else None
    for n in names:
        keys.add('%s|%s' % (city_key, n))
    touched = []
    for rel in FLAT_DB:
        path = os.path.join(DATA, rel + '.json')
        if not os.path.exists(path):
            continue
        db = load_json(path, {})
        gone = [k for k in keys if k in db]
        if gone:
            for k in gone:
                db.pop(k)
            touched.append('%s -%d' % (rel, len(gone)))
            if not dry:
                save_json(path, db)
    for rel in NESTED_DB:
        path = os.path.join(DATA, rel + '.json')
        if not os.path.exists(path):
            continue
        db = load_json(path, {})
        items = db.get('items')
        if not isinstance(items, dict):
            continue
        gone = [k for k in names if k in items]
        if gone:
            for k in gone:
                items.pop(k)
            touched.append('%s -%d' % (rel, len(gone)))
            if not dry:
                save_json(path, db)
    for rel in JUDGE_DB:
        path = os.path.join(DATA, rel + '.json')
        if not os.path.exists(path):
            continue
        db = load_json(path, {})
        gone = [k for k in names if k in db]
        if gone:
            for k in gone:
                db.pop(k)
            touched.append('%s -%d' % (rel, len(gone)))
            if not dry:
                save_json(path, db)
    if touched:
        print('  内容键：%s' % '，'.join(touched))
    return touched


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--dry-run', action='store_true')
    args = ap.parse_args()
    dry = args.dry_run

    man = load_json(MANIFEST, {})
    items = [x for x in man.get('items', [])
             if isinstance(x, dict) and not str(x.get('name', '')).startswith('_')]
    if not items:
        print('data/spot_dedupe.json 里没有条目')
        return

    before = len(known_names())
    changed = 0
    for act in items:
        print('• %s %s' % (act['action'], act.get('why', '')))
        changed += edit_js(act, dry)

    after = known_names()
    dropped = [x['name'] for x in items if x['action'] == 'drop']
    replaced = [x['replace'] for x in items if x.get('replace')]

    # 名字还被别的城市用着就不许动它的内容键（dry-run 不动文件，按模拟结果算）
    still = [n for n in dropped + replaced if n in after and not dry]
    if still:
        print('  ! 仍被列表引用，跳过内容键清理：%s' % '、'.join(still))
    else:
        city_keys = {}
        for x in items:
            ck = x.get('city') or x.get('to')
            for n in ([x['name']] if x['action'] == 'drop' else []) + ([x['replace']] if x.get('replace') else []):
                city_keys[n] = ck
        for n, ck in city_keys.items():
            clean_db([n], ck, dry)

    if not dry:
        subprocess.check_call(['node', os.path.join(ROOT, 'tools', 'build-spot-index.mjs')],
                              cwd=ROOT)
    print('景点 %d → %d，改动 %d 处%s' % (before, len(after), changed,
                                        '（dry-run）' if dry else ''))


if __name__ == '__main__':
    main()
