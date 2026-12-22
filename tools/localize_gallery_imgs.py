#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""把图组（详情页图集第 2/3 格）里的 .bmp 外链转成站内 WebP（幂等）。

为什么需要
----------
360 图床的 /dr/W_H_/ 端点只对 JPEG/PNG 重新编码，**BMP 原样返回**：
同一张 400×266 的实景照片，jpg 的 240 档只有 12KB 上下，bmp 连 240 档都还有
99~152KB、720 档 303~421KB（2026-12-22 实测 3 处：中华恐龙园 / 大梅沙 /
达勒特古城）。图集格只有 215 CSS px，却要为这几张图每次多下几百 KB，
而且 BMP 在部分浏览器里不走 srcset 多档。转成 WebP(q80) 后三张合计
1044KB → 52KB（-95%），尺寸不变。

做法
----
扫 data/img_db.json 的 extra：凡是路径以 .bmp 结尾的外链，用统一出口
http_get 取回（Referer=image.so.com），Pillow 转 RGB → WebP(q80)，宽度超过
480 缩到 480，存到 img/gallery/<md5(url)[:16]>.webp，把 extra 里的 URL 换成
这个站内相对路径。来源记账在 data/gallery_local.json（站内路径 → 源 URL /
宽高 / 字节）；源文件丢了重跑本脚本会按账本从源 URL 重建。

前端对非 img/baike 的相对路径原样当 src 用（cardVariant/galleryCdnSrcset
都返回空，按单图加载），所以导出与分片照常走 export_db.py 即可。

幂等：没有 .bmp 外链、站内文件又都在时不写盘。

用法：
    python tools/localize_gallery_imgs.py --dry-run   # 只看要转什么
    python tools/localize_gallery_imgs.py             # 落盘
    python tools/export_db.py                         # 重导出源库 + 分片
"""
import argparse
import hashlib
import io
import json
import os
import sys

from PIL import Image

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import DATA, ROOT, http_get, load_json

IMG_DB = os.path.join(DATA, 'img_db.json')
LEDGER = os.path.join(DATA, 'gallery_local.json')

MAX_W = 480          # 图集格 215 CSS px，2x 屏 430 设备像素
QUALITY = 80
MAX_BYTES = 60 * 1024
UA = ('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
      '(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36')


def is_bmp(u):
    """图组外链是否指向 360 图床原样返回的 BMP"""
    return isinstance(u, str) and u.lower().split('?', 1)[0].endswith('.bmp')


def rel_for(u):
    return 'img/gallery/%s.webp' % hashlib.md5(u.encode('utf-8')).hexdigest()[:16]


def abs_of(rel):
    return os.path.join(ROOT, rel.replace('/', os.sep))


def fetch_webp(url):
    """下载一份 .bmp 并转成站内 WebP；返回 (meta, 源字节数)"""
    body = http_get(url, headers={'User-Agent': UA, 'Referer': 'https://image.so.com/'},
                    timeout=30, retries=3, backoff=0.8)
    im = Image.open(io.BytesIO(body))
    im.load()
    if im.mode != 'RGB':
        im = im.convert('RGB')
    w, h = im.size
    if w > MAX_W:
        h = max(1, round(h * MAX_W / w))
        w = MAX_W
        im = im.resize((w, h), Image.LANCZOS)
    buf = io.BytesIO()
    im.save(buf, 'WEBP', quality=QUALITY, method=6)
    data = buf.getvalue()
    if not data or len(data) >= len(body):
        raise RuntimeError('WebP 没有比源图小（%d → %d 字节）' % (len(body), len(data)))
    if len(data) > MAX_BYTES:
        raise RuntimeError('WebP 超过 %dKB（%dKB）' % (MAX_BYTES // 1024, len(data) // 1024))
    return data, {'src': url, 'w': w, 'h': h, 'bytes': len(data)}, len(body)


def write_ledger(ledger):
    tmp = LEDGER + '.tmp'
    with io.open(tmp, 'w', encoding='utf-8', newline='\n') as f:
        json.dump(ledger, f, ensure_ascii=False, indent=1, sort_keys=True)
        f.write('\n')
    os.replace(tmp, LEDGER)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--dry-run', action='store_true', help='只报告，不写盘')
    args = ap.parse_args()

    db = load_json(IMG_DB, {})
    ledger = load_json(LEDGER, {})
    changed = False
    rebuilt = 0
    converted = []

    # 1) 账本里记着、文件却不在（被误删/切换分支）：按源 URL 重建
    for rel, meta in sorted(ledger.items()):
        src = (meta or {}).get('src')
        if os.path.exists(abs_of(rel)) or not is_bmp(src):
            continue
        if args.dry_run:
            print('将重建 %s（源 %s）' % (rel, src.split('/')[-1]))
            continue
        data, rec, _raw = fetch_webp(src)
        os.makedirs(os.path.dirname(abs_of(rel)), exist_ok=True)
        tmp = abs_of(rel) + '.tmp'
        with open(tmp, 'wb') as f:
            f.write(data)
        os.replace(tmp, abs_of(rel))
        ledger[rel] = rec
        rebuilt += 1
        changed = True
        print('重建 %s  %d×%d %dKB' % (rel, rec['w'], rec['h'], rec['bytes'] // 1024))

    # 2) extra 里的 .bmp 外链 → 站内路径（同一 URL 多处复用只转一次）
    urls = {}
    for k, v in db.items():
        for u in (v.get('extra') or []):
            if is_bmp(u):
                urls.setdefault(u, []).append(k)

    for url in sorted(urls):
        keys = urls[url]
        rel = rel_for(url)
        rec = ledger.get(rel)
        if not os.path.exists(abs_of(rel)) or not rec or rec.get('src') != url:
            if args.dry_run:
                print('将转换 %-22s %s' % ('、'.join(keys), url))
                continue
            data, rec, raw = fetch_webp(url)
            os.makedirs(os.path.dirname(abs_of(rel)), exist_ok=True)
            tmp = abs_of(rel) + '.tmp'
            with open(tmp, 'wb') as f:
                f.write(data)
            os.replace(tmp, abs_of(rel))
            ledger[rel] = rec
            changed = True
            converted.append((keys, url, raw, rec))
            print('转换 %-22s %d×%d  %dKB → %s %dKB（-%.0f%%）'
                  % ('、'.join(keys), rec['w'], rec['h'], raw // 1024,
                     rel, rec['bytes'] // 1024, 100 - rec['bytes'] * 100.0 / raw))
        for k in keys:
            ex = db[k].get('extra') or []
            new_ex = [rel if u == url else u for u in ex]
            db[k]['extra'] = new_ex
            if any(is_bmp(u) for u in new_ex):
                raise RuntimeError('替换后仍有 .bmp 残留：%s' % k)
        changed = True

    if args.dry_run:
        print('[dry-run] 待转换 %d 条外链、涉及 %d 处景点；未写盘'
              % (len(urls), sum(len(v) for v in urls.values())))
        return 0

    if changed:
        # img_db.json 是全仓共用的单行 JSON：保持 common.save_json 的写法与键序
        with io.open(IMG_DB, 'w', encoding='utf-8', newline='\n') as f:
            json.dump(db, f, ensure_ascii=False)
        write_ledger(ledger)
        print('已写回 data/img_db.json 与 data/gallery_local.json（重建 %d，转换 %d）'
              % (rebuilt, len(converted)))
        print('下一步：python tools/export_db.py')
    else:
        print('无 .bmp 图组外链，无需改动（幂等）')
    return 0


if __name__ == '__main__':
    sys.exit(main())
