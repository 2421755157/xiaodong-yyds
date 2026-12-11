#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""卡片封面 WebP 变体：把 720~800px 的 JPEG 原图压成两档 WebP（640 / 320）。

为什么需要：
  省份/城市卡片的封面在页面上只占 280~300 CSS px（2x 屏 560~600 设备像素），但一直
  直接引用原图 —— 省封面是 720~800 宽的图搜 JPEG，城市封面直接复用景点主图
  （800px JPEG，单张 50~100KB）。进站第一屏 21 张省封面 1.2MB、进省后一屏
  21 张城市封面 1.5MB，是整个站点最重的两块。
  改走 640px WebP（q75、method 6）后同样的画面 JPEG→WebP 再叠一层缩放，
  省份封面 2154KB → 1115KB（-48%），城市封面 30049KB → 13993KB（-53%）。

为什么还要一档 320：
  640 是照 2x 屏定的。1x 屏（1080p 笔记本、外接显示器、没开缩放的 Windows）上
  卡片只有 280~300 设备像素宽，下 640 等于白扔 2 倍多像素。320 档实测是 640 档的
  25%（省网格 12 张 366KB → 约 95KB），1x 屏上看不出差别。前端用 <img srcset>
  让浏览器按 devicePixelRatio 自己挑：1x 取 320，1.5x 以上取 640。

