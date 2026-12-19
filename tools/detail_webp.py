#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""景点详情封面「宽幅 WebP」变体：把主图按 3:1 居中裁带后再编码。

为什么需要：
  详情弹窗的封面 .intro-cover 是 `min(720px, 94vw) × 240px`，`object-fit: cover`
  默认居中裁切。桌面宽度（≥640px）下容器比例约 3:1（最宽 720×240），800×533 的
  主图有约 55% 的像素（上下两条）解码出来就被 CSS 裁掉、从头到尾没上过屏：
    · 中山陵主图 127KB JPEG，真正显示的只有中间 627×209 那一条；
    · 逐点看 16 张样本：3:1 中带 WebP(q75) 平均 30KB，原图 78KB（-61%）。
  详情页打开时本来就要拉原图做封面（中位 76KB），换成这个变体后封面字节
  降到原来的四成，画面与 CSS 当前裁出来的完全一致（同宽、同中带、同一处裁切线）。

为什么只有一档、且只管桌面宽度：
  前端用 <picture><source media="(min-width: 640px)"> 接这个变体；窄屏（手机竖屏
  约 1.5:1）把 3:1 横带裁得太狠，继续用原图（不回归）。不缩放宽高以外的像素：
  变体宽度 = 源图宽度（裁过白边后），2x 屏上像素密度与今天用原图时一模一样。

不做什么：
  · 不动原图（img/baike/*.jpg）。缩略图、3D 看板、图集仍指着原图。
  · 不做窄屏第二档：窄屏保持原样，避免为一条边再翻倍仓库体积。

落点与命名：
  img/baike/<stem>.jpg  →  img/detail/<stem>.webp   （3:1 中带，q75，method 6）
  映射只由源路径决定（与 img/card/ 同一套规则），前端不随包下发清单。
  data/detail_webp.json  变体 → 源图的账本（巡检靠它回查源图）。

用法：
  python tools/detail_webp.py               # 幂等：只补缺的变体
  python tools/detail_webp.py --force       # 重编码全部
  python tools/detail_webp.py --dry-run     # 只算体积，不写文件
"""
import os
import sys
from concurrent.futures import ThreadPoolExecutor

# 编码骨架（裁白边 / 逐级降质 / 账本读写 / 原子写盘）与 card_webp、cover_webp 共用一份，
# 见 tools/webp_core.py。本文件只留「详情封面」自己的规则：裁切比例、命名、账本。
from webp_core import Image, load_json, save_json, prepare as _prepare, encode
from card_webp import read_main_images

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA = os.path.join(ROOT, 'data')
MANIFEST = os.path.join(DATA, 'detail_webp.json')

QUALITY = 75
MAX_BYTES = 96 * 1024   # 单张上限；超了按 webp_core.encode 的 8/15/22 点逐级降质
SCHEME = 1              # 改了取景/编码策略就 +1，重跑会重编码
ASPECT = 3.0            # 与 styles/main.css 的 .intro-cover 在桌面宽度下的比例一致
MIN_SRC_W = 240         # 比这还窄的源图不裁（裁完只剩一条，放大后更糊）


def variant_rel(src_rel):
    """img/baike/abc.jpg → img/detail/abc.webp（只由源路径决定，重跑不换名）"""
    return 'img/detail/%s.webp' % os.path.basename(src_rel)[:-4]


def crop_band(im, aspect=ASPECT):
    """居中裁出 aspect:1 的横带（等价于 CSS object-fit: cover 的默认居中裁切）。"""
    w, h = im.size
    if w < MIN_SRC_W:
        return im
    ch = min(h, max(1, int(round(w / aspect))))
    top = (h - ch) // 2
    return im.crop((0, top, w, top + ch))


def _up_to_date(meta, src_rel, out_abs, force):
    return bool(not force and meta and meta.get('src') == src_rel
                and meta.get('v') == SCHEME and os.path.exists(out_abs))


def ensure(src_rel, manifest, force=False, dry=False):
    out_rel = variant_rel(src_rel)
    src_abs = os.path.join(ROOT, src_rel.replace('/', os.sep))
    out_abs = os.path.join(ROOT, out_rel.replace('/', os.sep))
    if not os.path.exists(src_abs):
        return None, 0, 0
    src_bytes = os.path.getsize(src_abs)
    meta = manifest.get(out_rel)
    if _up_to_date(meta, src_rel, out_abs, force):
        return out_rel, src_bytes, meta.get('bytes', 0)

    im0 = crop_band(_prepare(src_abs))
    if dry:
        n, _w, _h, _q = encode(im0, im0.width, QUALITY, MAX_BYTES)
        return out_rel, src_bytes, n
    n, w, h, q = encode(im0, im0.width, QUALITY, MAX_BYTES, out_abs)
    manifest[out_rel] = {'src': src_rel, 'w': w, 'h': h, 'q': q, 'v': SCHEME, 'bytes': n}
    return out_rel, src_bytes, n


def main():
    force = '--force' in sys.argv
    dry = '--dry-run' in sys.argv
    if not Image:
        print('缺少 Pillow（pip install pillow），无法编码 WebP')
        return 1
    srcs = sorted(read_main_images())
    manifest = load_json(MANIFEST, {})
    before = after = 0
    with ThreadPoolExecutor(max_workers=8) as ex:
        for rel, sb, nb in ex.map(lambda s: ensure(s, manifest, force, dry), srcs):
            before += sb
            after += nb
    if dry:
        print('dry-run：%d 张详情封面，%dKB → %dKB（%+.0f%%），未落盘'
              % (len(srcs), before / 1024, after / 1024,
                 (after - before) * 100.0 / max(1, before)))
        return 0
    save_json(MANIFEST, manifest)
    missing = [s for s in srcs
               if not os.path.exists(os.path.join(ROOT, variant_rel(s).replace('/', os.sep)))]
    print('详情封面宽幅变体：%d 张，%dKB → %dKB（%+.0f%%）→ img/detail/、data/detail_webp.json'
          % (len(srcs), before / 1024, after / 1024,
             (after - before) * 100.0 / max(1, before)))
    if missing:
        print('有 %d 张没生成成功：%s' % (len(missing), '、'.join(missing[:5])))
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
