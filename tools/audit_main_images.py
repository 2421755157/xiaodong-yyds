#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""体检主图：找出「不是实景照片」的主图（Logo / 商标 / 地图 / 书封 / 商品图 / 拼版）。

为什么需要它
------------
主图有两个来源：百科词条主图、360 图搜。抓取时只看标题里有没有景点名，
**没有看图片本身是什么** —— 于是「天津博物馆」的主图是馆标、「水晶宫」是英超球队队徽、
「賓巴賓」是一盒药、「大亚湾」是一张规划地图。这些图不报错、不 404，
在卡片上还挺"干净"，只有把图打开才发现根本不是那个地方。

判据（缩到 160px 后统计，纯只读检查）：
    · **前 10 种颜色覆盖了多少像素** —— Logo / 商标 / 地图 / 书封 / 示意图是「大块纯色 + 文字」，
      十种颜色就能铺满半张图；实景照片层次多，前 10 色通常只占 2%~10%。
      实测：2026-12-02 那批 26 张错图的 top10 中位 0.46，随机 300 张正常照片中位 0.02。
    · 独立颜色数极少 —— 黑白老照片、单色 Logo 会用得上这一条（top10 未必高）。
    · 白底占比只当参考，不进判据：晴天天空、雪景的白底照样 0.5 以上，误报太多。
照片也可能命中（黑白老照片、浓雾、夜色），所以本工具只出候选、不下结论。
看过的、确认「虽然像图形但确实是本地实景」的记到 data/img_flat_ok.json，不再报。
已经修过的（在 data/img_subject_fix.json 里）也不报，免得每轮重复看同一批。

用法：
    python tools/audit_main_images.py                 # 列出疑似项
    python tools/audit_main_images.py --sheet a.jpg   # 另存一张拼版图，肉眼过一遍
    python tools/audit_main_images.py --check         # 有疑似项时 exit 1（给定时任务用）
"""
import argparse
import io
import json
import os
import sys
from collections import Counter

from PIL import Image, ImageDraw

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import DATA, load_json

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
IMG_DB = os.path.join(DATA, 'img_db.json')
FIX = os.path.join(DATA, 'img_subject_fix.json')
OK = os.path.join(DATA, 'img_flat_ok.json')

THUMB = 160
MAX_UNIQ = 2500          # 160px 缩略图的独立颜色数；低于此值基本是单色 Logo / 黑白图
MAX_TOP10 = 0.25         # 前 10 色覆盖占比；实景照片 p99 约 0.2，图形多在 0.3 以上


def stats(path):
    """返回 (独立颜色数, 前 10 色覆盖占比, 白底占比)"""
    im = Image.open(path).convert('RGB')
    im.thumbnail((THUMB, THUMB))
    px = list(im.getdata())
    n = float(len(px))
    top10 = sum(v for _, v in Counter(px).most_common(10)) / n
    white = sum(1 for r, g, b in px if r > 232 and g > 232 and b > 232) / n
    return len(set(px)), top10, white


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--sheet', default='', help='把疑似项拼成一张图（人工看）')
    ap.add_argument('--top', type=int, default=40, help='最多列多少条')
    ap.add_argument('--check', action='store_true', help='有疑似项就 exit 1')
    args = ap.parse_args()

    db = load_json(IMG_DB, {})
    fixed = {it['key'] for it in (load_json(FIX, {}) or {}).get('items') or []}
    ok_raw = load_json(OK, {}) or {}
    ok = ok_raw.get('items') if isinstance(ok_raw.get('items'), dict) else ok_raw
    if not db:
        print('data/img_db.json 不存在或为空')
        return 1

    rows = []
    for key, e in db.items():
        path = e.get('u') or ''
        if not path.startswith('img/') or not os.path.exists(os.path.join(ROOT, path)):
            continue
        name = key.split('|')[-1]
        if key in fixed or name in fixed or key in ok or name in ok:
            continue
        try:
            uniq, top10, white = stats(os.path.join(ROOT, path))
        except Exception:
            continue                       # 读不出的图交给 integrity 的分辨率检查
        if top10 >= MAX_TOP10 or uniq <= MAX_UNIQ:
            rows.append((top10, uniq, white, key, path))
    rows.sort(reverse=True)

    print('疑似非实景主图：%d 张（已修的 %d 条、人工核过的 %d 条已跳过）'
          % (len(rows), len(fixed), len(ok)))
    for top10, uniq, white, key, path in rows[:args.top]:
        print('  前十色 %.2f  色彩 %-6d 白底 %.2f  %-24s %s'
              % (top10, uniq, white, key, path))
    if len(rows) > args.top:
        print('  …… 另有 %d 条（--top 调大）' % (len(rows) - args.top))

    if args.sheet and rows:
        cols, cw, ch = 4, 300, 220
        sheet = Image.new('RGB', (cols * cw, ((len(rows) + cols - 1) // cols) * (ch + 22)),
                          (245, 245, 245))
        d = ImageDraw.Draw(sheet)
        for i, (top10, uniq, white, key, path) in enumerate(rows):
            r, c = divmod(i, cols)
            try:
                im = Image.open(os.path.join(ROOT, path)).convert('RGB')
                im.thumbnail((cw - 8, ch - 8))
                sheet.paste(im, (c * cw + 4, r * (ch + 22) + 4))
            except Exception:
                pass
            d.text((c * cw + 6, r * (ch + 22) + ch + 4),
                   '#%d %s t10=%.2f uq=%d' % (i + 1, key, top10, uniq), fill=(0, 0, 0))
        sheet.save(args.sheet, quality=86)
        print('拼版：%s' % args.sheet)

    return 1 if (args.check and rows) else 0


if __name__ == '__main__':
    sys.exit(main())
