#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""用百科缓存（data/baike_api_db.json）回填漏掉的短简介 / 长介绍。

为什么需要：
    现役文字源有两路：维基词条（早期抓的）+ 百科 openapi（补缺口用）。
    补齐工具 fill_missing_desc.py 走网络重抓，命中后只写 desc_db；而另一些
    词条早就因为图搜（同一个 openapi 返回 title/abstract/imgs 一起）躺在
    baike_api_db.json 里，却从没被并进简介库：还有 13 处景点卡只能显示手写
    一句话，26 处详情页「历史沿革」整节空着。另有 13 处短简介挂的是同名
    行政区/寺庙/垃圾场的词条（「石梅湾垃圾场」「龙宫镇」「绵山镇」…），
    卡片上赫然是别的定义，而缓存里正好有这处景区本身的准确摘要。

做法：
    不联网，只吃本地缓存。每处是否采用、是否替换旧简介，全部由人工裁定表
    data/baike_backfill.json 决定：
      desc      {键: {"why": ..., "old": 旧简介前缀（替换时才写）}}
      long      {键: {"why": ...}}
      reject    {"desc": {键: 原因}, "long": {键: 原因}}
    工具按账本逐条落库并再次过 place_guard 闸门；同一份候选筛选逻辑也给
    check_integrity.py 第 54 项复用（新增可回填候选没裁定会报红）。
    键规则只认 common.spot_key（重名景点「省|市|名」，唯一景点裸名）。

用法：
    python tools/fill_baike_cache.py --dry-run
    python tools/fill_baike_cache.py
    python tools/fetch_descriptions.py --export-only
    python tools/fetch_long_desc.py --export-only
