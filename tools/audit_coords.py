#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""坐标体检：景点坐标是不是真在本省市

背景（2026-12-09 实测）：坐标库是按景点名去 OSM/Wikidata 抓的，重名不受控 ——
「狼山」抓到了内蒙古的狼山，「太平街」抓到了南京的太平街，「墨江」抓到了蒙古国的
一个苏木，「天池」抓到了朝鲜的两江道。地图一打开，用户看到的是"南通的景点在
内蒙古"，比没有地图更糟。

做法：
  1. 先用本地数据找可疑（同城其他景点中位坐标 / 同省分布）——不发请求；
  2. 可疑项去 Nominatim 正查「景点名 + 城市 + 省」，结果必须同时命中省、市、景点名；
  3. 新点与旧点相差 > 50km 才算"确实标错"，替换为 osm-fix 并记账；
  4. 查不到可靠新点的，宁可删掉坐标（前端会降级成"重新加载底图"），不留在错的省。

用法：
  python tools/audit_coords.py                 # 只体检，打印清单，不改数据
  python tools/audit_coords.py --fix           # 体检并落库（幂等：已修过的不会再动）
  python tools/audit_coords.py --no-net        # 只用缓存，供离线巡检
  python tools/audit_coords.py --all           # 不做可疑预筛，逐个核查全部坐标（慢，约 1 条/秒）
