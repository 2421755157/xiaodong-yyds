#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""景点卡片主图 WebP 变体：把 720~800px 的景点主图压成 640 宽的 WebP。

为什么需要：
  景点列表（城市层）一屏十来张卡片，每张卡片的主图都是 800px JPEG（中位 84KB，
  最大的 130KB+）。南京一层 12 张卡就是 930KB，比整个省网格（617KB）还重，
  而卡片图在页面上只有 170px 高、宽 280~400 CSS px（2x 屏 560~800 设备像素）。
  改走 640 宽 WebP 后同样的画面 JPEG→WebP 再叠一层缩放，卡片图合计约 -46%。

不做什么：
  · 不动原图（img/baike/*.jpg）。详情页大图、图集、3D 看板、缩略图生成
    （build_thumbs）都还指着原图，这里只产出「卡片专用」的小副本。
  · 不做 <picture>/srcset 双格式：本站在 2026 年的目标浏览器（Chromium/WebKit/
    Firefox 全都支持 WebP，且本身已经依赖 ES module + importmap + WebGL）不需要
    JPEG 回退。真取不到变体时 app.js 的 robustImg 会退回原图，而不是留空框。

落点与命名：
  img/baike/<stem>.jpg  →  img/card/<stem>.webp
  同名不同目录，映射只由源路径决定 —— 前端不需要额外的映射表，也不会重跑换名
  （换了名就等于缓存全部失效）。
  data/card_webp.json                        变体 → 源图的账本（巡检靠它回查源图）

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
Q_STEPS = (QUALITY, QUALITY - 8, QUALITY - 15, QUALITY - 22)
SCHEME = 3              # 账本方案版本：改了取景/编码策略就 +1，重跑会重编码
                        # 3：先裁左右纯白边再缩放（tools/img_trim.py）
METHOD = 6              # WebP 编码强度：6 比默认 4 小 5~8%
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


def _encode(src_abs, dest_abs=None):
    """编码一张卡片图：先裁白边、再缩到 640，超 MAX_BYTES 就逐级降质。

    绝大多数照片 q70 就够（中位 36KB）；少数满屏细节的（密集瓦顶、树林、岩壁）
    q70 也要 120KB+，那是这张图本身的信息量，不是参数问题。逐级降质能把它们
    压到上限内，代价是局部略糊 —— 只在 170px 高的卡片上出现，看不出来。
    """
    im = Image.open(src_abs)
    if im.mode != 'RGB':
        im = im.convert('RGB')
    # 拼版图 / 带白框的扫描图，缩到 640 宽后白框就成了卡片两边的白条。
    # 判定在 tools/img_trim.py，只认「近白 + 极平 + 与画面之间有硬边」的左右白边。
    im = img_trim.apply(im)
    if im.width > TARGET_W:
        im = im.resize((TARGET_W, max(1, round(im.height * TARGET_W / im.width))),
                       Image.LANCZOS)
    used_q = QUALITY
    for q in Q_STEPS:
        buf = io.BytesIO()
        im.save(buf, 'WEBP', quality=q, method=METHOD)
        data = buf.getvalue()
        used_q = q
        if len(data) <= MAX_BYTES:
            break
    if dest_abs:
        os.makedirs(os.path.dirname(dest_abs), exist_ok=True)
        tmp = dest_abs + '.tmp'
        io.open(tmp, 'wb').write(data)
        os.replace(tmp, dest_abs)
    return len(data), im.width, im.height, used_q


def ensure(src_rel, manifest, force=False, dry=False):
    out_rel = variant_rel(src_rel)
    src_abs = os.path.join(ROOT, src_rel.replace('/', os.sep))
    out_abs = os.path.join(ROOT, out_rel.replace('/', os.sep))
    if not os.path.exists(src_abs):
        return None, 0, 0
    src_bytes = os.path.getsize(src_abs)
    meta = manifest.get(out_rel)
    up_to_date = (not force and meta and meta.get('src') == src_rel
                  and meta.get('v') == SCHEME and meta.get('w') == TARGET_W
                  and os.path.exists(out_abs))
    if up_to_date:
        return out_rel, src_bytes, meta.get('bytes', 0)
    if dry:
        n, w, h, q = _encode(src_abs)
    else:
        n, w, h, q = _encode(src_abs, out_abs)
        manifest[out_rel] = {'src': src_rel, 'w': w, 'h': h, 'q': q, 'v': SCHEME, 'bytes': n}
    return out_rel, src_bytes, n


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
    # 用线程池：单张 WebP(method=6) 约 60~120ms，1920 张串行要三分钟
    with ThreadPoolExecutor(max_workers=8) as ex:
        for rel, sb, nb in ex.map(lambda s: ensure(s, manifest, force, dry), srcs):
            before += sb
            after += nb

    if dry:
        print('dry-run：%d 张卡片主图，%dKB → %dKB（%+.0f%%），未落盘'
              % (len(srcs), before / 1024, after / 1024,
                 (after - before) * 100.0 / max(1, before)))
        return 0

    save_json(MANIFEST, manifest)
    missing = [s for s in srcs
               if not os.path.exists(os.path.join(ROOT, variant_rel(s).replace('/', os.sep)))]
    print('卡片主图变体：%d 张，%dKB → %dKB（%+.0f%%）→ img/card/、data/card_webp.json'
          % (len(srcs), before / 1024, after / 1024,
             (after - before) * 100.0 / max(1, before)))
    if missing:
        print('有 %d 张没生成成功：%s' % (len(missing), '、'.join(missing[:5])))
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
