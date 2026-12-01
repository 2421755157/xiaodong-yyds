#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""裁掉长介绍里「简介已经说过」的那一段

背景：详情页是「简介」在上、「历史沿革」在下。维基词条只有段首那一段时，
fetch_long_desc 把同一段话同时塞进了两个库 —— 简介取前 400 字，长介绍取
「去掉首句之后的正文」。于是一屏里同一段话出现两次：

    海昏侯  简介 403 字，历史沿革 360 字，恰好是简介的后 360 字
    翁基    简介 403 字，历史沿革 351 字，同上
    京娘湖  长介绍开头 61 字 = 简介全文，之后才接「因宋太祖…得此名」
    故宫    长介绍开头 46 字 = 简介末句，之后才接「位于北京中轴线中心…」

用户往下滑以为有新内容，读到一半发现是重播；占掉的还是详情页最值钱的那块版面。
统计口径见 tools/check_integrity.py 第 30 项。

判定只认**整句**重复（place_guard.intro_repeat）：
  · 整条长介绍都在简介里   → 零新信息，整条删掉（详情页不再显示这一节）
  · 整句重复后还有新内容   → 只裁掉重复的前缀，剩下的从整句开头起读
  · 重复停在半句处（「…古代城市，」）→ 不动。下刀会把句子切瘸，宁可不裁。
裁掉的原文连同字数记进 data/long_dup.json，可复查可回滚。

用法：
    python tools/trim_dup_long.py --dry-run   # 只看会怎么处理
    python tools/trim_dup_long.py             # 处理并重新导出分片
"""
import argparse
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import DATA, load_json, save_json          # noqa: E402
from place_guard import intro_repeat, long_reject       # noqa: E402
from fetch_long_desc import export_chunks               # noqa: E402

CACHE = os.path.join(DATA, 'long_db.json')
DESC = os.path.join(DATA, 'desc_db.json')
SPOTS = os.path.join(DATA, 'spots_uniq.json')
OK_CACHE = os.path.join(DATA, 'long_ok.json')
BLOCK_CACHE = os.path.join(DATA, 'desc_block.json')
LONG_BLOCK_CACHE = os.path.join(DATA, 'long_block.json')
BOOK = os.path.join(DATA, 'long_dup.json')
KEEP = os.path.join(DATA, 'long_dup_keep.json')


def desc_text(entry):
    """简介库的一条：新格式是 [正文, 词条名]，老格式是纯字符串"""
    if isinstance(entry, list):
        return entry[0] if entry else ''
    return entry or ''


def places_by_name():
    m = {}
    for s in load_json(SPOTS, []):
        m.setdefault(s['name'], []).append((s.get('prov', ''), s.get('city', '')))
    return m


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--dry-run', action='store_true', help='只报告，不改数据')
    a = ap.parse_args()

    db = load_json(CACHE, {})
    desc = load_json(DESC, {})
    if not db:
        print('长介绍库为空，无事可做')
        return 1

    places = places_by_name()
    ok_set = load_json(OK_CACHE, {})
    blocked = load_json(BLOCK_CACHE, {})
    long_block = load_json(LONG_BLOCK_CACHE, {})

    drops, trims, skipped = [], [], []
    for key in sorted(db):
        body = db[key]
        if not isinstance(body, str) or not body:
            continue
        hit = intro_repeat(body, desc_text(desc.get(key)))
        if not hit:
            continue
        act, cut, rest = hit
        if act == 'trim':
            # 裁掉的往往正是「本市/本省」出现的那一句（「…位于河北省秦皇岛市…」），
            # 裁完再跑地域闸门会判成「首句讲的是别处」。内容本身没错，只是证据没了，
            # 这种就保持原样 —— 宁可留着重复，也不能因为一次裁剪把正文判成脏数据删掉。
            name = key.split('|')[-1]
            own = [(key.split('|')[0], key.split('|')[1])] if key.count('|') == 2 \
                else places.get(name, [])
            if long_reject(rest, own, ok=name in ok_set, blocked=name in blocked,
                           name=name, long_block=long_block.get(name)):
                skipped.append((key, cut))
                continue
        (drops if act == 'drop' else trims).append((key, cut, rest))

    total = len(drops) + len(trims)
    print('长介绍 %d 条：整条重复 %d、只重复开头 %d，合计 %d'
          % (len(db), len(drops), len(trims), total))
    for key, cut, _ in drops[:15]:
        print('  删  %-22s 重复 %3d 字（整条都在简介里）' % (key, cut))
    for key, cut, rest in trims[:15]:
        print('  裁  %-22s 裁掉 %3d 字，剩 %4d 字：%s'
              % (key, cut, len(rest), rest[:34]))
    if total > 15:
        print('  …（其余略，--dry-run 不写盘）')
    if skipped:
        print('  另有 %d 条裁完会丢掉本市地名证据（地域闸门会判红），保持原样：%s'
              % (len(skipped), '、'.join(k for k, _ in skipped[:6])))
    if a.dry_run:
        print('\n--dry-run：未改动任何文件')
        return 0

    book = load_json(BOOK, {})
    keep = load_json(KEEP, {})
    for key, cut in skipped:
        keep[key] = '裁掉重复的前 %d 字会连带删掉正文里唯一的本市地名，'\
                    '地域闸门（long_reject）会判成「讲的是别处」；内容本身没错，保持原样' % cut
    if not total:
        save_json(KEEP, keep)
        print('无需处理（%d 条保持原样的已登记）' % len(keep))
        return 0
    for key, cut, _ in drops:
        book[key] = {'action': 'drop', 'cut': cut, 'text': db[key]}
        db.pop(key, None)
        keep.pop(key, None)
    for key, cut, rest in trims:
        book[key] = {'action': 'trim', 'cut': cut, 'text': db[key]}
        db[key] = rest
        keep.pop(key, None)
    save_json(BOOK, book)
    save_json(KEEP, keep)
    buckets = export_chunks(db)
    print('\n已处理 %d 条 → 长介绍剩 %d 条，分片导出 %s'
          % (total, len(db), ', '.join('%d:%d' % (i, len(b)) for i, b in enumerate(buckets))))
    print('裁掉的原文与字数存在 %s，可复查' % BOOK)
    return 0


if __name__ == '__main__':
    sys.exit(main())
