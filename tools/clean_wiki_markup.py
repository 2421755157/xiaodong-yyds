#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""清掉长介绍里残留的维基排版标记

背景：详情页的「历史沿革」是纯文本（textContent 输出），而正文取自维基词条全文，
小节标题仍是「== 名称 ==」。抓取时只按「整行等于参考资料」截断，带 = 包装的标题
既不是整行等值、又常和后一段挤在同一行，于是原样进了库：

    盘山     …被称为无终山。== 盘山风景 == == 参考资料 == [编] 《钦定古今图书集成…》
    丛台公园 …碑刻。。==== 武灵丛台 ====武灵丛台距今已有2000多年历史…
    大足石刻 …夜间守护。=== 宝顶山摩崖造像 ===宝顶山石刻位于大足城区东北15公里…

用户点开「展开全文」看到的就是这些等号和书目清单。清洗规则见 common.clean_wiki_sections
（抓取管线 fetch_long_desc.build_long 用的是同一份，新数据入库即干净）。

用法：
    python tools/clean_wiki_markup.py --dry-run   # 只看会怎么处理
    python tools/clean_wiki_markup.py             # 清洗并重新导出分片
"""
import argparse
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import DATA, clean_wiki_sections, load_json, save_json   # noqa: E402
from place_guard import long_block_reason, long_reject                # noqa: E402
from fetch_long_desc import export_chunks                            # noqa: E402

CACHE = os.path.join(DATA, 'long_db.json')
DESC = os.path.join(DATA, 'desc_db.json')
SPOTS = os.path.join(DATA, 'spots_uniq.json')
OK_CACHE = os.path.join(DATA, 'long_ok.json')
BLOCK_CACHE = os.path.join(DATA, 'desc_block.json')
LONG_BLOCK_CACHE = os.path.join(DATA, 'long_block.json')
BOOK = os.path.join(DATA, 'long_markup.json')
MIN_KEEP = 60        # 与 fetch_long_desc 的入库门槛一致：短于这个字数的正文没有独立价值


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
    if not db:
        print('长介绍库为空，无事可做')
        return 1

    places = places_by_name()
    ok_set = load_json(OK_CACHE, {})
    blocked = load_json(BLOCK_CACHE, {})
    long_block = load_json(LONG_BLOCK_CACHE, {})

    changed, drops, kept, skipped = [], [], [], []
    for key in sorted(db):
        body = db[key]
        if not isinstance(body, str) or not body:
            continue
        out = clean_wiki_sections(body)
        if out == body:
            continue
        # 清完不足门槛 → 这一节本来就没有可读内容，整条撤掉
        if len(out) < MIN_KEEP:
            drops.append((key, len(body), len(out)))
            continue
        name = key.split('|')[-1]
        own = [(key.split('|')[0], key.split('|')[1])] if key.count('|') == 2 \
            else places.get(name, [])
        if long_reject(out, own, ok=name in ok_set, blocked=name in blocked,
                       name=name, long_block=long_block_reason(long_block, key)):
            # 裁掉的部分正好是本市地名的唯一出处时，闸门会判成「讲的是别处」。
            # 内容没错，只是证据没了：保持原样并记账，宁可留标记也不删正文。
            kept.append((key, len(body) - len(out)))
            continue
        changed.append((key, len(body), len(out), out))

    print('长介绍 %d 条：清洗 %d、清完过短撤掉 %d、保持原样 %d'
          % (len(db), len(changed), len(drops), len(kept)))
    for key, before, after, out in changed[:12]:
        print('  清  %-20s %4d → %4d 字 | %s' % (key, before, after, out[-42:]))
    for key, before, after in drops[:6]:
        print('  撤  %-20s %4d → %4d 字（清完只剩标记，没有正文）' % (key, before, after))
    if len(changed) > 12:
        print('  …（其余略，--dry-run 不写盘）')
    if kept:
        print('  另有 %d 条裁完会丢掉本市地名证据（地域闸门会判红），保持原样：%s'
              % (len(kept), '、'.join(k for k, _ in kept[:6])))

    if a.dry_run:
        print('\n--dry-run：未改动任何文件')
        return 0

    book = load_json(BOOK, {})
    if not changed and not drops:
        print('\n无需处理（%d 条保持原样的已跳过不记账）' % len(kept))
        return 0
    for key, before, after, out in changed:
        book[key] = {'action': 'clean', 'before': before, 'after': after, 'text': db[key]}
        db[key] = out
    for key, before, after in drops:
        book[key] = {'action': 'drop', 'before': before, 'after': after, 'text': db[key]}
        db.pop(key, None)
    save_json(BOOK, book)
    save_json(CACHE, db)
    buckets = export_chunks(db)
    print('\n已处理 %d 条 → 长介绍剩 %d 条，分片导出 %s'
          % (len(changed) + len(drops), len(db),
             ', '.join('%d:%d' % (i, len(b)) for i, b in enumerate(buckets))))
    print('清洗前的原文存在 %s，可复查可回滚' % BOOK)
    return 0


if __name__ == '__main__':
    sys.exit(main())
