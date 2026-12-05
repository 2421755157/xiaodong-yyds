#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""按黑名单剔除「不是这处景点实景」的图组图（幂等）。

为什么需要它
------------
图组补图只按**标题**过闸（标题含景点名、去图库站水印），没人看图片本身。
于是详情页图集第 2/3 格里混进了：
    · 空白占位图 —— 360 图床对已下架图片返回的灰白图，500x500、1820 字节，
      5 处景点共用同一份（意式风情区 / 年保玉则 / 磬锤峰 / 李子坝 / 中俄边境）
    · 品牌 Logo 与广告海报 —— 半月山度假区标志、泸溪河桃酥招牌、一汽红旗海报
    · 行政/路线地图 —— 建阳、和顺、兴隆、赤水、珲春、北回归线…
    · 插画线描 —— 阴山岩画摹本、天津之眼白描、八宝纹样、卡通插画
    · 论文图版、抠图商品照 —— 朱然墓漆器图版页、柳湾彩陶单件抠图
这些图不报错、不 404，缩略格照样铺满，只有点开灯箱才发现根本不对。

清单在 data/img_gallery_block.json（每条带 key 与理由，都是逐张打开看过的）。
本脚本把命中的 URL 从 data/img_db.json 的 extra 里摘掉；摘完要重跑导出，
否则前端还看得见（check_integrity 第 35 项会盯着）。

用法：
    python tools/drop_gallery_imgs.py --dry-run
    python tools/drop_gallery_imgs.py
    python tools/export_db.py          # 必须重跑，前端与分片才更新
    node tools/build_home_stats.mjs    # 图组张数变了，首页统计要跟上
"""
import argparse
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import DATA, load_json, save_json

IMG_DB = os.path.join(DATA, 'img_db.json')
BLOCK = os.path.join(DATA, 'img_gallery_block.json')


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--dry-run', action='store_true', help='只报数，不写库')
    args = ap.parse_args()

    raw = load_json(BLOCK, {}) or {}
    items = raw.get('items') if isinstance(raw.get('items'), dict) else raw
    if not items:
        print('data/img_gallery_block.json 里没有条目，无事可做')
        return 0
    blocked = {u.rstrip('/') for u in items}

    db = load_json(IMG_DB, {})
    hit = []
    removed = 0
    for key, e in db.items():
        extra = e.get('extra') or []
        keep = [u for u in extra if u.rstrip('/') not in blocked]
        if len(keep) != len(extra):
            hit.append((key, len(extra) - len(keep), len(keep)))
            removed += len(extra) - len(keep)
            if not args.dry_run:
                e['extra'] = keep

    missing = [u for u in blocked
               if not any(u in (e.get('extra') or []) for e in db.values())]
    print('黑名单 %d 条；命中 %d 处景点，共摘掉 %d 张；已不在库里 %d 条'
          % (len(blocked), len(hit), removed, len(missing)))
    for key, n, left in hit:
        print('  %-22s -%d 张，剩 %d 张' % (key, n, left))
    if missing:
        print('  黑名单里这些 URL 在 img_db 里已找不到（重复剔除或数据已换）：')
        for u in missing[:5]:
            print('    %s' % u)

    if args.dry_run:
        print('试跑，未写库')
        return 0
    if removed:
        save_json(IMG_DB, db)
        print('已写回 data/img_db.json')
        print('下一步：python tools/export_db.py && node tools/build_home_stats.mjs')
    else:
        print('无需改动（幂等）')
    return 0


if __name__ == '__main__':
    sys.exit(main())
