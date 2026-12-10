#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""裁掉图片四周「整条纯白边」。

为什么需要
----------
百科/图搜图片里有一批是「拼版」「带白框的扫描图」「海报带白边」：主体画面
居中，四周留一圈纯白。卡片与封面变体把整张图缩到 640 宽，那圈白边就变成
卡片左右各一条白条（实测 28 张卡片图、7 张封面）。

判据（逐条都满足才算白边，宁漏不错）
-----------------------------------
  · 整列/整行像素在缩略图上**近白**（均亮度 ≥ 246）
  · 该列/行像素**方差极小**（标准差 ≤ 5）—— 真实照片的边缘极少这么平，
    连天空都有竖向渐变、雪地也有阴影
  · 白光宽度 ≥ 8px（640 宽图上约 1.2%），且不超过该边的 15%
  · 裁完以后至少保留原图 60% 的边长（防止把半张白底图当边框裁没）

不做的事
--------
  · 不裁**彩色**边框（黑边、彩色装饰框），判据只认近白 —— 深色边框常常是
    照片本身的暗角或影棚背景，裁了反而伤图。
  · 不动原图。只在生成卡片/封面变体时裁，原图（img/baike、img/cover 的 jpg）
    保持原样，详情页大图、缩略图仍有完整画面。

用法
----
  from img_trim import trim_uniform_white
  box = trim_uniform_white(im)      # 返回 (l, t, r, b)，没有白边时全 0
  im.crop(...)                      # 调用方自己裁

  python tools/img_trim.py           # 自检：合成图正反例 + 现网图统计
