#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""长介绍「讲的是不是境外的同名事物」体检。

为什么单独一个工具：维基按标题给正文，景点名与境外事物同名时就会串味 ——
常德「诗墙」→ 荷兰莱顿的诗墙、抚州「梦湖」→ 月球月海（Lacus Somniorum）、
烟台「长岛」→ 纽约长岛、河池「水晶宫」→ 1851 年伦敦的水晶宫、
榆林「波浪谷」→ 美国犹他州狼丘的 The Wave。这些正文一个字不提本地，
首句闸门（只看 80 字、只认「位于/是 + 国名」）全放行。

判定分两层：
    place_guard.foreign_signal  只产出**候选**（可外包：全文没有本地证据 +
                                开头 200 字出现境外事物），会误报边境/涉外题材；
    data/long_subject_judge.json 逐条**裁定**（keep / refetch / drop）。

本工具保证「候选集里没有漏审的条目」，并核对已裁定的条目确实落地了：
    · keep     正文仍在库里（撤掉就说明这份裁定过期了）；
    · refetch  正文在库里、且能通过闸门、且提到了本地（allow_no_anchor 除外）；
    · drop     库里没有这条，且 data/long_block.json 记着理由（防止管线抓回来）。

用法：
    python tools/audit_long_subject.py            # 列候选 + 报违规，有违规退出码 1
    python tools/audit_long_subject.py --list     # 只列候选
"""
import argparse
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import DATA, load_json, split_key                       # noqa: E402
from place_guard import foreign_signal, long_block_reason, long_reject, own_region  # noqa: E402

JUDGE = os.path.join(DATA, 'long_subject_judge.json')
DB = os.path.join(DATA, 'long_db.json')


def _tables():
    db = load_json(DB, {})
    by_name = {}
    for s in load_json(os.path.join(DATA, 'spots_uniq.json'), []):
        by_name.setdefault(s['name'], []).append((s.get('prov', ''), s.get('city', '')))
    return db, by_name


def places_of(key, by_name):
    prov, city, name = split_key(key)
    if prov and city:
        return [(prov, city)], name
    return by_name.get(name, []), name


def candidates():
    """{键: 可疑原因} —— 全文没有本地证据、开头却在讲境外/天体"""
    db, by_name = _tables()
    out = {}
    for key, text in db.items():
        if not isinstance(text, str) or not text:
            continue
        own, _ = places_of(key, by_name)
        why = foreign_signal(text, own)
        if why:
            out[key] = why
    return out


def violations():
    """裁定与数据对不上的地方（空列表 = 干净）"""
    db, by_name = _tables()
    judge = {k: v for k, v in load_json(JUDGE, {}).items()
             if not k.startswith('_') and isinstance(v, dict)}
    ok_set = load_json(os.path.join(DATA, 'long_ok.json'), {})
    block = load_json(os.path.join(DATA, 'long_block.json'), {})
    bad = []

    for key, why in candidates().items():
        if key not in judge:
            bad.append('%s 落进候选集但没有裁定（%s）' % (key, why))

    for key, j in judge.items():
        act = j.get('action')
        own, name = places_of(key, by_name)
        if act == 'refetch':
            text = db.get(key)
            if not text:
                bad.append('%s 裁定为换稿，但库里没有这条正文' % key)
                continue
            why = long_reject(text, own, ok=name in ok_set, name=name)
            if why:
                bad.append('%s 换稿后仍过不了闸门（%s）' % (key, why))
            elif not any(own_region(text, c, p) for p, c in own) and not j.get('allow_no_anchor'):
                bad.append('%s 换稿后正文仍不提本地（%s）' % (key, own))
            elif foreign_signal(text, own):
                bad.append('%s 换稿后仍是境外题材（%s）' % (key, foreign_signal(text, own)))
        elif act == 'drop':
            if key in db:
                bad.append('%s 裁定为撤稿，但库里还在' % key)
            elif not long_block_reason(block, key):
                bad.append('%s 撤稿后没在 long_block.json 记理由（管线会再抓回来）' % key)
        elif act == 'keep':
            if key not in db:
                bad.append('%s 裁定为保留，但库里没有这条（裁定已过期）' % key)
        else:
            bad.append('%s 的 action 不认识：%r' % (key, act))
    return bad


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--list', action='store_true')
    a = ap.parse_args()
    cand = candidates()
    _, by_name = _tables()
    print('长介绍 %d 条，候选 %d 条' % (len(load_json(DB, {})), len(cand)))
    for key, why in sorted(cand.items()):
        own, _ = places_of(key, by_name)
        print('  · %s %s — %s' % (key, own[0] if own else '', why))
    if a.list:
        return
    bad = violations()
    if bad:
        print('\n%d 个问题：' % len(bad))
        for b in bad:
            print('  ! ' + b)
        sys.exit(1)
    print('裁定与数据一致：0 个问题')


if __name__ == '__main__':
    main()