"""
import argparse, collections, json, math, os, re, time, urllib.parse, urllib.request

import common
import geo_bounds

COORD_JSON = os.path.join(common.DATA, 'coords.json')
CACHE = os.path.join(common.DATA, 'coord_audit_cache.json')
DROPPED = os.path.join(common.DATA, 'coords_dropped.json')
REVIEW = os.path.join(common.DATA, 'coords_review.json')
SPOTS = os.path.join(common.DATA, 'spots_uniq.json')
NOMINATIM = 'https://nominatim.openstreetmap.org/search?'
UA = 'NightRoamer/1.0 (https://github.com/2421755157/xiaodong-yyds)'

# 同城 / 同省 判可疑的门槛（度）。1° 经纬度在中国约 90~110km。
CITY_DEV = 0.8        # 同城 ≥3 个坐标时，离本城中位坐标超过这个数就算可疑
PROV_DEV = 1.8        # 同省分布之外的兜底门槛（大州如甘孜/阿坝/巴音郭楞本来就很散）
MOVE_MIN = 0.45       # 新旧坐标相差超过 0.45°（约 50km）才认定为"标错了"

# 「省/市/名」这类后缀在两端都要剥掉再比，否则「恩施土家族苗族自治州」比不过「恩施」
SUFFIX = re.compile(r'(省|市|自治区|特别行政区|自治州|自治县|地区|盟|县|区|旗|镇|街道)$')
# 借景点名命名的机构/道路：这些点常年比原坐标更错，评分直接判 0
INSTITUTION = re.compile(r'(中学|小学|大学|学院|学校|医院|机场|车站|邮政|银行|酒店|宾馆|大厦|公司|市场|政府|委员会|派出所|加油站|停车场|小区|工业园|风景区管理|管委会)')
ROAD = re.compile(r'(路|道|大街|街|巷|胡同|弄)$')
ADMIN = re.compile(r'(县|市|区|镇|乡|州|旗|盟|苏木)$')
PROV_ALIAS = {
    '内蒙古': '内蒙古', '内蒙古自治区': '内蒙古', '新疆': '新疆', '新疆维吾尔自治区': '新疆',
    '广西': '广西', '广西壮族自治区': '广西', '宁夏': '宁夏', '宁夏回族自治区': '宁夏',
    '西藏': '西藏', '西藏自治区': '西藏', '香港': '香港', '澳门': '澳门', '台湾': '台湾',
}


def norm_prov(p):
    return PROV_ALIAS.get(p, SUFFIX.sub('', p))


def norm_place(p):
    return SUFFIX.sub('', p)


def med(a):
    b = sorted(a)
    return b[len(b) // 2]


def dist(a, b):
    return math.hypot((a[0] - b[0]) * math.cos(math.radians((a[1] + b[1]) / 2)), a[1] - b[1])


def load():
    spots = json.load(open(SPOTS, encoding='utf-8'))
    db = json.load(open(COORD_JSON, encoding='utf-8'))
    dup = {s['name'] for s in spots if sum(1 for x in spots if x['name'] == s['name']) > 1}
    rows = []
    for s in spots:
        k3 = '%s|%s|%s' % (s['prov'], s['city'], s['name'])
        key = k3 if k3 in db else (s['name'] if s['name'] in db else None)
        if not key:
            continue
        v = db[key]
        rows.append({'prov': s['prov'], 'city': s['city'], 'name': s['name'],
                     'key': key, 'pt': (v[0], v[1]), 'src': v[2], 'dup': s['name'] in dup})
    return db, rows


def suspects(rows):
    """本地数据找可疑：同城、同省两道。返回 {key: 说明}"""
    by_city, by_prov = collections.defaultdict(list), collections.defaultdict(list)
    for r in rows:
        by_city[(r['prov'], r['city'])].append(r)
        by_prov[r['prov']].append(r)
    out = {}
    for r in rows:
        if not geo_bounds.inside(r['prov'], r['pt'][0], r['pt'][1]):
            out[r['key']] = '坐标落在%s界外' % r['prov']
    for lst in by_city.values():
        if len(lst) < 3:
            continue
        c = (med([x['pt'][0] for x in lst]), med([x['pt'][1] for x in lst]))
        for r in lst:
            d = dist(r['pt'], c)
            if d > CITY_DEV:
                out[r['key']] = '同城偏差 %.2f°（本城 %d 个坐标）' % (d, len(lst))
    for p, lst in by_prov.items():
        if len(lst) < 5:
            continue
        c = (med([x['pt'][0] for x in lst]), med([x['pt'][1] for x in lst]))
        ds = sorted(dist(x['pt'], c) for x in lst)
        spread = ds[int(len(ds) * 0.75)] + 0.8
        for r in lst:
            d = dist(r['pt'], c)
            if d > max(spread, PROV_DEV):
                out.setdefault(r['key'], '同省偏差 %.2f°（该省 75%% 分位 %.2f°）' % (d, spread))
    return out


def get_json(url, timeout=20):
    req = urllib.request.Request(url, headers={'User-Agent': UA})
    return json.loads(common.open_url(req, timeout=timeout).read().decode('utf-8'))


def search(r, cache, use_net=True):
    """正查一个景点：优先"景点名就是地点名"的结果

    只按"地址里出现省、市、景点名"放行是不够的 —— OSM 里有大量借景点的道路/学校/
    街道办：搜「盘山」命中「天津市盘山道中学」、搜「珠峰」命中「珠峰西路」的中国邮政、
    搜「松花江」命中南岗区的「松花江街道」。这些点比原坐标更错。所以给候选打分：
    首段与景点名全等 > 首段以景点名开头 > 名称只是地址里某个行政单位（县/镇），
    道路、学校、医院、机场这类机构名一律不要。
    """
    ck = '%s|%s|%s' % (r['prov'], r['city'], r['name'])
    if ck in cache:
        return cache[ck]
    if not use_net:
        return None
    prov, city = norm_prov(r['prov']), norm_place(r['city'])
    best, best_key = None, None
    for q in (' '.join([r['name'], r['city'], r['prov']]),
              ' '.join([r['name'] + '景区', r['city'], r['prov']])):
        url = NOMINATIM + urllib.parse.urlencode(
            {'q': q, 'format': 'jsonv2', 'limit': 6, 'accept-language': 'zh-CN'})
        try:
            res = get_json(url)
        except Exception as e:
            return {'pt': None, 'why': 'Nominatim 不可达（%s）' % e.__class__.__name__}
        for it in res or []:
            dn = it.get('display_name', '')
            if prov not in dn:
                continue
            if city and city not in dn:
                continue
            sc = _score(r['name'], dn)
            if sc[0] == 0:
                continue
            key = (-sc[0], sc[1])
            if best_key is None or key < best_key:
                best, best_key = {'pt': [float(it['lon']), float(it['lat'])], 'dn': dn,
                                  'when': time.strftime('%Y-%m-%d')}, key
        time.sleep(1.1)          # Nominatim 使用条款：≤1 次/秒
        if best:                 # 第一轮已有"名实相符"的命中，就不再查景区后缀
            break
    if not best:
        best = {'pt': None, 'why': '查不到本省市同名地点', 'when': time.strftime('%Y-%m-%d')}
    cache[ck] = best
    return best


def _score(name, dn):
    """(档位, 首段长度)。档位 0 = 不要，越大越可信

    「石林风景区」比「石林县」可信：前者是景点本体，后者只是县名 —— 两者的区别就在
    首段多于景点名的那几个字上，纯行政区后缀要降一档。
    """
    segs = [s.strip() for s in dn.split(',')]
    first = segs[0]
    if first == name:
        return (40, 0)
    if not INSTITUTION.search(first) and name in first:
        rest = first.replace(name, '', 1)
        if rest and ADMIN.fullmatch(rest):
            return (30, len(first))
        return (35, len(first))
    for s in segs[1:]:
        if name in s and ADMIN.search(s) and not INSTITUTION.search(s) and not ROAD.search(s):
            return (20, 0)
    return (0, 0)



def reverse(r, cache, use_net=True):
    """反查旧坐标实际落在哪个省：用来判定"查不到新点"时，旧点该留还是该删"""
    ck = 'rev|%s|%.3f|%.3f' % (r['name'], r['pt'][0], r['pt'][1])
    if ck in cache:
        return cache[ck]
    if not use_net:
        return None
    url = ('https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=10&accept-language=zh-CN'
           '&lat=%.5f&lon=%.5f' % (r['pt'][1], r['pt'][0]))
    try:
        j = get_json(url)
        a = (j or {}).get('address') or {}
        where = [a.get('state'), a.get('city') or a.get('town') or a.get('county')]
        val = {'pt': [r['pt'][0], r['pt'][1]], 'dn': ' / '.join([x for x in where if x]),
               'when': time.strftime('%Y-%m-%d')}
    except Exception as e:
        return {'pt': [r['pt'][0], r['pt'][1]], 'dn': '', 'why': str(e.__class__.__name__)}
    cache[ck] = val
    time.sleep(1.1)
    return val


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--fix', action='store_true', help='按体检结果落库并导出')
    ap.add_argument('--no-net', action='store_true', help='只用缓存')
    ap.add_argument('--all', action='store_true', help='不做预筛，核查全部坐标')
    args = ap.parse_args()

    db, rows = load()
    cache = common.load_json(CACHE, {}) or {}
    review = common.load_json(REVIEW, {}) or {}
    sus = suspects(rows)
    todo = rows if args.all else [r for r in rows if r['key'] in sus]
    skipped = [r for r in todo if (review.get(r['key']) or {}).get('action') == 'keep']
    todo = [r for r in todo if r not in skipped]
    print('坐标 %d 条，可疑 %d 条，人工已裁定 %d 条，本轮核查 %d 条'
          % (len(rows), len(sus), len(skipped), len(todo)))

    fixed, dropped, kept, missing = [], [], [], 0
    for i, r in enumerate(todo, 1):
        pick = search(r, cache, use_net=not args.no_net)
        if pick is None:
            missing += 1
            continue
        if not pick.get('pt'):
            # 查不到可靠新点：反查旧坐标落在哪个省，省都不对才算"必须删"
            rv = reverse(r, cache, use_net=not args.no_net)
            where = (rv or {}).get('dn') or ''
            prov = norm_prov(r['prov'])
            if where and prov not in where and prov not in norm_prov(where):
                dropped.append((r, '旧坐标落在「%s」，本省「%s」查无同名地点' % (where, r['prov'])))
            else:
                kept.append((r, pick.get('why', '') + ('（旧点仍在%s）' % where if where else '')))
            continue
        d = dist(r['pt'], pick['pt'])
        if d < MOVE_MIN:
            kept.append((r, '相差 %.0fkm，判为同一处' % (d * 100)))
            continue
        fixed.append((r, pick, d))

    print('\n需要改正 %d 条' % len(fixed))
    for r, pick, d in sorted(fixed, key=lambda x: (x[0]['prov'], x[0]['city'])):
        print('  %s·%s %s  (%.3f,%.3f) → (%.3f,%.3f)  偏 %.0fkm'
              % (r['prov'], r['city'], r['name'], r['pt'][0], r['pt'][1],
                 pick['pt'][0], pick['pt'][1], d * 100))
    print('\n建议删除（查不到本省市同名地点，且旧点离本城极远）%d 条' % len(dropped))
    for r, why in dropped:
        print('  %s·%s %s  (%.3f,%.3f)  %s' % (r['prov'], r['city'], r['name'],
                                              r['pt'][0], r['pt'][1], why))
    if kept:
        print('\n判为无问题 %d 条（相差不到 50km，或旧点仍在本省）' % len(kept))
    if missing:
        print('（%d 条无可查结果，未动）' % missing)

    common.save_json(CACHE, cache)
    if not args.fix:
        print('\n未改动（加 --fix 落库）')
        return

    droplog = common.load_json(DROPPED, {}) or {}
    for r, pick, d in fixed:
        db[r['key']] = [round(pick['pt'][0], 5), round(pick['pt'][1], 5), 'osm-fix']
    for r, why in dropped:
        droplog[r['key']] = {'old': db[r['key']][:2], 'why': why, 'when': time.strftime('%Y-%m-%d')}
        del db[r['key']]
    common.save_json(COORD_JSON, db)
    common.save_json(DROPPED, droplog)
    from fetch_coords import export
    export(db)


if __name__ == '__main__':
    main()
