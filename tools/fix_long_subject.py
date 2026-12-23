#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""按 data/long_subject_judge.json 的裁定，修「历史沿革在讲境外的同名事物」。

背景：维基按标题给正文，而景点名经常与境外事物同名 —— 常德「诗墙」拿到的是
荷兰莱顿的诗墙，抚州「梦湖」拿到的是月球上的月海（Lacus Somniorum），
烟台「长岛」拿到的是纽约的长岛，河池「水晶宫」拿到的是 1851 年伦敦的水晶宫。
这些正文一个字不提本地，首句闸门（place_guard.mismatch，只看 80 字）抓不到，
详情页于是挂上一段异国史 —— 比没有沿革更糟。

本工具只做三件事，全部幂等：
    refetch  按裁定里的 title 重抓词条 → 过 long_reject / 本地证据 / 信号三道校验
             → 写回 data/long_db.json
    drop     从库里删掉这条，并把理由写进 data/long_block.json
             （抓取管线读它，避免下次「缺长文」时又把同一篇抓回来）
    keep     什么也不做（人工看过，正文讲的确实是本地）

用法：
    python tools/fix_long_subject.py --dry-run
    python tools/fix_long_subject.py
    python tools/fix_long_subject.py --export      # 改完顺便重切分片
"""
import argparse
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import DATA, load_json, save_json, split_key            # noqa: E402
from place_guard import foreign_signal, long_reject, own_region     # noqa: E402
import fetch_long_desc as F                                         # noqa: E402

JUDGE = os.path.join(DATA, 'long_subject_judge.json')
CACHE = os.path.join(DATA, 'long_db.json')
BLOCK = os.path.join(DATA, 'long_block.json')


def places_of(key, by_name):
    """这个键对应的 [(prov, city), ...]：分城键只认自己那一处，裸名键用同名全部"""
    prov, city, name = split_key(key)
    if prov and city:
        return [(prov, city)], name
    return by_name.get(name, []), name


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--dry-run', action='store_true')
    ap.add_argument('--export', action='store_true', help='改完重切长介绍分片')
    a = ap.parse_args()

    judge = load_json(JUDGE, {})
    db = load_json(CACHE, {})
    block = load_json(BLOCK, {})
    short = load_json(os.path.join(DATA, 'desc_db.json'), {})
    by_name = {}
    for s in load_json(os.path.join(DATA, 'spots_uniq.json'), []):
        by_name.setdefault(s['name'], []).append((s.get('prov', ''), s.get('city', '')))
    ok_set = load_json(os.path.join(DATA, 'long_ok.json'), {})

    refetched = dropped = kept = skipped = 0
    for key, j in judge.items():
        if key.startswith('_') or not isinstance(j, dict):
            continue
        act = j.get('action')
        if act == 'keep':
            kept += 1
            continue
        if act == 'drop':
            if key not in db:
                skipped += 1
                continue
            print('drop   %s ← %s' % (key, j.get('why', '')))
            if not a.dry_run:
                del db[key]
                # 分城键（「台湾|台南|孔庙」）只拉黑这一处：同名的曲阜孔庙正文本来就是
                # 讲曲阜的，按裸名写账本会把曲阜那条一起判成「拉了还在」。
                block[key if '|' in key else split_key(key)[2]] = \
                    '长介绍配到境外的同名事物：' + j.get('why', '')
            dropped += 1
            continue
        if act != 'refetch':
            print('! 未知裁定 %s: %r' % (key, act))
            continue

        title = j.get('title')
        if not title:
            print('! %s 少了 title' % key)
            continue
        own, name = places_of(key, by_name)
        if not own:
            print('! %s 在景点表里找不到，跳过' % key)
            continue
        # 幂等：库里这条已经合格（过闸门、提本地、无境外信号）就不再联网重抓
        cur = db.get(key)
        if cur:
            cur_ok = (not long_reject(cur, own, ok=name in ok_set, name=name)
                      and (j.get('allow_no_anchor')
                           or any(own_region(cur, c, p) for p, c in own))
                      and not foreign_signal(cur, own))
            if cur_ok:
                print('skip   %s 已经换过稿' % key)
                skipped += 1
                continue
        full = F.fetch_full_text(title)
        body = F.build_long(full, name) if full else ''
        if not body:
            print('! %s ← %s 抓不到正文（%d 字），未改动' % (key, title, len(full or '')))
            continue
        # 与短简介重复的开头裁掉（与抓取管线同一套规则）
        st = short.get(key) or short.get(name)
        st = st[0] if isinstance(st, list) and st else (st or '')
        first = st.split('。')[0] if st else ''
        if first and len(first) >= 10:
            i = body.find(first)
            if 0 <= i <= 12:
                body = body[i + len(first):].lstrip('，。、；： ')
        why = long_reject(body, own, ok=name in ok_set, name=name)
        if why:
            print('! %s ← %s 过不了闸门（%s），未改动' % (key, title, why))
            continue
        if not any(own_region(body, c, p) for p, c in own) and not j.get('allow_no_anchor'):
            print('! %s ← %s 正文仍不提本地（%s），未改动' % (key, title, own))
            continue
        sig = foreign_signal(body, own)
        if sig:
            print('! %s ← %s 仍被判为境外（%s），未改动' % (key, title, sig))
            continue
        print('refetch %s ← %s（%d 字）：%s' % (key, title, len(body), body[:40]))
        if not a.dry_run:
            db[key] = body
            block.pop(name, None)          # 旧的人工拉黑理由作废
            block.pop(key, None)
        refetched += 1

    print('重抓 %d / 撤稿 %d / 保留 %d / 跳过 %d' % (refetched, dropped, kept, skipped))
    if a.dry_run:
        print('（dry-run，未写盘）')
        return
    save_json(CACHE, db)
    save_json(BLOCK, block)
    if a.export:
        F.export()
    print('长介绍 %d 条' % len(db))


if __name__ == '__main__':
    main()