"""
import glob
import io
import os
import sys

try:
    from PIL import Image
except ImportError:                                     # pragma: no cover
    Image = None

WHITE = 242          # 近白阈值（0~255）
MAX_SD = 4.0         # 单列/行亮度标准差上限
MIN_PX = 8           # 白边最小宽度（像素，按原图计）
MAX_RATIO = 0.15     # 单边白边最多占该方向长度的 15%
MIN_KEEP = 0.60      # 裁完至少保留 60% 边长
PROBE = 96           # 探针用的缩小宽度：整列统计跑在缩略图上，2300 张也只要几秒


def _line_stats(im, axis):
    """按列（axis=0）或按行（axis=1）返回 [(mean, sd), ...]。

    在 PROBE 宽的灰度缩略图上做：每个探针像素是原图若干像素的均值，
    因此对大尺寸图足够准，又不至于逐像素统计（那是 2300 × 60 万次）。
    """
    w, h = im.size
    if axis == 0:
        small = im.resize((PROBE, max(2, int(round(h * PROBE / w)))), Image.BILINEAR)
    else:
        small = im.resize((max(2, int(round(w * PROBE / h))), PROBE), Image.BILINEAR)
    px = small.load()
    sw, sh = small.size
    out = []
    if axis == 0:
        for x in range(sw):
            vals = [px[x, y] for y in range(sh)]
            m = sum(vals) / sh
            sd = (sum((v - m) ** 2 for v in vals) / sh) ** 0.5
            out.append((m, sd))
    else:
        for y in range(sh):
            vals = [px[x, y] for x in range(sw)]
            m = sum(vals) / sw
            sd = (sum((v - m) ** 2 for v in vals) / sw) ** 0.5
            out.append((m, sd))
    return out


def _run(stats, total_px, reverse=False):
    """从一端数连续「近白且极平」的探针列，换算成原图像素宽度。

    还要求白边与画面之间是**硬边**：紧接着的那一列必须明显变暗或明显变花。
    没有这一条，一张「底部是亮到 255 的渐变天空」也会被当成白边（实测会把
    60px 天空裁掉）—— 天空虽然近白且横向极平，但过渡是渐进的，不会突变。
    """
    n = len(stats)
    idx = list(range(n - 1, -1, -1)) if reverse else list(range(n))
    run = 0
    for i in idx:
        m, sd = stats[i]
        if m >= WHITE and sd <= MAX_SD:
            run += 1
        else:
            break
    if not run or run == n:
        return 0
    # 白边内侧探针：跨界的那一列常被缩略图平均成「灰白」，所以往后多看一列，
    # 只要紧邻两列里有一列明显是画面，就算硬边；渐变天空两列都是 245 左右，
    # 过不了这一关。
    saw_content = False
    for k in (run, run + 1):
        if k >= n:
            break
        m_in, sd_in = stats[idx[k]]
        if (m_in <= WHITE - 6) or (sd_in >= 12):
            saw_content = True
            break
    if not saw_content:
        return 0
    px = int(round(run * total_px / float(n)))
    return px if px >= MIN_PX else 0


def trim_uniform_white(im, sides='lr'):
    """返回需要裁掉的 (left, top, right, bottom)；没有满足判据的白边时全 0。

    sides 默认只处理左右两条边：卡片图上的白条几乎都来自「拼版/带白框的图」
    的左右留白；上下留白要危险得多 —— 过曝的白色天空也是一条又平又亮的带子，
    裁掉就是把半张天砍了（实测 46 张候选里有 30 多张只报上下）。而且卡片图是
    固定高 + object-fit:cover，上下本来就会被裁，轮不到这里处理。
    """
    if im is None:
        return 0, 0, 0, 0
    if im.mode not in ('RGB', 'L'):
        im = im.convert('RGB')
    gray = im.convert('L')
    w, h = im.size
    # 只统计要用的方向：巡检要跑 2200 多张，两轴都算等于白花一倍时间
    cols = _line_stats(gray, 0) if ('l' in sides or 'r' in sides) else []
    rows = _line_stats(gray, 1) if ('t' in sides or 'b' in sides) else []
    l = _run(cols, w) if 'l' in sides else 0
    r = _run(cols, w, reverse=True) if 'r' in sides else 0
    t = _run(rows, h) if 't' in sides else 0
    b = _run(rows, h, reverse=True) if 'b' in sides else 0
    # 单边上限
    maxw = int(w * MAX_RATIO)
    maxh = int(h * MAX_RATIO)
    l, r = min(l, maxw), min(r, maxw)
    t, b = min(t, maxh), min(b, maxh)
    if (w - l - r) < w * MIN_KEEP:
        l = r = 0
    if (h - t - b) < h * MIN_KEEP:
        t = b = 0
    return l, t, r, b


def apply(im):
    """按判据裁好并返回新图（没有白边时原样返回同一对象，调用方不必特判）。"""
    l, t, r, b = trim_uniform_white(im)
    if not (l or t or r or b):
        return im
    return im.crop((l, t, im.width - r, im.height - b))


def _selfcheck():
    """合成正反例：纯白框应被裁掉，渐变天空/雪地不该被误裁。"""
    if not Image:
        print('缺少 Pillow')
        return 1
    ok = True
    # 合成一张有纹理的「照片」：横向彩条 + 竖向渐变，边缘不可能是纯白
    buf = bytearray()
    for y in range(400):
        for x in range(640):
            buf += bytes(((x * 2) % 256, (y * 3) % 256, 128))
    base = Image.frombytes('RGB', (640, 400), bytes(buf))
    # 正例：左右各 40px 纯白
    framed = Image.new('RGB', (640, 400), (255, 255, 255))
    framed.paste(base.resize((560, 400)), (40, 0))
    l, t, r, b = trim_uniform_white(framed)
    if not (l >= 30 and r >= 30):
        print('FAIL 正例：左右白框没认出来 →', (l, t, r, b))
        ok = False
    # 反例一：竖向渐变天空（整列均亮但方差大）
    buf = bytearray()
    for y in range(400):
        v = 200 + int(55 * y / 399)
        buf += bytes((v, v, v)) * 640
    sky = Image.frombytes('RGB', (640, 400), bytes(buf))
    if any(trim_uniform_white(sky)):
        print('FAIL 反例一：渐变天空被当成白边 →', trim_uniform_white(sky))
        ok = False
    # 反例二：整张纯白（不裁，否则只剩空图）
    blank = Image.new('RGB', (640, 400), (255, 255, 255))
    l, t, r, b = trim_uniform_white(blank)
    if (640 - l - r) < 640 * MIN_KEEP or (400 - t - b) < 400 * MIN_KEEP:
        print('FAIL 反例二：整张纯白被裁成', (l, t, r, b))
        ok = False
    # 反例三：彩色粗边（只认近白）
    color = Image.new('RGB', (640, 400), (20, 20, 20))
    color.paste(base.resize((560, 400)), (40, 0))
    if any(trim_uniform_white(color)):
        print('FAIL 反例三：黑边被当成白边 →', trim_uniform_white(color))
        ok = False
    print('自检', '通过' if ok else '失败')
    return 0 if ok else 1


def _scan(patterns):
    total = hit = 0
    for pat in patterns:
        for p in sorted(glob.glob(pat)):
            total += 1
            try:
                im = Image.open(p)
            except Exception:
                continue
            if any(trim_uniform_white(im)):
                hit += 1
                print('  白边:', p, trim_uniform_white(im))
    print('扫描 %d 张，命中 %d 张' % (total, hit))


if __name__ == '__main__':
    if not Image:
        print('缺少 Pillow（pip install pillow）')
        sys.exit(1)
    if '--scan' in sys.argv:
        root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
        _scan([os.path.join(root, 'img', 'card', '*.webp'),
               os.path.join(root, 'img', 'cover', '*.webp')])
        sys.exit(0)
    sys.exit(_selfcheck())
