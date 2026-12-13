#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""补齐缺口坐标（Nominatim 严格闸门版）。

为什么单独一个脚本、而不是塞进 fetch_coords.py：
    fetch_coords 走 Photon：靠并发盖住延迟，一次能跑上千条。Nominatim 明文
    限制 1 次/秒，批量跑会持续撞 429（fetch_coords 的注释里记过这件事）。
    所以这两条路只能分开：缺口补齐按 1 条/秒 慢慢跑，可断点续跑。

闸门（缺一条就不写坐标 —— 错坐标比没坐标更糟，用户会真按导航开过去）：
    ① 名称：结果名去通用后缀后与景点名（或别名表的正式名）一致，
       或景点名是它的前缀且多出的不超过 3 个字（「五女峰」→「五女峰国家森林公园」）；
    ② 省份：结果 address 的省/州去掉行政区后缀后与本处所在省一致；
    ③ 省界：坐标必须落在本省外接矩形内（geo_bounds，与巡检第 38 项同一份）；
    ④ 类别：站台/机场/学校/医院/餐馆/加油站这类同名设施一律不要；
    ⑤ 位置：本城已有 ≥2 条坐标时，新点必须在本城中位坐标 60km 内；
       本城没有中位坐标时，结果的市/县必须与本城同名 —— 两条都不满足就放弃
       （「五老山」查到昆明那处就是这道闸拦下的）。

用法：
    python tools/fill_missing_coords.py             # 跑全部缺口（1 条/秒，可中断）
    python tools/fill_missing_coords.py --limit 60  # 试跑
    python tools/fill_missing_coords.py --dry-run   # 只打印判定，不落库
    python tools/fill_missing_coords.py --retry-tried  # 重查上轮判定「没有」的
    python tools/fill_missing_coords.py --recheck   # 重查已入库的 osm-nb（按今天的闸门复核）
    python tools/fill_missing_coords.py --export-only  # 只重导出 js/coords-db.js

记账（data/coords_nb_review.json，只增不减）：
    采用 → {d, ok: true, why: "结果名|省/县|距本城中位|OSM 类别", terms}
    否决 → {d, why: 理由码, terms}
    理由码按信息量取最有用的一条：bbox（出了本省）> prov（省名不符）>
    type（站台/机场/学校这类同名设施）> far（离本城太远）> other-city（落在别的地级市）>
    city?（行政名对不上且无中位可比）> name（没有同名结果）。全都搜不到才是 no-hit。
    巡检第 46 项要求每条 osm-nb 坐标都有对应的采用记录 —— 坐标可以追到"哪天、哪个候选、
    凭什么进来"，而不是一句"osm-nb"。
