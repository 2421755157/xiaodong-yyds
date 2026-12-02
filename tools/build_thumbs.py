# -*- coding: utf-8 -*-
"""生成详情页「同城别处」用的 240px 缩略图：img/thumb/<子目录>/<名>@240.webp。

为什么需要：
    .rel-item img 在样式里是 104×78（2x 屏 208×156），可它拿到的是
    getSpotCover() 返回的**主图原图**——800×534、单张 32~118KB。
    一屏 6 张就是把 404KB 花在 6 个邮票大的格子上，占详情弹窗图片字节的六成。
    这些图的用途只有一个：让人认出「这是哪一处」，240px 足够。

规格：
    · 宽度 240（2x 屏 218% 余量），等比缩放，绝不放大（原图更窄就照原样）
    · WebP q=78：抽样 40 张，240px 平均 8.4KB（JPEG 同宽 10.3KB）
    · 输出 img/thumb/baike/<hash>@240.webp，与源文件同名、只换后缀

幂等：目标比源文件新就跳过；--force 强制重做。
前端：js/thumb.js 按同一规则拼路径，加载失败自动退回原图（见 app.js renderRelated）。

用法：
    python tools/build_thumbs.py            # 增量补齐
    python tools/build_thumbs.py --force    # 全部重做
"""
import io
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import DATA, load_json

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT_DIR = os.path.join(ROOT, 'img', 'thumb')
WIDTH = 240
QUALITY = 78
FORCE = '--force' in sys.argv

try:
    from PIL import Image
except Exception:
    sys.exit('需要 Pillow：python -m pip install pillow')


def thumb_rel(src_rel):
    """img/baike/abc.jpg → baike/abc@240.webp（与 js/thumb.js 的规则一致）。"""
    rel = src_rel[len('img/'):] if src_rel.startswith('img/') else src_rel
    base, _ext = os.path.splitext(rel)
    return base + '@%d.webp' % WIDTH


def main():
    db = load_json(os.path.join(DATA, 'img_db.json')) or {}
    srcs = sorted({v['u'] for v in db.values()
                   if isinstance(v, dict) and str(v.get('u', '')).startswith('img/')})
    built = skipped = failed = 0
    total = 0
    for src_rel in srcs:
        src = os.path.join(ROOT, src_rel)
        dst = os.path.join(OUT_DIR, thumb_rel(src_rel))
        if not os.path.exists(src):
            failed += 1
            print('  源图缺失:', src_rel)
            continue
        if not FORCE and os.path.exists(dst) and os.path.getmtime(dst) >= os.path.getmtime(src):
            skipped += 1
            total += os.path.getsize(dst)
            continue
        try:
            im = Image.open(src)
            im = im.convert('RGB')
            if im.width > WIDTH:
                h = max(1, round(im.height * WIDTH / im.width))
                im = im.resize((WIDTH, h), Image.LANCZOS)
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            buf = io.BytesIO()
            im.save(buf, 'WEBP', quality=QUALITY, method=6)
            with open(dst, 'wb') as f:
                f.write(buf.getvalue())
            built += 1
            total += len(buf.getvalue())
        except Exception as e:                    # 单张坏图不该让整批停下
            failed += 1
            print('  生成失败:', src_rel, e)
    print('缩略图：新建 %d，跳过 %d，失败 %d；共 %.1fMB（%d 张，宽 %d、WebP q%d）'
          % (built, skipped, failed, total / 1048576.0, built + skipped, WIDTH, QUALITY))
    return 1 if failed else 0


if __name__ == '__main__':
    sys.exit(main())
