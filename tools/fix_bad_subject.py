#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""把「主图挂错对象」的景点照片换掉（一次性修正，幂等）。

为什么需要它
------------
`fetch_images.py` 抓主图时只要求「词条标题含景点名」，同名异地就全放行了：
铜陵凤凰山配了杭州凤凰山、昌吉天池配了长白山天池、平凉大云寺配了临汾博物馆
里那块匾额、鹰潭泸溪河干脆配了深圳商场的「泸溪河桃酥」门店。这些照片不报错、
不 404，卡片上看着还挺像样，只有把地名读进去才发现是别处。

清单在 `data/img_subject_fix.json`：每条记 key（省|市|名）、新图来源 url、
新标题、以及原图错在哪。本脚本按清单把新图落到原来的本地路径（覆盖），
顺手把「被扶正的那张图组图」从 extra 里摘掉，免得详情页 3 格出现同一张照片。

用法：
    python tools/fix_bad_subject.py --dry-run
    python tools/fix_bad_subject.py
    python tools/export_db.py          # 必须重跑，否则前端看不到
"""
import argparse
import hashlib
import io
import json
import os
import re
import sys
import urllib.request

from PIL import Image

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import DATA, load_json, save_json

IMG_DB = os.path.join(DATA, 'img_db.json')
FIX = os.path.join(DATA, 'img_subject_fix.json')
MAX_W = 800
MAX_BYTES = 220 * 1024
UA = {'User-Agent': 'Mozilla/5.0', 'Referer': 'https://image.so.com/'}
HOSTS = ('p0', 'p1', 'p2', 'p3')


def fetch(url, tries=3):
    """360 图床有 p0~p3 四个镜像，单台偶尔连不上，换一台重试。"""
    last = None
    for _ in range(tries):
        for h in HOSTS:
            u = re.sub(r'//p\d\.ssl\.qhimgs\d?\.com/', '//%s.ssl.qhimgs1.com/' % h, url)
            try:
                return urllib.request.urlopen(
                    urllib.request.Request(u, headers=UA), timeout=25).read()
            except Exception as e:      # noqa: BLE001 - 逐台降级，最后统一抛
                last = e
    raise last


def normalise(raw):
    """原图可能是 png / 竖构图 / 1MB 大图：统一成 ≤800px、≤220KB 的 jpg。

    主图卡片在 2x 屏要 632 设备像素，800 宽足够；体积压到 220KB 以内，
    免得 33 张新图把首页整体字节数顶上去。
    """
    im = Image.open(io.BytesIO(raw)).convert('RGB')
    if im.width > MAX_W:
        im = im.resize((MAX_W, round(im.height * MAX_W / im.width)), Image.LANCZOS)
    buf = io.BytesIO()
    q = 86
    while True:
        buf = io.BytesIO()
        im.save(buf, 'JPEG', quality=q, optimize=True)
        if buf.tell() <= MAX_BYTES or q <= 62:
            break
        q -= 6
    return buf.getvalue(), im.size


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--dry-run', action='store_true')
    args = ap.parse_args()

    db = load_json(IMG_DB, {})
    spec = load_json(FIX, {})
    items = spec.get('items') or []
    if not db or not items:
        print('数据为空：先确认 data/img_db.json 与 data/img_subject_fix.json')
        return

    done = skip = 0
    if not args.dry_run:
        # 重名景点的裸名键导出时会被整条丢掉（见 export_db.py），于是「这一处」
        # 其实从来没有主图。把确认属于某一城的裸名条目改成「省|市|名」，
        # 才算真的修好 —— 否则换完图前端依旧看不到。
        for m in spec.get('migrate') or []:
            if m['from'] in db and m['to'] not in db:
                db[m['to']] = dict(db[m['from']])
                del db[m['from']]
                print('改键 %-22s → %s' % (m['from'], m['to']))

    for it in items:
        key = it['key']
        name = key.split('|')[-1]
        # 库里多数是裸名键，重名景点才用分城键
        real = key if (it.get('piped') or key in db) else name
        e = db.get(real)
        if not e and it.get('piped') and not args.dry_run:
            # 重名景点这一处还没有自己的条目：新建一条，只放这张已核过的图
            e = db[real] = {'u': 'img/baike/%s.jpg'
                            % hashlib.md5(real.encode('utf-8')).hexdigest()[:16],
                            'extra': []}
        if not e:
            print('跳过（库里没有这条）:', key)
            skip += 1
            continue
        # 裸名键挂的是别处那一张（如「凤凰山」是杭州那座、「枣园」是延安那座），
        # 导出层本来也会丢（重名裸名键不导出），这里顺手清掉，免得源库里留着一颗
        # 随时会被别处回落命中的雷。放在幂等判断之前：图换过一次也要能补做这一步。
        drop = it.get('drop_bare')
        if drop and drop in db and drop != real and not args.dry_run:
            del db[drop]
            print('清掉裸名键 %s（挂的是别处照片）' % drop)
        if e.get('src') == 'qsou' and e.get('t') == it['title']:
            done += 1
            continue
        if args.dry_run:
            print('将替换 %-24s %s' % (key, it['why']))
            continue
        raw = fetch(it['url'])
        buf, size = normalise(raw)
        path = e.get('u') or ('img/baike/%s.jpg'
                              % hashlib.md5(name.encode('utf-8')).hexdigest()[:16])
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, 'wb') as f:
            f.write(buf)
        # 扶正的那张如果本来在图组里，从 extra 摘掉：否则详情页两格同一张照片
        base = it['url'].rstrip('/').split('/')[-1].split('?')[0]
        extra = [u for u in (e.get('extra') or [])
                 if u.rstrip('/').split('/')[-1].split('?')[0] != base]
        e['u'] = path
        e['t'] = it['title']
        e['src'] = 'qsou'          # 360 图搜（按城市+景点名检索，人工核过图）
        e['conf'] = 2
        e['extra'] = extra
        done += 1
        print('替换 %-24s %dx%d %dKB  ← %s' % (key, size[0], size[1],
                                              len(buf) // 1024, it['why']))

    if args.dry_run:
        print('试跑：%d 条待处理' % len(items))
        return
    save_json(IMG_DB, db)
    print('完成：替换/已是最新 %d 条，缺条目 %d 条' % (done, skip))
    print('下一步：python tools/export_db.py')


if __name__ == '__main__':
    main()
