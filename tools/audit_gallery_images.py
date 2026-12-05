#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""体检图组（详情页图集第 2/3 格）：找出「不是实景照片」的补充图。

为什么需要它
------------
主图有 audit_main_images.py 做图像体检，**图组从来没有**。图组只按标题过闸
（标题含景点名、去图库站水印），没人看图片本身是啥，于是详情页图集里混进了
    空白占位图（360 图床对已下架图片返回的灰白图，实测 5 处共用同一份 1820 字节）
    品牌 Logo（「CRESCENT HILLS 半月山」，不是那处山水）
这类图不报错、不 404，缩略格照样铺满，只有点开灯箱才发现不对。

判据（沿用主图那套，缩到 160px 后统计）：
    · 独立颜色数 <= 3000 —— 纯色占位图只有 1 种颜色，Logo 也就几百到几千
    · 前十色覆盖 >= 0.45  —— 图形是「大块纯色 + 文字」，实景照片层次多
    阈值比主图（0.25）松，是因为图组看的是 CDN 裁出来的 160px 缩略图：
    2026-12-05 实测 3570 条，正常照片前十色最高到 0.37（逆光、大片天空或水面），
    而真图形从 0.56 起跳（空白图是 1.00、Logo 0.96、行政地图 0.57~0.85）。
    取 0.45 落在两者中间；抠图类（单件文物抠在纯色底上）top10 只有 0.40，
    但独立颜色数照旧上万，会漏 —— 这类只能靠眼睛，出候选时不妨 `--top 100` 多看几眼。

取图省流量：360 CDN 的 /dr/W_H_/ 端点可以要小图，把 720_720 换成 160_160
后单张只剩几百字节~十 KB（3600 张跑一遍约 40MB），磁盘缓存默认放系统临时目录。

用法：
    python tools/audit_gallery_images.py                 # 列疑似项
    python tools/audit_gallery_images.py --sheet g.jpg   # 另存拼版图，肉眼过一遍
    python tools/audit_gallery_images.py --check         # 有疑似项时 exit 1
    python tools/audit_gallery_images.py --refresh       # 忽略缓存重下缩略图

