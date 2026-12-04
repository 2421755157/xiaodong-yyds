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
可选 `src`/`conf` 标来源与置信度（百科原图是 `baike-fix`，与 `baike` 同置信度，
分开只为让「这条换过没有」有个明确标记）；换过的景点会从
`data/img_upgrade.json`（偏小主图重制账本）里撤掉——那条记的是被换掉的旧图。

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
LEDGER = os.path.join(DATA, 'img_upgrade.json')
FIX = os.path.join(DATA, 'img_subject_fix.json')
MAX_W = 800
MAX_BYTES = 220 * 1024
UA = {'User-Agent': 'Mozilla/5.0', 'Referer': 'https://image.so.com/'}
HOSTS = ('p0', 'p1', 'p2', 'p3')
QSQ = re.compile(r'//p\d\.ssl\.qhimgs\d?\.com/')


def fetch(url, tries=3):
    """360 图床有 p0~p3 四个镜像，单台偶尔连不上，换一台重试。

    百科 bkimg 这类单地址的源按原样取：镜像重写只对 360 有效，硬套只会
    把同一个地址连撞 12 次。 Referer 也只给 360 带，别家不认反而可能 403。
    """
    if not QSQ.search(url):
        return urllib.request.urlopen(
            urllib.request.Request(url, headers={'User-Agent': UA['User-Agent']}),
            timeout=30).read()
    last = None
    for _ in range(tries):
        for h in HOSTS:
            u = QSQ.sub('//%s.ssl.qhimgs1.com/' % h, url)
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
    led = load_json(LEDGER, {})
    spec = load_json(FIX, {})
    items = spec.get('items') or []
    if not db or not items:
        print('数据为空：先确认 data/img_db.json 与 data/img_subject_fix.json')
        return

    # 同一个景点只能有一条换图记录说了算。
    # 历史清单里有一批「省|市|名」分城键，可那些景点后来不重名了，库里只剩裸名键，
    # 于是条目按下面的 real 规则回落到裸名 —— 两条针对同一处的记录就开始互相覆盖，
    # 谁后跑谁赢。火山地质公园就这样被一条旧条目按裸名回落，把刚换好的乌兰哈达
    # 又换回长白山那张；天池同理（旧条目换的是北欧那个湖）。
    # 清单是追加写的，越靠后越新，所以这里让**最后一条**说了算，前面同键的跳过，
    # 而不是靠「库里当前是什么」这种随运行次数变化的状态去判。
    owner = {}
    for _i, _it in enumerate(items):
        _k = _it['key']
        _r = _k if (_it.get('piped') or _k in db) else _k.split('|')[-1]
        owner.setdefault(_r, []).append(_i)
    superseded = {}
    for _r, _idxs in owner.items():
        if len(_idxs) < 2:
            continue
        _last = _idxs[-1]
        _titles = {items[i].get('title') for i in _idxs}
        if len(_titles) < 2:
            continue          # 指向同一张图，重复写也无害
        for _i in _idxs[:-1]:
            superseded[_i] = _last

    done = skip = 0
    sup = 0
    unled = []
    if not args.dry_run:
        # 重名景点的裸名键导出时会被整条丢掉（见 export_db.py），于是「这一处」
        # 其实从来没有主图。把确认属于某一城的裸名条目改成「省|市|名」，
        # 才算真的修好 —— 否则换完图前端依旧看不到。
        for m in spec.get('migrate') or []:
            if m['from'] in db and m['to'] not in db:
                db[m['to']] = dict(db[m['from']])
                del db[m['from']]
                print('改键 %-22s → %s' % (m['from'], m['to']))

    for _idx, it in enumerate(items):
        key = it['key']
        name = key.split('|')[-1]
        # 库里多数是裸名键，重名景点才用分城键
        real = key if (it.get('piped') or key in db) else name
        if _idx in superseded:
            print('跳过 %-24s 被清单第 %d 条（同一处景点）取代'
                  % (key, superseded[_idx] + 1))
            sup += 1
            continue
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
        # 幂等看「这条清单已经落到库里没有」：来源标记 + 标题都对上就算。
        # conf 只在清单显式写了才参与比较 —— 否则会把别的工具（merge_baike）
        # 定过的置信度当成本工具的结果，白白重下一遍图再降级。
        if (e.get('src') == (it.get('src') or 'qsou') and e.get('t') == it['title']
                and ('conf' not in it or e.get('conf') == it['conf'])
                and not (it.get('drop_extra') and e.get('extra'))):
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
        # drop_extra：主图挂错对象时，图组多半是同一批查询抓回来的 —— 重庆湖广会馆
        # 的三格里有两格门上写着「北京」，三江口配的是宁波夜景。这些图没法逐张判断
        # 归属，与其留着冒充「更多实景」，不如清空让详情页如实显示「暂无更多实景」。
        if it.get('drop_extra'):
            extra = []
        e['u'] = path
        e['t'] = it['title']
        e['src'] = it.get('src') or 'qsou'   # 默认 360 图搜；百科原图在清单里显式标 baike-fix
        e['conf'] = it.get('conf', 2)
        e['extra'] = extra
        # 这一条在「偏小主图重制」账本里的记录说的是**已被换掉的那张图**，
        # 留着会让 upgrade_small_images --sync-titles 把 t 又改回错图名。
        if real in led:
            del led[real]
            unled.append(real)
        done += 1
        print('替换 %-24s %dx%d %dKB  ← %s' % (key, size[0], size[1],
                                              len(buf) // 1024, it['why']))

    if args.dry_run:
        print('试跑：清单 %d 条，待替换 %d 条，已是最新 %d 条'
              % (len(items), len(items) - done - skip - sup, done))
        return
    save_json(IMG_DB, db)
    if unled:
        save_json(LEDGER, led)
        print('已从重制账本撤下 %d 条（记录的是换掉的旧图）：%s'
              % (len(unled), '、'.join(unled)))
    print('完成：替换/已是最新 %d 条，缺条目 %d 条，被同名条目取代 %d 条'
          % (done, skip, sup))
    print('下一步：python tools/export_db.py')


if __name__ == '__main__':
    main()
