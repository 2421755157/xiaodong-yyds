#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""把「明显偏小」的景点主图按百科原图重制。

为什么要有这一步：
    卡片与详情封面在 1440 宽的 2x 屏上渲染宽 316 CSS px，需要 632 设备像素；
    而早期管线用的是 360 图搜的缩略图（多为 400×266，平均 25KB），在手机上
    被放大 1.6 倍，糊得很明显。2026-11-24 盘点：1922 张主图里 298 张宽 <480，
    另外 1079 张是百科原图直出（≥800 宽，平均 88KB）——前者是历史遗留的
    异常值，不是有意的体积预算。

    同一批景点在详情页的图集用的是 360 的 /dr/720_720_/，主图反而更小，
    说明"主图小"本身就是不一致的。

数据源与安全边界：
    · 只用 data/baike_api_db.json 里**同省市**已核过的词条（title 字段）去取图，
      城市/省份对不上就整条跳过——宁可继续糊，也不挂一张别处的照片。
    · 「同省市」不是看库里记的 city/prov（那是按查询目标写的，对本处永远为真），
      而是看**词条标题里的地名**（place_guard.title_conflict）：标题出现别省/别市
      就跳过。2026-11-24 首批 205 张里，「文庙」被换成了南京夫子庙、「雷锋纪念馆」
      换成了湖南那座、「恐龙博物馆」（广东河源）换成了自贡那座，就是旧闸门放行的。
    · 原图最长边必须 ≥800，否则跳过（不放大凑数）。
    · 等比缩到最长边 800，JPEG q80 progressive，**覆盖原文件**，路径不变，
      所以 js/spot-images-db.js 都不用改；但 data/img_db.json 的 t（源标题）
      必须跟着改成新词条标题，否则 check_integrity 第 27 项读到的还是旧图名。
    · 账本 data/img_upgrade.json 记前后尺寸与换图前的标题，重跑幂等。

用法：
    python tools/upgrade_small_images.py --dry-run     # 只报数
    python tools/upgrade_small_images.py               # 真做
    python tools/upgrade_small_images.py --conc 6 --limit 20
    python tools/upgrade_small_images.py --sync-titles # 只把历史账本的 t 补齐