看过的、确认「虽然像图形但确实是本地实景」的记到 data/img_gallery_ok.json，不再报；
已确认要剔掉的记到 data/img_gallery_block.json（tools/drop_gallery_imgs.py 会执行）。
"""
import argparse
import hashlib
import io
import json
import os
import re
import sys
import tempfile
import urllib.request
from collections import Counter
from concurrent.futures import ThreadPoolExecutor

from PIL import Image, ImageDraw

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import DATA, load_json

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
GAL_JS = os.path.join(ROOT, 'js', 'spot-gallery-db.js')
OK_DB = os.path.join(DATA, 'img_gallery_ok.json')
BLOCK_DB = os.path.join(DATA, 'img_gallery_block.json')

THUMB = 160
MAX_UNIQ = 3000
MAX_TOP10 = 0.45
CACHE = os.path.join(tempfile.gettempdir(), 'gallery-audit-160')

UA = ('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
      '(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36')


def load_gallery():
    s = io.open(GAL_JS, encoding='utf-8').read()
    i = s.index('SPOT_GALLERY_DB')
    return json.loads(s[s.index('{', i):s.rindex('}') + 1])


def small_url(u):
    """把 /dr/720_720_/ 换成 /dr/160_160_/；没有该端点的原样返回（会按原图统计）"""
    return re.sub(r'/dr/\d+_\d+/', '/dr/%d_%d_/' % (THUMB, THUMB), u)


def fetch(u, refresh=False):
    """取缩略图字节，带磁盘缓存；返回 bytes 或 None"""
    os.makedirs(CACHE, exist_ok=True)
    p = os.path.join(CACHE, hashlib.md5(u.encode('utf-8')).hexdigest() + '.jpg')
    if not refresh and os.path.exists(p) and os.path.getsize(p) > 0:
        return open(p, 'rb').read()
    for _ in range(3):
        try:
            req = urllib.request.Request(small_url(u), headers={
                'User-Agent': UA, 'Referer': 'https://image.so.com/'})
            b = urllib.request.urlopen(req, timeout=20).read()
            open(p, 'wb').write(b)
            return b
        except Exception:
            pass
    return None


def stats(b):
    """(独立颜色数, 前十色覆盖, 宽, 高, 内容 md5)"""
    im = Image.open(io.BytesIO(b)).convert('RGB')
    w, h = im.size
    im.thumbnail((THUMB, THUMB))
    px = list(im.getdata())
    n = float(len(px))
    top10 = sum(v for _, v in Counter(px).most_common(10)) / n
    return len(set(px)), top10, w, h, hashlib.md5(b).hexdigest()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--sheet', default='', help='把疑似项拼成一张图（人工看）')
    ap.add_argument('--top', type=int, default=40, help='最多列多少条')
    ap.add_argument('--check', action='store_true', help='有疑似项就 exit 1')
    ap.add_argument('--refresh', action='store_true', help='忽略缓存重下缩略图')
    ap.add_argument('--workers', type=int, default=8)
    args = ap.parse_args()

    gal = load_gallery()
    owners = {}
    for key, urls in gal.items():
        for u in urls:
            owners.setdefault(u, []).append(key)
    urls = sorted(owners)

    ok_raw = load_json(OK_DB, {}) or {}
    ok = ok_raw.get('items') if isinstance(ok_raw.get('items'), dict) else ok_raw
    block_raw = load_json(BLOCK_DB, {}) or {}
    block = block_raw.get('items') if isinstance(block_raw.get('items'), dict) else block_raw

    print('图组外链 %d 条（%d 处景点）' % (len(urls), len(gal)))
    rows = []
    dead = []
    with ThreadPoolExecutor(args.workers) as ex:
        futs = {ex.submit(fetch, u, args.refresh): u for u in urls}
        done = 0
        for fut, u in futs.items():
            b = fut.result()
            done += 1
            if done % 500 == 0:
                print('  ... %d/%d' % (done, len(urls)))
            if not b:
                dead.append(u)
                continue
            try:
                uniq, top10, w, h, content = stats(b)
            except Exception:
                dead.append(u)
                continue
            if u in ok or content in ok:
                continue
            if u in block or content in block:
                continue
            if top10 >= MAX_TOP10 or uniq <= MAX_UNIQ:
                rows.append((top10, uniq, w, h, content, u))
    rows.sort(reverse=True)

    # 同一份内容挂在多处（空白占位图就是这么来的）
    seen = Counter(r[4] for r in rows)
    print('\n疑似非实景图组：%d 张' % len(rows))
    for top10, uniq, w, h, content, u in rows[:args.top]:
        keys = '、'.join(owners[u][:3])
        dup = ' 同一内容×%d' % seen[content] if seen[content] > 1 else ''
        print('  前十色 %.2f  色彩 %-6d %dx%d%s  %-22s %s'
              % (top10, uniq, w, h, dup, keys, u.split('/')[-1]))
    if len(rows) > args.top:
        print('  …… 另有 %d 条（--top 调大）' % (len(rows) - args.top))
    if dead:
        print('\n取不到缩略图：%d 条（网络问题或图已下架，需要时用 --refresh 复测）' % len(dead))
        for u in dead[:5]:
            print('  %s' % u)

    if args.sheet and rows:
        cols, cw, ch = 4, 300, 220
        sheet = Image.new('RGB', (cols * cw, ((len(rows) + cols - 1) // cols) * (ch + 22)),
                          (245, 245, 245))
        d = ImageDraw.Draw(sheet)
        for i, (top10, uniq, w, h, content, u) in enumerate(rows):
            r, c = divmod(i, cols)
            b = fetch(u)
            try:
                im = Image.open(io.BytesIO(b)).convert('RGB')
                im.thumbnail((cw - 8, ch - 8))
                sheet.paste(im, (c * cw + 4, r * (ch + 22) + 4))
            except Exception:
                pass
            label = '#%d %s t10=%.2f uq=%d' % (i + 1, owners[u][0].split('|')[-1], top10, uniq)
            d.text((c * cw + 6, r * (ch + 22) + ch + 4), label, fill=(0, 0, 0))
        sheet.save(args.sheet, quality=86)
        print('拼版：%s' % args.sheet)

    return 1 if (args.check and rows) else 0


if __name__ == '__main__':
    sys.exit(main())
