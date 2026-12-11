#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""把「图题讲的是城市/设施/地图」的主图换成一张真正属于自己的照片。

上游问题
--------
`fetch_baike_api.fetch_images` 的严格档只校验尺寸与构图，**不校验图题讲的是谁**；
宽松档才要求标题里提到景点名。抓主图用的正是严格档，于是 360 图搜里排名靠前的
城市全景、车站、示意图会被当成景点主图落库，还带着 conf=3（高置信）：
「金丝峡」拿到商洛市天际线、「五龙河」拿到十堰火车站、「梅力更」拿到包头市
行政区图。地名的确是本市，第 27 项（标题里有别省/别市地名）因此一条都报不出来。

做法
----
对 `tools/audit_main_subject.py` 列出的候选，重新按 **宽松档** 检索
（要求标题里出现景点名或本市名），再加一道比抓取时更严的闸：
    1) 图题必须含**景点名本身**，只有城市名的不算 —— 城市名正是上一批错图的来源；
    2) 图题不能是图库水印 / 旅游线路海报（common.img_title_reject）；
    3) 真下一遍，再用 audit_main_images 的色数判据挡掉示意图/截图；
    4) 尺寸 ≥480×280、长宽比 0.95~2.8。
找不到合规替代的**不动**（宁可留着待下一轮人工找图，也不拿另一张错图顶上）。

落库：换掉 `u`（新文件名带 hash，绕开浏览器缓存），旧图若已无人引用就删掉；
每条裁定写进 `data/img_subject_judge.json`（巡检第 43 项守它）。

用法：
    python tools/fix_main_subject.py --dry-run
    python tools/fix_main_subject.py --limit 20
    python tools/fix_main_subject.py              # 跑完全部候选
    python tools/card_webp.py && python tools/export_db.py
"""
import argparse
import hashlib
import json
import os
import sys
import time

from PIL import Image, ImageOps

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from audit_main_images import stats
from audit_main_subject import JUDGE, candidates
from common import DATA, load_json, save_json
from fetch_baike_api import fetch_images
from fix_bad_subject import fetch, normalise

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
IMG_DB = os.path.join(DATA, 'img_db.json')
SPOT_JS = os.path.join(ROOT, 'js', 'spot-images-db.js')     # 只用来判断旧图是否还有人引用


def referenced(path, db):
    """旧图是否还被别的条目（主图或图组）引用"""
    for rec in db.values():
        if rec.get('u') == path:
            return True
        if path in (rec.get('extra') or []):
            return True
    return False


def pick(name, city, old_url):
    """按标题相关性挑一张替代图，返回 (url, title, raw) 或 None"""
    tries = []
    for q_title, q_city in ((name, city), (name, '')):
        for u, t in fetch_images(name, q_title, q_city, relaxed=True, with_titles=True):
            if u != old_url and (u, t) not in tries:
                tries.append((u, t))
        if len(tries) >= 3:
            break
    for u, t in tries:
        if name not in t:                       # 只有本市名的不要，正是错图的来源
            continue
        try:
            raw = fetch(u)
            im = Image.open(__import__('io').BytesIO(raw))
            im = ImageOps.exif_transpose(im)
        except Exception:                       # noqa: BLE001 - 单个候选坏掉就换下一个
            continue
        if im.width < 480 or im.height < 280:
            continue
        ratio = im.width / float(im.height)
        if not (0.95 <= ratio <= 2.8):
            continue
        tmp = os.path.join(DATA, '.tmp_subject.jpg')
        im.convert('RGB').save(tmp, 'JPEG', quality=80)
        uniq, top10, _white = stats(tmp)
        os.remove(tmp)
        if top10 > 0.45 or uniq < 600:           # 示意图 / 截图 / 单色图
            continue
        return u, t, raw
    return None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--dry-run', action='store_true')
    ap.add_argument('--limit', type=int, default=0)
    ap.add_argument('--drop', help='撤掉这些景点的主图（逗号分隔的「名」或「省|市|名」）：'
                                   '图上不是这处景点、又找不到合规替代时用，宁可空着')
    ap.add_argument('--why', default='')
    args = ap.parse_args()

    db = load_json(IMG_DB, {})
    judge = load_json(JUDGE, {})

    if args.drop:
        # 撤图：整条删掉（主图与图组都来自同一批错查询，留着只会继续冒充「更多实景」）。
        # 导出层对没有条目的景点直接不写，前端回落到类型渐变占位 —— 比一张错图诚实。
        gone = []
        for key in [k.strip() for k in args.drop.split(',') if k.strip()]:
            if key not in db:
                print('跳过（库里没有这条）:', key)
                continue
            if args.dry_run:
                print('将撤掉', key, db[key].get('t'))
                continue
            old = db.pop(key)
            judge[key] = {'action': 'dropped', 'old': old.get('t') or '',
                          'why': args.why or '图上不是这处景点，且无可用的合规替代'}
            gone.append(key)
        if not args.dry_run:
            save_json(IMG_DB, db)
            save_json(JUDGE, judge)
            print('撤图 %d 处：%s' % (len(gone), '、'.join(gone)))
            print('下一步：python tools/card_webp.py && python tools/export_db.py')
        return

    todo = [r for r in candidates(db) if r[0] not in judge]
    if args.limit:
        todo = todo[:args.limit]
    print('待查 %d 处（已裁定 %d 处跳过）' % (len(todo), len(judge)))

    done = miss = 0
    for i, (key, prov, city, typ, old_title, rule, u) in enumerate(todo, 1):
        name = key.split('|')[-1]
        got = pick(name, city, u)
        if not got:
            miss += 1
            print('%3d/%d  %s|%s %-8s  无合规替代（%s）' % (i, len(todo), prov, city, name, old_title[:30]))
            time.sleep(0.3)
            continue
        url, title, raw = got
        if args.dry_run:
            print('%3d/%d  %s|%s %-8s  → %s' % (i, len(todo), prov, city, name, title[:40]))
            done += 1
            time.sleep(0.3)
            continue
        buf, size = normalise(raw)
        path = 'img/baike/%s.jpg' % hashlib.md5((key + url).encode('utf-8')).hexdigest()[:16]
        os.makedirs(os.path.dirname(os.path.join(ROOT, path)), exist_ok=True)
        with open(os.path.join(ROOT, path), 'wb') as f:
            f.write(buf)
        rec = db[key]
        old_path = rec.get('u')
        rec['u'] = path
        rec['t'] = title
        rec['src'] = 'baike-fix'
        rec['conf'] = 3
        rec['extra'] = [x for x in (rec.get('extra') or []) if x != url]
        # 旧图（车站/天际线/示意图）先留在磁盘上：这一轮换完之后要逐张过目，
        # 哪张替代图不合格还能退回去重找。确认整批没问题再统一清（见 --sweep）。
        judge[key] = {'action': 'replaced', 'rule': rule, 'old': old_title,
                      'title': title, 'url': url, 'size': '%dx%d' % size}
        done += 1
        print('%3d/%d  %s|%s %-8s  %s → %s' % (i, len(todo), prov, city, name,
                                               old_title[:24], title[:36]))
        time.sleep(0.3)

    if args.dry_run:
        print('试跑：可换 %d 处，无替代 %d 处' % (done, miss))
        return
    save_json(IMG_DB, db)
    save_json(JUDGE, judge)
    print('完成：换图 %d 处，无替代 %d 处（留在候选里等人工）' % (done, miss))
    print('下一步：python tools/card_webp.py && python tools/export_db.py')


if __name__ == '__main__':
    main()