"""
import argparse
import io
import json
import os
import sys
import time
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import DATA, load_json, save_json
from place_guard import title_conflict
import fetch_baike_api as F

from PIL import Image

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
IMG_DB = os.path.join(DATA, 'img_db.json')
LEDGER = os.path.join(DATA, 'img_upgrade.json')
ALLOWLIST = os.path.join(DATA, 'img_small_ok.json')
UA = ('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
      'Chrome/120.0 Safari/537.36')

ap = argparse.ArgumentParser()
ap.add_argument('--dry-run', action='store_true')
ap.add_argument('--min-width', type=int, default=480, help='低于这个宽度才处理')
ap.add_argument('--max-side', type=int, default=800, help='重制后最长边')
ap.add_argument('--quality', type=int, default=80)
ap.add_argument('--conc', type=int, default=4)
ap.add_argument('--limit', type=int, default=0)
ap.add_argument('--write-allowlist', action='store_true',
                help='把这次仍然偏小的主图连同原因写进 data/img_small_ok.json')
ap.add_argument('--sync-titles', action='store_true',
                help='只按账本把 img_db 的 t（源标题）对齐到重制后的那张图')
args = ap.parse_args()

# 仍然偏小的原因 → 白名单里的一句人话（check_integrity 第 23 项认这份名单）
REASON = {
    'city-mismatch': '百科词条属别处（省市对不上），不能拿它的图',
    'source-small': '百科原图就不大，再放也没细节',
    'no-image': '词条没有主图',
    'no-spot': '图库幽灵键，前端渲染不到',
    'still-small': '重制后仍不足 480',
    'no-baike': '百科库里没有这条',
    'fetch-fail': '取图失败（网络）',
    'bad-shape': '原图构图不适合作封面',
    'write-fail': '写入失败',
}

img = load_json(os.path.join(DATA, 'img_db.json'), {})
bka = load_json(os.path.join(DATA, 'baike_api_db.json'), {})
spots = load_json(os.path.join(DATA, 'spots_uniq.json'), [])
ledger = load_json(LEDGER, {})


def spot_index():
    from collections import Counter
    cnt = Counter(s['name'] for s in spots)
    out = {}
    for s in spots:
        k = ('%s|%s|%s' % (s['prov'], s['city'], s['name'])) if cnt[s['name']] > 1 else s['name']
        out[k] = s
    return out


BY_KEY = spot_index()


def measure(path):
    try:
        with Image.open(path) as im:
            return im.size
    except Exception:
        return None


def fetch_original(title):
    """按词条标题取百科主图原图，返回 (bytes, (w, h))；取不到返回 (None, None)。"""
    url = F.API + '?' + urllib.parse.urlencode({
        'scope': 103, 'format': 'json', 'appid': 379020,
        'bk_key': title, 'bk_length': 100})
    d = F.jget(url)
    if not d or (d.get('title') or '').strip() != title:
        return None, None
    u = d.get('image')
    if not u:
        return None, None
    req = urllib.request.Request(u, headers={'User-Agent': UA})
    data = urllib.request.urlopen(req, timeout=25).read()
    try:
        im = Image.open(io.BytesIO(data))
        w, h = im.size
    except Exception:
        return None, None
    return data, (w, h)


def rebuild(data, old_wh):
    """等比缩到最长边 max_side，JPEG q80 progressive，返回编码后的字节。"""
    im = Image.open(io.BytesIO(data))
    if im.mode != 'RGB':
        im = im.convert('RGB')
    w, h = im.size
    scale = args.max_side / float(max(w, h))
    if scale < 1:
        im = im.resize((max(1, round(w * scale)), max(1, round(h * scale))), Image.LANCZOS)
    buf = io.BytesIO()
    im.save(buf, 'JPEG', quality=args.quality, optimize=True, progressive=True)
    out = buf.getvalue()
    return out, im.size


def handle(key):
    e = img.get(key) or {}
    path = e.get('u') or ''
    if not path or not os.path.exists(path):
        return ('no-file', key, '')
    old = measure(path)
    if not old or old[0] >= args.min_width:
        return ('skip-ok', key, '')
    name = key.split('|')[-1]
    s = BY_KEY.get(key)
    if not s:
        return ('no-spot', key, '')                 # 幽灵键，前端根本渲染不到
    rec = bka.get(name)
    if not rec:
        return ('no-baike', key, '')
    title = (rec.get('title') or '').strip()
    if not title:
        return ('no-title', key, '')
    # 词条必须是这一处，否则取到的图是别处的。
    # 前一条只挡「库里只有另一处同名景点的记录」这种情况（记录是按查询目标写的
    # city/prov，见 fetch_baike_api.py 第 338 行）；真正管用的是后一条：读**标题里
    # 的地名**。2026-11-24 那批 800px 重制里，「文庙」（甘肃武威）就是这么换成了
    # 南京夫子庙、「雷锋纪念馆」（辽宁抚顺）换成了湖南那座 —— 前一条永远为真。
    if (rec.get('city') or '') != s['city'] or (rec.get('prov') or '') != s['prov']:
        return ('city-mismatch', key, '%s/%s' % (rec.get('prov'), rec.get('city')))
    hit = title_conflict(title, name, s['city'], s['prov'])
    if hit:
        return ('city-mismatch', key, '%s（标题是%s）' % (title, '/'.join(sorted(set(hit)))))
    try:
        data, wh = fetch_original(title)
    except Exception as ex:
        return ('fetch-fail', key, str(ex)[:40])
    if not data:
        return ('no-image', key, title)
    if max(wh) < 700:
        return ('source-small', key, '%dx%d' % wh)
    if min(wh) < 200 or not (0.25 <= wh[0] / float(wh[1]) <= 4.0):
        return ('bad-shape', key, '%dx%d' % wh)
    try:
        out, new = rebuild(data, old)
        if new[0] < args.min_width:
            return ('still-small', key, '%dx%d' % new)
        if args.dry_run:
            return ('would-do', key, '%dx%d/%dKB → %dx%d/%dKB'
                    % (old[0], old[1], os.path.getsize(path) // 1024,
                       new[0], new[1], len(out) // 1024))
        tmp = path + '.tmp'
        with open(tmp, 'wb') as f:
            f.write(out)
        os.replace(tmp, path)
    except Exception as ex:
        return ('write-fail', key, str(ex)[:40])
    ledger[key] = {
        'src': title,
        'old_t': e.get('t') or '',      # 换图前的源标题（Commons 文件名），留档
        'old': [old[0], old[1]],
        'new': [new[0], new[1]],
        'ts': time.strftime('%Y-%m-%d'),
    }
    # 覆盖的是同一个路径，但照片已经换成词条那一张了：t 必须跟着改，
    # 否则它描述的是已经不存在的旧图。check_integrity 第 27 项（主图挂错对象）
    # 读的就是 t —— 留着旧标题等于把这道巡检对这批图关掉（见 --sync-titles）。
    e['t'] = title
    return ('done', key, '%dx%d/%dKB → %dx%d/%dKB'
            % (old[0], old[1], 0, new[0], new[1], len(out) // 1024))


def sync_titles():
    """把 img_db 的 t 对齐到账本记的「图上到底是哪一张」（只报冲突，不擅自改）。

    账本 src 是重制时真正取图的那条词条；t 是原来那张图的标题。图被覆盖之后
    两者就对不上了，而 check_integrity 第 27 项（主图挂错对象）读的是 t ——
    2026-11-24 重制了 205 张，其中 198 张的 t 停留在旧图名上，这道巡检对它们
    等于没开：把「文庙」换成南京夫子庙、把「雷锋纪念馆」换成湖南那座，都没报。

    data/img_subject_fix.json 里列过的景点跳过：那些图是被换图流程重新取过的，
    账本里那条是换图**之前**的记录，按它对齐等于把刚修好的标题又改回去。
    """
    spec = load_json(os.path.join(DATA, 'img_subject_fix.json'), {})
    fixed = set()
    for it in spec.get('items') or []:
        fixed.add(it.get('key') or '')
        fixed.add((it.get('key') or '').split('|')[-1])
    n = mism = skip = 0
    for key, led in ledger.items():
        e = img.get(key)
        src = (led.get('src') or '').strip()
        if not e or not src or (e.get('t') or '') == src:
            continue
        name = key.split('|')[-1]
        if key in fixed or name in fixed:
            skip += 1
            continue
        s = BY_KEY.get(key) or {}
        hit = title_conflict(src, name, s.get('city', ''), s.get('prov', '')) if s else []
        if hit:
            mism += 1
            print('  地域冲突 %-24s %s ← %s' % (key, src, '/'.join(sorted(set(hit)))))
            continue
        n += 1
        if not args.dry_run:
            e['t'] = src
    print('源标题待对齐 %d 条，地域冲突暂不动 %d 条，换图清单内跳过 %d 条'
          % (n, mism, skip))
    return n


def main():
    if args.sync_titles:
        sync_titles()
        if not args.dry_run:
            save_json(IMG_DB, img)
            print('已写回 %s' % IMG_DB)
        return

    todo = []
    for key, e in img.items():
        path = e.get('u') or ''
        if not path or not os.path.exists(path):
            continue
        led = ledger.get(key)
        if led and max(led.get('new') or [0]) >= args.max_side * 0.9:
            continue                                  # 已经重制过
        wh = measure(path)
        if wh and wh[0] < args.min_width:
            todo.append(key)
    todo.sort()
    if args.limit:
        todo = todo[:args.limit]
    print('待处理 %d 张（宽度 <%d）' % (len(todo), args.min_width))

    stats = {}
    rows = []
    allow = {}
    with ThreadPoolExecutor(max_workers=args.conc) as ex:
        for status, key, note in ex.map(handle, todo):
            stats[status] = stats.get(status, 0) + 1
            if status in REASON:
                note = (note or '').replace('None/None', '').strip()
                allow[key] = REASON[status] + ('（%s）' % note if note else '')
            if status in ('done', 'would-do', 'city-mismatch', 'source-small',
                          'fetch-fail', 'no-image', 'bad-shape', 'no-baike'):
                rows.append((status, key, note))
    print('结果：' + '，'.join('%s %d' % (k, v) for k, v in sorted(stats.items())))
    for status, key, note in rows[:20]:
        print('  %-14s %-22s %s' % (status, key, note))
    if args.write_allowlist:
        old = load_json(ALLOWLIST, {})
        old.update(allow)
        # 已经变大（或不再是问题）的条目要清掉，白名单不能留僵尸
        for k in list(old):
            e = img.get(k) or {}
            p = e.get('u') or ''
            wh = measure(p) if p and os.path.exists(p) else None
            if not wh or wh[0] >= args.min_width:
                del old[k]
        save_json(ALLOWLIST, old)
        print('白名单已写入 %s（%d 条）' % (ALLOWLIST, len(old)))
    if not args.dry_run:
        save_json(LEDGER, ledger)
        save_json(IMG_DB, img)          # t 跟着换过的图走
        print('账本已写入 %s（%d 条）' % (LEDGER, len(ledger)))


if __name__ == '__main__':
    main()
