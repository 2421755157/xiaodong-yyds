#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""主图主体体检：找出「图题说的是城市天际线 / 车站 / 地图 / 门票页」这类不是景点本身的主图。

为什么需要它
------------
抓主图走的是 360 图搜，**严格档只校验尺寸与构图，不校验图讲的是谁**（宽松档才要求
标题里提到景点名）。于是「金丝峡」配了一张「Skyline_of_Shangluo」（商洛市天际线）、
「五龙河」配了「十堰市火车站」、「梅力更」配了「China_Inner_Mongolia_Baotou.svg.png」
（包头市行政区图）、「壶口瀑布」配了站酷海洛的图库预售图。它们不 404、尺寸合规、
在城市上甚至「对得上」（商洛确实是金丝峡所在的市），卡片上看着还挺整齐，
只有把图题读进去才知道：图里根本不是这处风景。

第 27 项（标题里出现别省/别市地名）挡不住这一类：这些图的地名**正好就是本市**。
所以这里换一个问法 —— 图题里出现的是「城市/设施/示意图」而不是「景点」：

    R1 非照片：.svg（矢量图/地图）、constituency（选区图）、灌渠图、山海经、路牌、Expwy
    R2 城市设施：火车站/车站/站厅/站场/站房/站台/巴士站/停车场/收费站/机场/医院/
                学校/中学/小学/一中/大学/门票/攻略/携程/高速/Expressway
    R3 城市全景：天际线/Skyline/街景/Street_View/montage/影集

**景点名本身出现在图题里就放行**：图题「李子坝站轻轨穿楼」说的就是李子坝，
「独克宗古城天际线」说的就是独克宗古城 —— 名字在，图就在讲这一处。
放行不了的落进 data/img_subject_judge.json 逐条裁定（换图 / 确认是本地实景），
巡检第 43 项守「候选必须都裁定、裁定必须落地」。

用法：
    python tools/audit_main_subject.py              # 列候选
    python tools/audit_main_subject.py --sheet a.jpg  # 另存拼版，肉眼过一遍
    python tools/audit_main_subject.py --check       # 有未裁定候选时 exit 1