"""
import argparse
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import (DATA, NOISE_PAREN, PINYIN_PAREN, dup_names, pick_keyed,  # noqa: E402
                    load_json, save_json, spot_key)
from fetch_descriptions import desc_ok                                       # noqa: E402
from place_guard import intro_repeat, long_reject                            # noqa: E402
from trim_trunc_tail import normalized as tail_normalized                    # noqa: E402

LEDGER = os.path.join(DATA, 'baike_backfill.json')
LONG_MIN = 140


def desc_text(v):
    """简介库的一条：新格式 [正文, 词条名]，老格式纯字符串"""
    if isinstance(v, list):
        return v[0] if v else ''
    return v or ''


def abs_of(baike, name):
    """缓存里这处景点的百科摘要；没有/抓失败返回空串"""
    b = baike.get(name) or {}
    if not b.get('ok'):
        return ''
    return (b.get('abs') or '').strip()


def normalize_long(text):
    """长介绍入库前的统一清洗：与 fetch_long_desc.export 的注音/拉丁括号剔除同一套"""
    return PINYIN_PAREN.sub('', NOISE_PAREN.sub('', text)).strip()


def spot_index(spots):
    """{键: 景点}，键规则与导出/前端同一份 common.spot_key"""
    dup = dup_names(spots)
    return {spot_key(s, dup): s for s in spots}, dup


def desc_candidates(spots, desc_db, baike, dup, block, rejected):
    """缺短简介、且缓存摘要今天仍能过全部闸门的候选 [(spot, key, abs, baike_entry)]"""
    out = []
    for s in spots:
        if pick_keyed(desc_db, s, dup) is not None:
            continue
        a = abs_of(baike, s['name'])
        if not a:
            continue
        if not desc_ok(a, s['name'], s.get('city', ''), s.get('prov', '')):
            continue
        key = spot_key(s, dup)
        if s['name'] in block or key in block or s['name'] in rejected or key in rejected:
            continue
        out.append((s, key, a, baike[s['name']]))
    return out


def long_candidates(spots, long_db, baike, dup, dropped, long_block):
    """缺长介绍、缓存摘要够长且过闸门（且明确落在本市）的候选"""
    out = []
    for s in spots:
        if pick_keyed(long_db, s, dup) is not None:
            continue
        a = abs_of(baike, s['name'])
        if len(a) < LONG_MIN:
            continue
        if long_reject(a, [(s.get('prov', ''), s.get('city', ''))], name=s['name']):
            continue
        if not desc_ok(a[:400], s['name'], s.get('city', ''), s.get('prov', '')):
            continue
        key = spot_key(s, dup)
        if s['name'] in dropped or key in dropped or s['name'] in long_block or key in long_block:
            continue
        if s.get('city', '') not in a:
            continue
        out.append((s, key, a, baike[s['name']]))
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--dry-run', action='store_true')
    args = ap.parse_args()

    spots = load_json(os.path.join(DATA, 'spots_uniq.json'), [])
    desc_db = load_json(os.path.join(DATA, 'desc_db.json'), {})
    long_db = load_json(os.path.join(DATA, 'long_db.json'), {})
    baike = load_json(os.path.join(DATA, 'baike_api_db.json'), {})
    ledger = load_json(LEDGER, {})
    by_key, dup = spot_index(spots)

    errors = []
    desc_add = desc_replace = long_add = 0

    # ── 短简介：缺失补上 / 明确写错对象且账本带 old 前缀的替换 ──
    for key, ent in (ledger.get('desc') or {}).items():
        s = by_key.get(key)
        if not s:
            errors.append('desc 账本键不在景点表：%s' % key)
            continue
        a = abs_of(baike, s['name'])
        if not a:
            errors.append('desc %s 缓存无摘要' % key)
            continue
        if not desc_ok(a, s['name'], s.get('city', ''), s.get('prov', '')):
            errors.append('desc %s 摘要未过地域闸门' % key)
            continue
        cur = desc_text(desc_db.get(key))
        if cur == a or cur == tail_normalized(a):
            continue                                   # 已回填（含省略号残尾裁过的版本）
        old = ent.get('old') or ''
        if cur:
            if not (old and cur.startswith(old)):
                errors.append('desc %s 已有内容且不符合 old 前缀，拒绝覆盖' % key)
                continue
            desc_replace += 1
        else:
            if old:
                errors.append('desc %s 标了 old 但库里为空' % key)
                continue
            desc_add += 1
        b = baike[s['name']]
        if not args.dry_run:
            desc_db[key] = [a, b.get('title') or s['name']]
        print('  desc %s %s（%d 字）' % ('替换' if cur else '新增', key, len(a)))

    # ── 长介绍：只给已有短简介且两段不重复的景点补 ──
    for key, ent in (ledger.get('long') or {}).items():
        s = by_key.get(key)
        if not s:
            errors.append('long 账本键不在景点表：%s' % key)
            continue
        a = normalize_long(abs_of(baike, s['name']))
        if len(a) < LONG_MIN:
            errors.append('long %s 摘要过短或缺失' % key)
            continue
        if long_reject(a, [(s.get('prov', ''), s.get('city', ''))], name=s['name']):
            errors.append('long %s 未过长介绍闸门' % key)
            continue
        if not desc_ok(a[:400], s['name'], s.get('city', ''), s.get('prov', '')):
            errors.append('long %s 未过简介闸门' % key)
            continue
        if s.get('city', '') not in a:
            errors.append('long %s 正文未提本市' % key)
            continue
        st = desc_text(desc_db.get(key))
        if not st:
            errors.append('long %s 缺短简介，先补简介再考虑长介绍' % key)
            continue
        if intro_repeat(a, st):
            errors.append('long %s 与短简介整句重复' % key)
            continue
        if long_db.get(key) in (a, tail_normalized(a)):
            continue                                   # 已回填（含省略号残尾裁过的版本）
        if key in long_db:
            errors.append('long %s 已有别的长介绍，拒绝覆盖' % key)
            continue
        if not args.dry_run:
            long_db[key] = a
        long_add += 1
        print('  long 新增 %s（%d 字）' % (key, len(a)))

    if errors:
        print('账本与数据不一致 %d 处：' % len(errors))
        for e in errors:
            print('  ✗', e)
        return 1

    if args.dry_run:
        print('[dry-run] 短简介新增 %d / 替换 %d，长介绍新增 %d' % (desc_add, desc_replace, long_add))
        return 0

    if desc_add or desc_replace:
        save_json(os.path.join(DATA, 'desc_db.json'), desc_db)
    if long_add:
        save_json(os.path.join(DATA, 'long_db.json'), long_db)
    print('已回填：短简介新增 %d / 替换 %d，长介绍新增 %d' % (desc_add, desc_replace, long_add))
    if desc_add or desc_replace:
        print('下一步：python tools/fetch_descriptions.py --export-only')
    if long_add:
        print('下一步：python tools/fetch_long_desc.py --export-only')
    return 0


if __name__ == '__main__':
    sys.exit(main())
