#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""卡片 / 封面 WebP 变体的公共编码骨架。

tools/card_webp.py（景点卡片主图）与 tools/cover_webp.py（省市卡片封面）原本各自
抄了一份「读图 → 裁白边 → 缩放编码 → 按体积逐级降质 → 写 320 小档」的实现，连
SMALL_W / SMALL_Q / METHOD 这些参数都是两份。改一处忘另一处就会出现「卡片降了、
封面没降」或两边的 320 档宽度对不上（巡检同时核两张账本）。公共部分收在这里：

    · prepare / encode —— 解码源图、裁左右纯白边（判据在 tools/img_trim.py）、
      缩到目标宽度并编码 WebP；超过体积上限就按 8/15/22 个质量点逐级降质
    · small_rel_of —— 640 档路径 → 同目录 320 档路径（只由 640 路径决定，前端
      一行正则就能推出来，见 js/img-srcset.js）
    · small_up_to_date —— 小档账本判据（w / v 与文件存在）
    · load_json / save_json —— 账本读写（缩进 0、键排序，diff 稳定）
    · write_bytes —— 临时文件 + os.replace，中断不留半张图

两个工具自己的规则（命名、账本结构、体积上限、是否降质）仍留在各自文件里。
"""
import io
import json
import os

import img_trim

try:
    from PIL import Image
except ImportError:
    Image = None

# 1x 屏小档：两处同参数（判据与 widgets 尺寸一起定，改就两边一起改）
SMALL_W = 320
SMALL_Q = 72
SMALL_MAX_BYTES = 60 * 1024
SMALL_SCHEME = 1
METHOD = 6              # WebP 编码强度：6 比默认 4 小 5~8%


def load_json(path, default):
    try:
        return json.load(io.open(path, encoding='utf-8'))
    except Exception:
        return default


def save_json(path, obj):
    io.open(path, 'w', encoding='utf-8').write(
        json.dumps(obj, ensure_ascii=False, indent=0, sort_keys=True))


def small_rel_of(big_rel, width=SMALL_W):
    """img/.../abc.webp → img/.../abc-320.webp。

    前缀而不是后缀（abc-320.webp 而不是 abc.320.webp）：后缀会跟「同名不同图」
    的命名撞车，前缀只由 640 变体的路径决定。
    """
    return big_rel[:-len('.webp')] + '-%d.webp' % width


def prepare(src_abs):
    """打开源图并裁掉左右纯白边（不缩放）。640/320 两档共用这一次解码。"""
    im = Image.open(src_abs)
    if im.mode != 'RGB':
        im = im.convert('RGB')
    # 拼版图 / 带白框的扫描图，缩到 640 宽后白框就成了卡片两边的白条。
    # 判定在 tools/img_trim.py，只认「近白 + 极平 + 与画面之间有硬边」的左右白边。
    return img_trim.apply(im)


def encode(im0, width, quality, max_bytes, dest_abs=None):
    """把已裁好的图缩到 width 宽编码；超过 max_bytes 就逐级降质。

    绝大多数照片 q70 就够（640 档中位 36KB）；少数满屏细节的（密集瓦顶、树林、
    岩壁）q70 也要 120KB+，那是这张图本身的信息量，不是参数问题。逐级降质能把
    它们压到上限内，代价是局部略糊 —— 只在 170px 高的卡片上出现，看不出来。
    max_bytes 给得极大（封面 10**9）时只走第一档质量，等价于不降质。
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
        write_bytes(dest_abs, data)
    return len(data), im.width, im.height, used_q


def write_bytes(dest_abs, data):
    os.makedirs(os.path.dirname(dest_abs), exist_ok=True)
    tmp = dest_abs + '.tmp'
    io.open(tmp, 'wb').write(data)
    os.replace(tmp, dest_abs)


def small_up_to_date(meta, small_abs, force, width=SMALL_W, scheme=SMALL_SCHEME):
    s = (meta or {}).get('small') or {}
    return bool(not force and s.get('w') == width and s.get('v') == scheme
                and os.path.exists(small_abs))
