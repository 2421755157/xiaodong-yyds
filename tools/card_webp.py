#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""景点卡片主图 WebP 变体：把 720~800px 的景点主图压成两档 WebP（640 / 320）。

为什么需要：
  景点列表（城市层）一屏十来张卡片，每张卡片的主图都是 800px JPEG（中位 84KB，
  最大的 130KB+）。南京一层 12 张卡就是 930KB，比整个省网格（617KB）还重，
  而卡片图在页面上只有 170px 高、宽 280~400 CSS px。
  改走 640 宽 WebP 后同样的画面 JPEG→WebP 再叠一层缩放，卡片图合计约 -46%。

为什么还要一档 320：
  640 是照 2x 屏（280~300 CSS px × 2）定的。1x 屏（1080p 笔记本、外接显示器、
  没开缩放的 Windows）上这张图只显示 280~300 设备像素，下 640 等于把 2.3 倍的
  像素白扔了 —— 实测 640 版中位 36KB，320 版只要 9~17KB（约 25%），肉眼看不出
  差别（浏览器本来就要把它缩小 2.3 倍再画）。所以两档都产出，交给 <img srcset>
  按 devicePixelRatio 自己挑：1x 取 320，1.5x 以上取 640，谁也不吃亏。

不做什么：
  · 不动原图（img/baike/*.jpg）。详情页大图、图集、3D 看板、缩略图生成
    （build_thumbs）都还指着原图，这里只产出「卡片专用」的小副本。
  · 不做 <picture>/JPEG 回退：本站在 2026 年的目标浏览器（Chromium/WebKit/
    Firefox 全都支持 WebP，且本身已经依赖 ES module + importmap + WebGL）不需要
    JPEG 回退；真取不到变体时 app.js 的 robustImg 会退回原图，而不是留空框。

落点与命名：
  img/baike/<stem>.jpg  →  img/card/<stem>.webp        640 宽（2x 屏）
                        →  img/card/<stem>-320.webp    320 宽（1x 屏）
  同名不同目录，映射只由源路径决定 —— 前端不需要额外的映射表，也不会重跑换名
  （换了名就等于缓存全部失效）。
  data/card_webp.json   变体 → 源图的账本（巡检靠它回查源图），320 档记在
                        条目内的 small 字段里，不另起一行（一张源图一条记录）。

用法：
  python tools/card_webp.py               # 幂等：只补缺的变体，已有则跳过
  python tools/card_webp.py --force       # 重编码全部（改了 TARGET_W/QUALITY 时用）
  python tools/card_webp.py --dry-run     # 只算体积，不写文件
"""
import io
import json
import os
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
MANIFEST = os.path.join(DATA, 'card_webp.json')
DB = os.path.join(JS, 'spot-images-db.js')

TARGET_W = 640          # 卡片宽 280~400 CSS px，2x 屏最多 800 设备像素；640 是折中
QUALITY = 70
MAX_BYTES = 90 * 1024   # 单张上限：极少数满屏细节的照片 q70 也要 140KB，逐级降质压下来
SCHEME = 3              # 账本方案版本：改了取景/编码策略就 +1，重跑会重编码
                        # 3：先裁左右纯白边再缩放（tools/img_trim.py）
METHOD = 6              # WebP 编码强度：6 比默认 4 小 5~8%

# 小档：1x 屏专用。宽度按卡片最小宽 280 CSS px 取 320（留 14% 余量，够浏览器
# 在 0.5px 取整时不做上采样）。质量 72 而不是 70 —— 320 宽的画面细节本来就少，
# 压太狠在文字/栏杆边缘会糊，而这一档每张只有 10KB 上下，多给 2 个质量点很便宜。
SMALL_W = 320
SMALL_Q = 72
SMALL_MAX_BYTES = 60 * 1024
SMALL_SCHEME = 1        # 小档自己的方案版本：改了 SMALL_W/SMALL_Q 就 +1
MIN_SRC_BYTES = 0       # 0 = 全部生成：映射必须全覆盖，否则前端要靠 404 才知道没有


def load_json(path, default):
    try:
        return json.load(io.open(path, encoding='utf-8'))
    except Exception:
        return default


def save_json(path, obj):
    io.open(path, 'w', encoding='utf-8').write(
        json.dumps(obj, ensure_ascii=False, indent=0, sort_keys=True))


def read_main_images():
    """js/spot-images-db.js 是运行时真正会用到的主图集合（导出层已做过去重/过滤），
    以它为准 —— 拿 data/img_db.json 会多生成一批前端永远取不到的变体。"""
    s = io.open(DB, encoding='utf-8').read()
    i = s.index('SPOT_IMAGES_DB')
    data = json.loads(s[s.index('{', i):s.rindex('}') + 1])
    out = set()
    for v in data.values():
        u = v[0] if isinstance(v, list) else None
        if isinstance(u, str) and u.startswith('img/baike/') and u.endswith('.jpg'):
            out.add(u)
    return out


def variant_rel(src_rel):
    """img/baike/abc.jpg → img/card/abc.webp（只由源路径决定，重跑不换名）"""
    stem = os.path.basename(src_rel)[:-4]
    return 'img/card/%s.webp' % stem


def small_rel_of(big_rel):
    """img/card/abc.webp → img/card/abc-320.webp。

    前缀而不是后缀（abc-320.webp 而不是 abc.320.webp）：后缀会跟"同名不同图"
    的命名撞车，前缀只由 640 变体的路径决定，前端一行正则就能推出来。
    """
    return big_rel[:-len('.webp')] + '-%d.webp' % SMALL_W


def _prepare(src_abs):
    """打开源图并裁掉左右纯白边（不缩放）。640/320 两档共用这一次解码。"""
    im = Image.open(src_abs)
    if im.mode != 'RGB':
        im = im.convert('RGB')
    # 拼版图 / 带白框的扫描图，缩到 640 宽后白框就成了卡片两边的白条。
    # 判定在 tools/img_trim.py，只认「近白 + 极平 + 与画面之间有硬边」的左右白边。
    return img_trim.apply(im)


def _encode(im0, width, quality, max_bytes, dest_abs=None):
    """把已裁好的图缩到 width 宽编码；超过 max_bytes 就逐级降质。

    绝大多数照片 q70 就够（640 档中位 36KB）；少数满屏细节的（密集瓦顶、树林、
    岩壁）q70 也要 120KB+，那是这张图本身的信息量，不是参数问题。逐级降质能把
    它们压到上限内，代价是局部略糊 —— 只在 170px 高的卡片上出现，看不出来。
    """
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
        os.makedirs(os.path.dirname(dest_abs), exist_ok=True)
        tmp = dest_abs + '.tmp'
        io.open(tmp, 'wb').write(data)
        os.replace(tmp, dest_abs)
    return len(data), im.width, im.height, used_q


def _up_to_date(meta, src_rel, out_abs, force):
    return bool(not force and meta and meta.get('src') == src_rel
                and meta.get('v') == SCHEME and meta.get('w') == TARGET_W
                and os.path.exists(out_abs))


def _small_up_to_date(meta, small_abs, force):
    s = (meta or {}).get('small') or {}
    return bool(not force and s.get('w') == SMALL_W and s.get('v') == SMALL_SCHEME
                and os.path.exists(small_abs))


def ensure(src_rel, manifest, force=False, dry=False):
    out_rel = variant_rel(src_rel)
    small_rel = small_rel_of(out_rel)
    src_abs = os.path.join(ROOT, src_rel.replace('/', os.sep))
    out_abs = os.path.join(ROOT, out_rel.replace('/', os.sep))
    small_abs = os.path.join(ROOT, small_rel.replace('/', os.sep))
    if not os.path.exists(src_abs):
        return None, 0, 0
    src_bytes = os.path.getsize(src_abs)
    meta = manifest.get(out_rel)
    need_big = not _up_to_date(meta, src_rel, out_abs, force)
    need_small = not _small_up_to_date(meta, small_abs, force)
    if not need_big and not need_small:
        return out_rel, src_bytes, meta.get('bytes', 0)

    if dry:
        im0 = _prepare(src_abs)
        if need_big:
            n, _w, _h, _q = _encode(im0, TARGET_W, QUALITY, MAX_BYTES)
        if need_small:
            n, _w, _h, _q = _encode(im0, SMALL_W, SMALL_Q, SMALL_MAX_BYTES)
        return out_rel, src_bytes, n

    im0 = _prepare(src_abs)          # 两档都要时只解码一次
    if need_big:
        n, w, h, q = _encode(im0, TARGET_W, QUALITY, MAX_BYTES, out_abs)
        meta = {'src': src_rel, 'w': w, 'h': h, 'q': q, 'v': SCHEME, 'bytes': n}
        meta['small'] = (manifest.get(out_rel) or {}).get('small')   # 先保住旧的小档记录
    if need_small:
        sn, sw, sh, sq = _encode(im0, SMALL_W, SMALL_Q, SMALL_MAX_BYTES, small_abs)
        meta['small'] = {'p': small_rel, 'w': sw, 'h': sh, 'q': sq,
                         'v': SMALL_SCHEME, 'bytes': sn}
    manifest[out_rel] = meta
    return out_rel, src_bytes, meta.get('bytes', 0)


def main():
    force = '--force' in sys.argv
    dry = '--dry-run' in sys.argv
    if not Image:
        print('缺少 Pillow（pip install pillow），无法编码 WebP')
        return 1
    if not os.path.exists(DB):
        print('js/spot-images-db.js 不存在（跑 python tools/export_db.py）')
        return 1

    srcs = sorted(read_main_images())
    manifest = load_json(MANIFEST, {})
    before = after = 0
    # 用线程池：单张 WebP(method=6) 约 60~120ms，1900 张串行要三分钟
    with ThreadPoolExecutor(max_workers=8) as ex:
        for rel, sb, nb in ex.map(lambda s: ensure(s, manifest, force, dry), srcs):
            before += sb
            after += nb

    small_total = 0
    small_n = 0
    for s in srcs:
        p = os.path.join(ROOT, small_rel_of(variant_rel(s)).replace('/', os.sep))
        if os.path.exists(p):
            small_n += 1
            small_total += os.path.getsize(p)

    if dry:
        print('dry-run：%d 张卡片主图，%dKB → %dKB（%+.0f%%），未落盘'
              % (len(srcs), before / 1024, after / 1024,
                 (after - before) * 100.0 / max(1, before)))
        return 0

    save_json(MANIFEST, manifest)
    missing = [s for s in srcs
               if not os.path.exists(os.path.join(ROOT, variant_rel(s).replace('/', os.sep)))
               or not os.path.exists(os.path.join(
                   ROOT, small_rel_of(variant_rel(s)).replace('/', os.sep)))]
    print('卡片主图变体：%d 张，%dKB → %dKB（%+.0f%%）→ img/card/、data/card_webp.json'
          % (len(srcs), before / 1024, after / 1024,
             (after - before) * 100.0 / max(1, before)))
    print('  %d 宽小档：%d 张、%dKB（平均 %.1fKB）'
          % (SMALL_W, small_n, small_total / 1024,
             small_total / 1024.0 / max(1, small_n)))
    if missing:
        print('有 %d 张没生成成功：%s' % (len(missing), '、'.join(missing[:5])))
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
