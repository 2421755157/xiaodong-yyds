#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""清掉长介绍末尾粘着的「外部链接 / 参考资料」栏残渣

背景：维基全文里「外部链接 / 参考」小节的条目，被抽成纯文本后会粘在正文最后，
详情页「历史沿革」展开全文就能看到。2026-12-31 全量扫出 98 条，分四类：

    官方链接   …免费开放。天涯海角官网海南省政府旅游网（中文）天涯海角旅游景点介绍…
    书目文献   …全国重点文物保护单位。（清）兰浦原著…《景德镇陶录图说》山东画报出版社2005年ISBN…
    图注参见   …镇名由来…（参见香港日占时期行政区划）。
    古籍条目   …主峰海拔816.8米。《钦定古今图书集成·方舆汇编·山川典·江郎山部》，出自陈梦雷《古今图书集成》。

其中 25 条「《钦定古今图书集成》」是同一套模板（全是山岳词条），已写成通用规则
common.GJT_TAIL，clean_wiki_sections 入库前就会抹掉（只认贴到文本结尾的那一段，
正文中间提到这套书的不受影响）。其余 73 条格式各不相同，逐条人工核定了截断点，
记在 data/long_ref_trim.json（每条留：截掉的原文 cut、理由 why、裁完字数 after、
结尾 tail 便于校验漂移）。本工具做两件事：

    1) 按账本精确截断（只认「当前文本以 cut 结尾」，对不上就报错不动手）；
    2) 对账本外的条目再扫一遍通用规则，有漏网的新残渣自动补记入账。

幂等：处理过的条目不再匹配 cut，也不会再被通用规则命中。

用法：
    python tools/clean_wiki_refs.py --dry-run   # 只看会怎么改
    python tools/clean_wiki_refs.py             # 写库并重新导出分片
"""
import argparse
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import DATA, GJT_TAIL, load_json, save_json   # noqa: E402
from fetch_long_desc import export_chunks                 # noqa: E402

CACHE = os.path.join(DATA, 'long_db.json')
BOOK = os.path.join(DATA, 'long_ref_trim.json')
END_OK = '。！？）”』】…'


def tidy_keep(keep):
    """裁掉残渣后把收尾收拾干净：去掉悬空的逗号/冒号，缺句号补一个。"""
    keep = keep.rstrip().rstrip('，、；：,;:')
    if keep and keep[-1] not in END_OK:
        keep += '。'
    return keep


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--dry-run', action='store_true', help='只报告，不改数据')
    a = ap.parse_args()

    db = load_json(CACHE, {})
    book = load_json(BOOK, {})
    if not db or not book:
        print('长介绍库或账本为空，无事可做')
        return 1

    changed, already, drift, extra = [], [], [], []
    for key in sorted(book):
        ent = book[key]
        body = db.get(key)
        if not isinstance(body, str):
            drift.append((key, '库里没有这条'))
            continue
        cut = ent['cut']
        if body.endswith(cut):
            keep = tidy_keep(body[:-len(cut)])
            if len(keep) != ent['after'] or not keep.endswith(ent['tail']):
                drift.append((key, '裁完 %d 字/结尾「%s」与账本 %d 字/「%s」对不上'
                              % (len(keep), keep[-12:], ent['after'], ent['tail'])))
                continue
            changed.append((key, len(body), len(keep), keep))
        elif len(body) == ent['after'] and body.endswith(ent['tail']):
            already.append(key)
        else:
            drift.append((key, '既不以账本 cut 结尾，也不是已清理后的样子（数据漂移）'))

    # 账本之外再扫一遍通用规则：新出现的《钦定古今图书集成》尾部残渣自动入账
    for key, body in db.items():
        if key in book or not isinstance(body, str):
            continue
        m = GJT_TAIL.search(body)
        if not m:
            continue
        keep = tidy_keep(body[:m.start()])
        cut = body[m.start():]
        book[key] = {'cut': cut, 'why': '古今图书集成外部链接', 'before': len(body),
                     'after': len(keep), 'tail': keep[-16:]}
        changed.append((key, len(body), len(keep), keep))
        extra.append(key)

    print('账本 %d 条：待裁 %d、已干净 %d、漂移 %d；通用规则补录 %d'
          % (len(book), len(changed), len(already), len(drift), len(extra)))
    for key, before, after, keep in changed:
        print('  裁  %-12s %4d → %4d | …%s' % (key, before, after, keep[-26:]))
    for key, why in drift:
        print('  ✗  %-12s %s' % (key, why))

    if drift:
        print('\n有 %d 条与账本对不上，未改动任何文件' % len(drift))
        return 1
    if a.dry_run:
        print('\n--dry-run：未改动任何文件')
        return 0
    if not changed:
        print('\n无需处理')
        return 0

    for key, before, after, keep in changed:
        db[key] = keep
    if extra:
        save_json(BOOK, book)
    save_json(CACHE, db)
    export_chunks(db)
    removed = sum(before - after for _, before, after, _ in changed)
    print('\n已裁 %d 条（共 -%d 字），长介绍剩 %d 条，分片已重导出'
          % (len(changed), removed, len(db)))
    return 0


if __name__ == '__main__':
    sys.exit(main())