不做什么：
  · 不动原图（img/cover/*.jpg、img/baike/*.jpg）。景点详情的大图、缩略图
    生成（build_thumbs）都还指着原图，这里只产出"卡片封面专用"的小副本。
  · 不做 <picture>/JPEG 回退。本站在 2026 年的目标浏览器（Chromium/WebKit/
    Firefox 全部支持 WebP，且本身已经依赖 ES module + importmap + WebGL）不需要
    JPEG 回退；真取不到图时 wireCover 的 onerror 会退成渐变底 + 地名，不会破版。

落点与命名：
  img/cover/pv-<md5(源路径)[:16]>.webp        省份封面 640 档（2x 屏）
  img/cover/pv-<md5(源路径)[:16]>-320.webp    省份封面 320 档（1x 屏）
  img/cover/ct-<md5(源路径)[:16]>.webp        城市封面 640 档
  img/cover/ct-<md5(源路径)[:16]>-320.webp    城市封面 320 档
  data/cover_webp.json                        变体 → 源图的账本（巡检靠它回查源图），
                                              320 档记在条目内的 small 字段

用法：
  python tools/cover_webp.py               # 幂等：只补缺的变体，已有则跳过
  python tools/cover_webp.py --force       # 重编码全部（改了 TARGET_W/QUALITY 时用）
  python tools/cover_webp.py --dry-run     # 只算体积，不写文件
"""
import hashlib
import io
import json
import os
import re
import sys
from concurrent.futures import ThreadPoolExecutor

import img_trim

try:
    from PIL import Image
except ImportError:
    Image = None

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
JS = os.path.join(ROOT, 'js')
DATA = os.path.join(ROOT, 'data')
MANIFEST = os.path.join(DATA, 'cover_webp.json')
DB = os.path.join(JS, 'cover-db.js')

TARGET_W = 640          # 卡片 280~300 CSS px × 2x = 560~600 设备像素，640 刚好不留浪费
QUALITY = 75
SCHEME = 2              # 账本方案版本：改了取景/编码策略就 +1，重跑会重编码
                        # 2：先裁左右纯白边再缩放（tools/img_trim.py）
METHOD = 6              # WebP 编码强度：6 比默认 4 小 5~8%，单图约 0.3s

# 小档：1x 屏专用（判据与 tools/card_webp.py 同一套，别各改各的）
SMALL_W = 320
SMALL_Q = 72
SMALL_MAX_BYTES = 60 * 1024
SMALL_SCHEME = 1

HEADER = (
    '// ═══ 省市卡片封面（省份为手工指定的地标实景，城市取本城景点里够清晰的一张）═══\n'
    '// 生成：tools/build_covers.py（选图）→ tools/cover_webp.py（640/320 宽 WebP 变体）\n'
    '// 原图留在 img/cover/ 与 img/baike/ 下，这里指向 img/cover/*.webp 的卡片专用副本\n'
    '// 320 档是同目录下的 *-320.webp（前端按 devicePixelRatio 走 srcset 挑）\n'
    '// 缺项时前端回退到原渐变底色，不会出现破图\n')


def load_json(path, default):
    try:
        return json.load(io.open(path, encoding='utf-8'))
    except Exception:
        return default


def save_json(path, obj):
    io.open(path, 'w', encoding='utf-8').write(
        json.dumps(obj, ensure_ascii=False, indent=0, sort_keys=True))


def variant_rel(src_rel, prefix):
    """变体路径只由源路径决定，重跑不会换名（换了名就等于缓存全部失效）"""
    h = hashlib.md5(src_rel.encode('utf-8')).hexdigest()[:16]
    return 'img/cover/%s-%s.webp' % (prefix, h)


def small_rel_of(big_rel):
    """img/cover/pv-xxxx.webp → img/cover/pv-xxxx-320.webp（前缀由 640 档路径决定）"""
    return big_rel[:-len('.webp')] + '-%d.webp' % SMALL_W


def _prepare(src_abs):
    im = Image.open(src_abs)
    if im.mode != 'RGB':
        im = im.convert('RGB')
    # 与卡片图同一套判据（tools/img_trim.py）：带白框的封面缩到 640 宽之后，
    # 省份/城市网格上就是一条白边（实测南通那张右侧 67px）。
    return img_trim.apply(im)


def _encode(im0, width, quality, max_bytes, dest_abs=None):
    im = im0
    if im.width > width:
        im = im.resize((width, max(1, round(im.height * width / im.width))),
                       Image.LANCZOS)
    used_q = quality
    for q in (quality, quality - 8, quality - 15, quality - 22):
        buf = io.BytesIO()
        im.save(buf, 'WEBP', quality=q, method=METHOD)
        data = buf.getvalue()
        used_q = q
        if len(data) <= max_bytes:
            break
    if dest_abs:
        tmp = dest_abs + '.tmp'
        io.open(tmp, 'wb').write(data)
        os.replace(tmp, dest_abs)
    return len(data), im.width, im.height, used_q


def _small_up_to_date(meta, small_abs, force):
    s = (meta or {}).get('small') or {}
    return bool(not force and s.get('w') == SMALL_W and s.get('v') == SMALL_SCHEME
                and os.path.exists(small_abs))


def ensure(rel, prefix, manifest, force=False, dry=False):
    """把一个封面地址换成它的 WebP 变体，返回 640 档变体路径（同时补 320 档）。

    rel 已经是变体时（重跑/复跑），从账本里找回源图再校验，不会二次套娃。
    """
    if rel.endswith('.webp'):
        meta = manifest.get(rel)
        if not meta or not meta.get('src'):
            raise ValueError('封面指向 %s，但账本里没有它的源图（先跑一次不带 --force 的转换）' % rel)
        src_rel = meta['src']
    else:
        src_rel = rel

    out_rel = variant_rel(src_rel, prefix)
    small_rel = small_rel_of(out_rel)
    src_abs = os.path.join(ROOT, src_rel.replace('/', os.sep))
    out_abs = os.path.join(ROOT, out_rel.replace('/', os.sep))
    small_abs = os.path.join(ROOT, small_rel.replace('/', os.sep))
    if not os.path.exists(src_abs):
        raise ValueError('源图不存在：%s' % src_rel)

    meta = manifest.get(out_rel)
    need_big = not (not force and meta and meta.get('src') == src_rel
                    and meta.get('w') == TARGET_W and meta.get('q') == QUALITY
                    and meta.get('v') == SCHEME and os.path.exists(out_abs))
    need_small = not _small_up_to_date(meta, small_abs, force)
    if need_big or need_small:
        if dry:
            im0 = _prepare(src_abs)          # 只算体积，不落盘
            if need_big:
                _encode(im0, TARGET_W, QUALITY, 10 ** 9)
            if need_small:
                _encode(im0, SMALL_W, SMALL_Q, SMALL_MAX_BYTES)
        else:
            im0 = _prepare(src_abs)          # 两档都要时只解码一次
            if need_big:
                n, w, h, q = _encode(im0, TARGET_W, QUALITY, 10 ** 9, out_abs)
                meta = {'src': src_rel, 'w': w, 'h': h, 'q': QUALITY, 'v': SCHEME, 'bytes': n}
                meta['small'] = (manifest.get(out_rel) or {}).get('small')
            if need_small:
                sn, sw, sh, sq = _encode(im0, SMALL_W, SMALL_Q, SMALL_MAX_BYTES, small_abs)
                meta['small'] = {'p': small_rel, 'w': sw, 'h': sh, 'q': sq,
                                 'v': SMALL_SCHEME, 'bytes': sn}
            manifest[out_rel] = meta
    return out_rel


def optimize_map(mapping, prefix, manifest, force=False, dry=False):
    """{键: 封面地址} → {键: 变体地址}，顺手把账本补全"""
    out = {}
    for k, rel in mapping.items():
        out[k] = ensure(rel, prefix, manifest, force=force, dry=dry)
    return out


def write_db(prov_cover, city_cover):
    body = (HEADER
            + 'export const PROV_COVER = '
            + json.dumps(dict(sorted(prov_cover.items())), ensure_ascii=False, indent=0) + ';\n\n'
            + 'export const CITY_COVER = '
            + json.dumps(city_cover, ensure_ascii=False, indent=0) + ';\n')
    io.open(DB, 'w', encoding='utf-8').write(body)


def read_db():
    src = io.open(DB, encoding='utf-8').read()

    def block(name):
        m = re.search(name + r'\s*=\s*(\{.*?\n\});', src, re.S)
        return json.loads(m.group(1)) if m else {}

    return block('PROV_COVER'), block('CITY_COVER')


def main():
    force = '--force' in sys.argv
    dry = '--dry-run' in sys.argv
    if not Image:
        print('缺少 Pillow（pip install pillow），无法编码 WebP')
        return 1

    prov, city = read_db()
    if not prov or not city:
        print('js/cover-db.js 里读不到封面字典，先跑 tools/build_covers.py')
        return 1
    manifest = load_json(MANIFEST, {})

    before = 0
    for rel in list(prov.values()) + list(city.values()):
        p = os.path.join(ROOT, rel.replace('/', os.sep))
        before += os.path.getsize(p) if os.path.exists(p) else 0

    with ThreadPoolExecutor(max_workers=6) as ex:
        fut_p = ex.submit(optimize_map, prov, 'pv', manifest, force, dry)
        fut_c = ex.submit(optimize_map, city, 'ct', manifest, force, dry)
        prov_new = fut_p.result()
        city_new = fut_c.result()

    if dry:
        missing = sum(1 for r in list(prov_new.values()) + list(city_new.values())
                      if not os.path.exists(os.path.join(ROOT, r.replace('/', os.sep))))
        print('dry-run：省份 %d 张、城市 %d 张封面，需编码 %d 张（未落盘）'
              % (len(prov_new), len(city_new), missing))
        return 0

    save_json(MANIFEST, manifest)
    write_db(prov_new, city_new)

    after = small_total = 0
    small_n = 0
    for rel in list(prov_new.values()) + list(city_new.values()):
        p = os.path.join(ROOT, rel.replace('/', os.sep))
        after += os.path.getsize(p) if os.path.exists(p) else 0
        sp = os.path.join(ROOT, small_rel_of(rel).replace('/', os.sep))
        if os.path.exists(sp):
            small_n += 1
            small_total += os.path.getsize(sp)
    print('封面变体：省份 %d 张、城市 %d 张，%dKB → %dKB（%+.0f%%）→ js/cover-db.js'
          % (len(prov_new), len(city_new), before / 1024, after / 1024,
             (after - before) * 100.0 / max(1, before)))
    print('  %d 宽小档：%d 张、%dKB（平均 %.1fKB）'
          % (SMALL_W, small_n, small_total / 1024, small_total / 1024.0 / max(1, small_n)))
    orphan = [k for k in manifest
              if k not in set(prov_new.values()) | set(city_new.values())]
    if orphan:
        print('账本里有 %d 条不再被引用的旧变体（可删，无害）' % len(orphan))
    return 0


if __name__ == '__main__':
    sys.exit(main())