"""
import argparse
import io
import json
import os
import re
import sys

from PIL import Image, ImageDraw, ImageFont

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import DATA, load_json

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
IMG_DB = os.path.join(DATA, 'img_db.json')
JUDGE = os.path.join(DATA, 'img_subject_judge.json')
SPOTS = os.path.join(DATA, 'spots_uniq.json')

RULES = (
    ('非照片', re.compile(
        r'\.svg|constituency|灌渠|山海經|山海经|疆域|地圖|地图|路牌|sign_with_name|'
        r'expwy|_iau\b|古書|古书', re.I)),
    ('城市设施', re.compile(
        r'火车站|車站|车站|站厅|站場|站场|站房|站台|巴士站|停车场|停車場|收费站|'
        r'机场|機場|医院|醫院|学校|學校|中学|中學|小学|小學|一中|大学|大學|'
        r'门票|門票|攻略|携程|攜程|高速|expressway|railway_station|_station', re.I)),
    ('城市全景', re.compile(
        r'天际线|天際線|skyline|街景|street_view|montage|影集|市容', re.I)),
)


def base_title(t):
    """图题去掉**位图**扩展名。

    .svg 要留着：`Apus_IAU.svg.png`、`China_Expwy_...svg` 这类矢量图正是
    「不是照片」的证据，剥掉 .svg 就只剩个地名文件名，判据立刻失效（自检里
    「梅力更 ← 包头市行政区图」那条就是专门守这个的）。
    """
    return re.sub(r'(\.(jpe?g|png|gif|webp|bmp))+$', '', (t or '').strip(), flags=re.I)


def candidates(img_db=None):
    """返回 [(key, 省, 市, 类型, 图题, 规则名, u)]"""
    img_db = img_db if img_db is not None else load_json(IMG_DB, {})
    spots = {s['name']: s for s in load_json(SPOTS, [])}
    out = []
    for key, rec in img_db.items():
        ttl = base_title(rec.get('t'))
        if not ttl:
            continue
        name = key.split('|')[-1]
        if name and name in ttl:          # 图题讲了这一处，放行
            continue
        for rn, rx in RULES:
            if rx.search(ttl):
                s = spots.get(name) or {}
                out.append((key, s.get('prov') or '', s.get('city') or '',
                            s.get('t') or '', ttl, rn, rec.get('u') or ''))
                break
    return sorted(out, key=lambda x: (x[5], x[0]))


def sheet(rows, path, cols=6, cell=300):
    """把候选图拼成一张带标注的图，供人工过目"""
    rows = [r for r in rows if r[6] and os.path.exists(r[6])]
    if not rows:
        print('没有可拼的图')
        return
    font = None
    for f in ('C:/Windows/Fonts/msyh.ttc', 'C:/Windows/Fonts/simhei.ttf'):
        if os.path.exists(f):
            font = ImageFont.truetype(f, 13)
            break
    w, h = cell, cell - 8
    lines = (len(rows) + cols - 1) // cols
    im = Image.new('RGB', (cols * w, lines * (h + 26)), 'white')
    d = ImageDraw.Draw(im)
    for i, (key, prov, city, typ, ttl, rn, u) in enumerate(rows):
        try:
            pic = Image.open(u).convert('RGB')
        except Exception:                  # noqa: BLE001 - 坏图跳过，不阻断整张拼版
            continue
        pic.thumbnail((w - 8, h - 8))
        x, y = (i % cols) * w, (i // cols) * (h + 26)
        im.paste(pic, (x + 4, y + 4))
        label = '%s %s|%s %s' % (i + 1, prov, city, key)
        d.text((x + 5, y + h), label, fill=(0, 0, 0), font=font)
        d.text((x + 5, y + h + 13), '[%s] %s' % (rn, ttl[:30]),
               fill=(150, 40, 40), font=font)
    im.save(path, quality=88)
    print('拼版已存：%s（%d 格，按编号顺序与下面清单一致）' % (path, len(rows)))


def selftest():
    """判据正反例：改松了（连景点天际线都报）或改死了（漏掉车站/地图）都能发现"""
    def hit(name, ttl):
        t = base_title(ttl)
        if name in t:
            return None
        for rn, rx in RULES:
            if rx.search(t):
                return rn
        return None
    cases = (
        (('金丝峡', 'Skyline_of_Shangluo,_April_30_2023.jpg'), '城市全景'),
        (('五龙河', '十堰市火车站.JPG'), '城市设施'),
        (('梅力更', 'China_Inner_Mongolia_Baotou.svg.png'), '非照片'),
        (('李子坝', '李子坝站轻轨穿楼_0023.jpg'), None),      # 名字在，讲的就是它
        (('独克宗', '独克宗古城天际线_-_2025-05-08_02.jpg'), None),
        (('崂山', 'Lao_Shan_2009.jpg'), None),
    )
    for (nm, ttl), want in cases:
        if hit(nm, ttl) != want:
            return False
    return True


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--sheet')
    ap.add_argument('--check', action='store_true')
    args = ap.parse_args()

    rows = candidates()
    judge = load_json(JUDGE, {})
    open_rows = [r for r in rows if r[0] not in judge]
    print('主图主体存疑：%d 处（已裁定 %d，未裁定 %d）'
          % (len(rows), len(rows) - len(open_rows), len(open_rows)))
    for i, (key, prov, city, typ, ttl, rn, u) in enumerate(open_rows, 1):
        print('%3d. %s|%s %-10s %-6s [%s] %s' % (i, prov, city, key, typ, rn, ttl[:56]))
    if args.sheet:
        sheet(open_rows, args.sheet)
    if args.check and open_rows:
        print('\n有 %d 处未裁定 —— 逐条看过后写进 data/img_subject_judge.json' % len(open_rows))
        sys.exit(1)


if __name__ == '__main__':
    main()
