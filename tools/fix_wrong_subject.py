#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""按 data/subject_fix.json 的逐条裁定，修「简介/长介绍配错对象」。

背景（2026-12-18）：
    维基/百科的词条名经常是「景点名 + 另一类实体」，标题里含着景点名就过了
    相关性闸门 —— 冠豸山、阆中古城、江布拉克 三个景区挂的是同名**机场**词条，
    曾厝垵挂的是「曾厝垵飞机场」，渭河源挂的是兰州一家同名**小吃店**（含营业
    时间/菜品），洋河酒厂挂的是上市公司年报，华侨城挂的是集团工商信息，
    雷锋纪念馆挂的是全国四馆清单。卡面与详情页「历史沿革」直接把这些当景点
    介绍，比没有文案更糟。

    2026-12-25 又补了一批「词条标题对得上、正文讲的是概念/门类/多地总述」的：
    北回归线（天文概念）、唐卡艺术（绘画门类）、魔鬼城（雅丹地貌通论）、
    世界魔鬼城 / 迪士尼乐园 / 炎帝陵 / 黄帝陵（各地同名事物总述）、
    长白瀑布（长白山词条）、土司城（咸丰唐崖土司城址）、外八庙（北京紫禁城
    外八庙）、三宝村（云南曲靖三宝村村情）、神农顶（神农架林区行政区词条）。

本工具只做两件事（全部幂等，裁定与替换文案都记在 data/subject_fix.json）：
    desc  替换短简介（[正文, 词条名]）
    long  替换长介绍；drop_long=true 则从 long_db 删除并写进 long_block，
          抓取管线读 long_block，下次缺稿时不会把同一错稿再抓回来
判据本身住在 place_guard.derived_subject / concept_subject（巡检第 53 项守着，
desc_reject / long_reject 也调用同一份），本工具落盘前再过一遍：新文案若还命中
原判据就拒绝写入。

用法：
    python tools/fix_wrong_subject.py --dry-run
    python tools/fix_wrong_subject.py
    python tools/fix_wrong_subject.py --export     # 改完重导出简介/长介绍分片
"""
import argparse
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import DATA, load_json, save_json, split_key          # noqa: E402
from place_guard import concept_subject, derived_subject          # noqa: E402

FIX = os.path.join(DATA, 'subject_fix.json')
DESC = os.path.join(DATA, 'desc_db.json')
LONG = os.path.join(DATA, 'long_db.json')
BLOCK = os.path.join(DATA, 'long_block.json')


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--dry-run', action='store_true')
    ap.add_argument('--export', action='store_true', help='改完重导出简介与长介绍分片')
    a = ap.parse_args()

    fixes = load_json(FIX, {}).get('items') or {}
    desc_db = load_json(DESC, {})
    long_db = load_json(LONG, {})
    block = load_json(BLOCK, {})

    changed_desc = changed_long = dropped_long = kept = 0
    for key, fix in fixes.items():
        name = split_key(key)[2]
        if 'desc' in fix:
            val = fix['desc']
            _t = val[0] if isinstance(val, list) else str(val)
            why = derived_subject(_t, name) or concept_subject(_t, name)
            if why:
                print('! %s 新简介仍命中配错对象闸门（%s），未改动' % (key, why))
                continue
            if desc_db.get(key) != val:
                print('desc  %s ← %s（%d 字）' % (key, val[1], len(val[0])))
                if not a.dry_run:
                    desc_db[key] = val
                changed_desc += 1
        if fix.get('drop_long'):
            if key in long_db:
                print('drop  %s 长介绍：%s' % (key, fix.get('why', '')))
                if not a.dry_run:
                    long_db.pop(key)
                    block[key] = '长介绍配到同名派生实体/异地：' + fix.get('why', '')
                dropped_long += 1
        elif fix.get('long'):
            val = fix['long']
            why = derived_subject(val, name) or concept_subject(val, name)
            if why:
                print('! %s 新长介绍仍命中配错对象闸门（%s），未改动' % (key, why))
                continue
            if long_db.get(key) != val:
                print('long  %s ← %d 字' % (key, len(val)))
                if not a.dry_run:
                    long_db[key] = val
                    block.pop(key, None)
                changed_long += 1
        elif fix.get('keep_long'):
            if long_db.get(key):
                kept += 1

    print('简介替换 %d｜长介绍替换 %d｜长介绍撤稿 %d｜保留长介绍 %d'
          % (changed_desc, changed_long, dropped_long, kept))
    if a.dry_run:
        print('（dry-run，未写盘）')
        return
    save_json(DESC, desc_db)
    save_json(LONG, long_db)
    save_json(BLOCK, block)
    if a.export:
        import subprocess
        here = os.path.dirname(os.path.abspath(__file__))
        for script in ('fetch_descriptions.py', 'fetch_long_desc.py'):
            subprocess.run([sys.executable, os.path.join(here, script), '--export-only'],
                           check=True)


if __name__ == '__main__':
    main()