"""
import argparse
import json
import math
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import common
import geo_bounds
from fetch_coords import CACHE, TRIED, export, haversine_km, in_china

SPOTS = os.path.join(common.DATA, 'spots_uniq.json')
ALIAS = os.path.join(common.DATA, 'spot_alias.json')
# 判定记录（只增不减）：谁在哪天被查过、因为什么被否，下一轮不必重复请求
REVIEW = os.path.join(common.DATA, 'coords_nb_review.json')
NOMINATIM = 'https://nominatim.openstreetmap.org/search?'
UA = 'NightRoamer/1.0 (https://github.com/2421755157/xiaodong-yyds)'

GAP = 1.1              # Nominatim 明文 1 次/秒；留一点余量
MAX_FAIL_STREAK = 6    # 连续网络失败这么多次就收工（被封/断网别硬顶）
NEAR_KM = 60           # 与本城中位坐标的距离上限
NEAR_TIGHT_KM = 30     # 这个范围内加分（同为城区，排序时靠前）

# 否决理由的"信息量"排序（数字小的先说）：说明搜到了东西、只是被某道闸拦下的，
# 比"压根没同名结果"有用得多 —— 前者下一轮能靠别名表/人工裁定救回来。
# 早先的实现只在 sc > best[0] 时才记理由，于是全体被否时理由恒为 no-hit，
# 878 条账本全是 no-hit，等于"为什么没查"一个字都没留下。
REASON_RANK = {'bbox': 0, 'prov': 1, 'type': 2, 'far': 3,
               'other-city': 4, 'city': 5, 'name': 6}

# 行政区后缀：比较省市名时先剥掉（「北京市」与「北京」互认）
SUF = re.compile(r'(省|市|自治区|特别行政区|自治州|地区|盟|县|区|旗)$')
PROV_ALIAS = {
    '内蒙古自治区': '内蒙古', '新疆维吾尔自治区': '新疆', '广西壮族自治区': '广西',
    '宁夏回族自治区': '宁夏', '西藏自治区': '西藏',
    '北京市': '北京', '上海市': '上海', '天津市': '天津', '重庆市': '重庆',
}
# 景点名里常见、但对判断"是不是同一处"没有信息量的尾巴
GENERIC = ('风景区', '景区', '旅游区', '森林公园', '国家森林公园', '地质公园',
           '自然保护区', '古镇', '古城', '博物馆', '纪念馆', '公园', '广场',
           '度假区', '文化园', '生态区')
# 同名但讲的不是景点本身：车站/站台、机场、学校、医院、店铺、行政村落、高速出口…
# 高速出口（motorway_junction）特别坑：它常以景点名命名，坐标却在几公里外的匝道上，
# 实测「兵马俑」拿到的是高速出口（离俑坑 5km）、「铁山寺」拿到的是盱眙的匝道。
BAD_TYPES = set((
    'station halt railway stop platform tram_stop bus_stop taxi aerodrome school '
    'university college hospital restaurant cafe bar pub bank fuel supermarket hotel '
    'pharmacy parking company office townhall administrative hamlet village '
    'neighbourhood city district county road residential building motorway_junction '
    'services rest_area'
).split())
GOOD_TYPES = set((
    'tourism natural historic leisure waterway place man_made peak lake reservoir '
    'archipelago bridge stadium park viewpoint attraction memorial monastery temple '
    'ruins castle garden wood wetland'
).split())


def norm_name(s):
    """去空格与通用尾巴，只留"这是什么地方"的部分"""
    s = re.sub(r'\s+', '', s or '')
    for g in GENERIC:
        s = s.replace(g, '')
    return s


def norm_admin(s):
    return SUF.sub('', PROV_ALIAS.get((s or '').strip(), (s or '').strip()))


def city_names():
    """站内那 354 个地级市的名字（用来识别"结果其实落在别的市"）

    Nominatim 的 address 里，地级市写 city、县级市/县写 county 或 town。
    「永济」这种县级市不在站内城市表里，出现时只能是运城下面的县，可以放行；
    「广州」在表里 —— 那说明这条结果是隔壁市的，哪怕离本城中心不算远也不能要
    （实测：东莞「观音山」拿到广州那处，离东莞中心 56km，只靠距离闸门会放过去）。
    """
    out = set()
    for r in common.load_json(os.path.join(common.DATA, 'regions_uniq.json'), []):
        if r.get('level') == 'city':
            out.add(norm_admin(r.get('name')))
    return out


def city_medians(db, spots, dup):
    """各城市已确认坐标的中位中心 {(省, 市): (lng, lat, 样本数)}（<2 的不算）

    只用"独立来源"的坐标参与（osm-nb 是本脚本自己写的，排除掉）：否则一处错点
    会把中位中心往自己身上拖，复核时自我印证、永远过得去。
    """
    buckets = {}
    for s in spots:
        v = db.get(common.spot_key(s, dup))
        if isinstance(v, list) and len(v) >= 2 and (len(v) < 3 or v[2] != 'osm-nb'):
            buckets.setdefault((s.get('prov', ''), s.get('city', '')), []).append((v[0], v[1]))
    out = {}
    for c, pts in buckets.items():
        if len(pts) < 2:
            continue
        lons = sorted(p[0] for p in pts)
        lats = sorted(p[1] for p in pts)
        out[c] = (lons[len(lons) // 2], lats[len(lats) // 2], len(pts))
    return out


def name_ok(cand_name, spot_name, alias):
    """结果名是不是这处景点（或它的正式名）"""
    got = norm_name(cand_name)
    if not got:
        return False
    for target in (spot_name, alias):
        want = norm_name(target)
        if not want:
            continue
        if got == want:
            return True
        if got.startswith(want) and len(got) <= len(want) + 3:
            return True
    return False


def judge(spot, alias, cand, med, cities=None):
    """返回 (分数, [lng,lat], 说明)。分数 0 表示否决。"""
    addr = cand.get('address') or {}
    if not name_ok(cand.get('name') or '', spot['name'], alias):
        return 0, None, 'name:%s' % (cand.get('name') or '')[:14]
    prov = addr.get('province') or addr.get('state') or ''
    if norm_admin(prov) != norm_admin(spot['prov']):
        return 0, None, 'prov:%s' % prov
    lng, lat = float(cand['lon']), float(cand['lat'])
    if not in_china((lng, lat)) or not geo_bounds.inside(spot['prov'], lng, lat):
        return 0, None, 'bbox'
    ty = cand.get('type') or ''
    if ty in BAD_TYPES:
        return 0, None, 'type:%s' % ty

    d = haversine_km((lng, lat), med[:2]) if med else None
    if d is not None and d > NEAR_KM:
        return 0, None, 'far:%.0fkm' % d
    loc = norm_admin(addr.get('city') or addr.get('county') or addr.get('town') or '')
    city = norm_admin(spot['city'])
    city_ok = bool(loc) and (loc == city or city.startswith(loc) or loc.startswith(city))
    if not city_ok:
        # 结果落在另一个地级市里 —— 距离再近也是别处的同名景点
        if loc in (cities or set()):
            return 0, None, 'other-city:%s' % loc
        if d is None:
            # 既没有同城中位坐标可比，行政名又对不上，没有任何证据证明是这一处
            return 0, None, 'city?%s' % (loc or '-')

    score = (1.0 if norm_name(cand.get('name') or '') == norm_name(spot['name']) else 0.8)
    score += 1.0 if city_ok else 0.5
    score += 1.0 if ty in GOOD_TYPES else 0.4
    if d is not None and d <= NEAR_TIGHT_KM:
        score += 0.4
    return score, [round(lng, 5), round(lat, 5)], '%s|%s/%s|%s|%s' % (
        (cand.get('name') or '')[:14], addr.get('province', ''), loc or '-',
        ('%.0fkm' % d if d is not None else 'na'), ty)


def search(term):
    """一次检索。返回 (结果列表, 错误说明)；错误与"没查到"必须分开记。"""
    q = {'q': term, 'format': 'jsonv2', 'limit': 8, 'accept-language': 'zh-CN',
         'addressdetails': 1, 'countrycodes': 'cn', 'dedupe': 1}
    url = NOMINATIM + urllib.parse.urlencode(q)
    req = urllib.request.Request(url, headers={'User-Agent': UA})
    for attempt in range(3):
        try:
            return json.load(urllib.request.urlopen(req, timeout=25)), None
        except urllib.error.HTTPError as e:
            if e.code == 429 and attempt < 2:
                time.sleep(12 + attempt * 12)
                continue
            return None, 'HTTP %s' % e.code
        except Exception as e:                      # noqa: BLE001  （网络层的各种异常都算重试）
            if attempt < 2:
                time.sleep(3)
                continue
            return None, str(e)[:60]
    return None, 'retries exhausted'


def reason_rank(why):
    """理由 → 信息量序位（未知理由排在 name 之后，不会被误当成"有货"）

    'city?广州' 这种带值又带问号的写法，取码时要先切冒号再切问号，
    少切一刀（只切冒号）得到的是 'city?广州'，查表恒为 99 —— 表里的键是 'city'。
    """
    return REASON_RANK.get((why or '').split(':')[0].split('?')[0], 99)


def pick_reason(old, why):
    """在两条否决理由里留"更说明问题"的那条（同序位保留先到的）"""
    if not why:
        return old
    if not old or reason_rank(why) < reason_rank(old):
        return why
    return old


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--limit', type=int, default=0, help='本轮最多查多少个')
    ap.add_argument('--dry-run', action='store_true', help='只判定不落库')
    ap.add_argument('--retry-tried', action='store_true', help='重查上轮判定没查到的')
    ap.add_argument('--recheck', action='store_true',
                    help='复核已入库的 osm-nb 坐标：新闸门判不过的撤掉（重查一遍，慢）')
    ap.add_argument('--export-only', action='store_true', help='只重导出')
    args = ap.parse_args()

    db = common.load_json(CACHE, {})
    spots = common.load_json(SPOTS, [])
    dup = {n for n, k in __import__('collections').Counter(s['name'] for s in spots).items()
           if k > 1}
    alias = (common.load_json(ALIAS, {}) or {}).get('items', {})
    review = common.load_json(REVIEW, {})
    cities = city_names()

    if args.export_only:
        export(db)
        return

    tried = {} if args.retry_tried else common.load_json(TRIED, {})
    med = city_medians(db, spots, dup)
    # 复核模式：重查一遍当初写进去的那些，改成按今天的闸门重新判一次。
    # 闸门只会越收越紧（12-12 就抓到两条：泰安「方特」拿到济南槐荫的公交站、
    # 东莞「观音山」拿到广州那处），所以"入库时就判过"不等于今天还站得住。
    if args.recheck:
        tried = common.load_json(TRIED, {})
        todo = [(k, s) for s, k in
                ((s, common.spot_key(s, dup)) for s in spots)
                if isinstance(db.get(k), list) and len(db[k]) > 2 and db[k][2] == 'osm-nb']
        print('复核：待查已入库 osm-nb %d 条' % len(todo), flush=True)
    else:
        todo = []
        for s in spots:
            k = common.spot_key(s, dup)
            if k in db or k in tried:
                continue
            todo.append((k, s))
        print('坐标：已有 %d 条｜本城有中位坐标的城市 %d 个｜缺口 %d / %d 处'
              % (len(db), len(med), len(todo), len(spots)), flush=True)
    if args.limit:
        todo = todo[:args.limit]

    hit = miss = err = 0
    streak = 0
    reject_reasons = {}
    for i, (k, s) in enumerate(todo, 1):
        al = alias.get(k) or alias.get(s['name'])
        terms = [al, s['name']] if al and al != s['name'] else [s['name']]
        best = (0, None, '')
        worst = None          # 全被否时也要留下"为什么"，否则账本只会写 no-hit
        failed = False
        for term in terms:
            time.sleep(GAP)
            rows, e = search(term)
            if e:
                failed = True
                continue
            for c in rows or []:
                sc, pt, why = judge(s, al, c, med.get((s['prov'], s['city'])), cities)
                if sc > best[0]:
                    best = (sc, pt, why)
                elif not best[1]:
                    worst = pick_reason(worst, why)
            if best[1]:
                break
        if best[1]:
            hit += 1
            streak = 0
            if not args.dry_run:
                db[k] = best[1] + ['osm-nb']
                tried.pop(k, None)
                # 采用记录也要留档：哪一天、是哪个候选、离本城多远、什么类别。
                # 只在"没查到"时记账的旧实现，导致 192 条入库坐标全无来历，
                # 事后想复核只能把这 192 次请求重打一遍。
                review[k] = {'d': time.strftime('%Y-%m-%d'), 'ok': True, 'why': best[2],
                             'terms': terms if al else [s['name']]}
            print('  ✓ %-14s %s/%s → %.4f,%.4f  [%s]'
                  % (s['name'], s['prov'], s['city'], best[1][0], best[1][1], best[2]), flush=True)
        elif failed and not worst:
            err += 1
            streak += 1
            print('  ! %-14s 网络失败，下轮重试' % s['name'], flush=True)
            if streak >= MAX_FAIL_STREAK:
                print('连续 %d 次网络失败，先停下（已存盘）' % streak, flush=True)
                break
        else:
            miss += 1
            streak = 0
            why = worst or 'no-hit'
            reject_reasons[why.split(':')[0]] = reject_reasons.get(why.split(':')[0], 0) + 1
            if not args.dry_run:
                tried[k] = time.strftime('%Y-%m-%d')
                if args.recheck:
                    # 复核撤掉的：连同坐标一起清，并记进否决账本，别让下一轮白查
                    db.pop(k, None)
                    print('  ✗ 撤掉 %-12s %s/%s（%s）'
                          % (s['name'], s['prov'], s['city'], why), flush=True)
            review[k] = {'d': time.strftime('%Y-%m-%d'), 'why': why,
                         'terms': terms if al else [s['name']]}
        if i % 40 == 0:
            print('  …%d/%d（写库 %d，没查到 %d，失败 %d）' % (i, len(todo), hit, miss, err),
                  flush=True)
            if not args.dry_run:
                common.save_json(CACHE, db)
                common.save_json(TRIED, tried)
                common.save_json(REVIEW, review)

    if not args.dry_run:
        common.save_json(CACHE, db)
        common.save_json(TRIED, tried)
        common.save_json(REVIEW, review)
    print('本轮：写库 %d、没查到 %d、网络失败 %d｜坐标库 %d 条｜否决原因 %s%s'
          % (hit, miss, err, len(db), reject_reasons, '（dry-run，未落库）' if args.dry_run else ''))
    if not args.dry_run and hit:
        export(db)


if __name__ == '__main__':
    main()
