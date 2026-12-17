#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""用维基百科词条坐标 / Wikidata P625 补齐缺口坐标（第二来源）。

背景：`fetch_coords.py` 早先在国内网络下维基接口基本不通，只靠 Photon（OSM）
补了一部分；`fill_missing_coords.py` 走 Nominatim，对中文景点名命中率低，仍有
886 处景点没有坐标。现在维基接口可达，按「简介用的那个词条标题（无简介则用
景点名）」精确查一次 `prop=coordinates`，没有坐标再顺带查该词条的 Wikidata
P625 —— 2026-12-17 实测补回 108 处。

为什么单独一个工具、而不是重跑 fetch_coords：
    fetch_coords 是「全量抓取」通道，对 wiki / wikidata 来源只校验了国境范围，
    不校验省份（重名异地词条会把「青海·白马寺」指到洛阳）；而且它不记采用
    账本。这里补的每一批候选都过闸门并写进 `data/coords_wiki_review.json`，
    来源记 `wiki-nb`，与 `osm-nb` 一样可以逐条追溯「哪天、哪个词条」。

闸门（缺一条就不写坐标 —— 错坐标比没坐标更糟）：
    ① 省界：必须在景点所属省的外接矩形内（geo_bounds，巡检第 38 项同源）；
    ② 标题：词条标题不得夹带别省/别市（place_guard.title_conflict，与主图同源）；
    ③ 重名同坐标：同名不同地的景点要么各有一条坐标，要么都不补 —— 同一词条
       解析出的同一条坐标不许同时挂给两处（unit_test 也守这条）；
    ④ 人工跳过表：`data/coords_wiki_skip.json`（如「五指山」查到的是五指山市
       城区中心，不是五指山山体）。

用法：
    python tools/fill_wiki_coords.py --dry-run   # 只判定并打印
    python tools/fill_wiki_coords.py             # 落库、撤 tried 旧记录、导出分片

产出：
    data/coords.json                { 键: [lng, lat, 来源] }（新增项来源 wiki-nb）
    data/coords_wiki_review.json    { 键: {d, ok, why, t, src, dist} }（只增不减，
                                    候选全部裁定：采用写 ok:true，否决写 ok:false）
    data/coords_tried.json          新补上的键从「没查到」里撤掉
    data/coords_nb_review.json      新补上的键从 Nominatim 否决账本里撤掉
    js/coords-db.js + js/coords-shard-*.js（经 fetch_coords.export 重导出分片）
"""
import argparse
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import common
import fetch_coords as FC
import fill_missing_coords as FM
import geo_bounds
from place_guard import title_conflict

SPOTS = os.path.join(common.DATA, 'spots_uniq.json')
DESC = os.path.join(common.DATA, 'desc_db.json')
COORDS = os.path.join(common.DATA, 'coords.json')
TRIED = os.path.join(common.DATA, 'coords_tried.json')
NB_REVIEW = os.path.join(common.DATA, 'coords_nb_review.json')
REVIEW = os.path.join(common.DATA, 'coords_wiki_review.json')
SKIP = os.path.join(common.DATA, 'coords_wiki_skip.json')
SRC = 'wiki-nb'


def title_of(spot, desc, dup):
    """该处景点在维基上对应的词条标题：有已验证的简介就用其标题，否则用景点名"""
    r = common.pick_keyed(desc, spot, dup)
    return r[1] if r else spot['name']


def collect_candidates(todo, got, wd):
    """{键: (lng, lat, src, 词条标题)}；无坐标的景点不出现"""
    out = {}
    for s, k, term in todo:
        r = got.get(term) or {}
        if r.get('lon') is not None:
            out[k] = (r['lon'], r['lat'], 'wiki', term)
        elif r.get('qid'):
            v = wd.get(r['qid'])
            if v:
                out[k] = (v[0], v[1], 'wikidata', term)
    return out


def wiki_lookup(terms):
    """批量查词条坐标；任何一批里没回来的标题单独重试两轮，防止整批/个别被静默丢掉"""
    import time
    out = {}
    for i in range(0, len(terms), 20):
        chunk = terms[i:i + 20]
        got = FC.wiki_batch(chunk)
        if not got:
            time.sleep(1.0)
            got = FC.wiki_batch(chunk)
        out.update(got)
        miss = [t for t in chunk if t not in got]
        for t in miss:
            for _ in range(2):
                time.sleep(0.4)
                one = FC.wiki_batch([t])
                if t in one:
                    out.update(one)
                    break
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--dry-run', action='store_true', help='只判定打印，不落库')
    ap.add_argument('--recheck', action='store_true',
                    help='重查 review 里记为 no-wiki-coord 的缺口（网络抖动漏掉时补回）')
    args = ap.parse_args()

    db = common.load_json(COORDS, {})
    spots = common.load_json(SPOTS, [])
    desc = common.load_json(DESC, {})
    dup = common.dup_names(spots)
    dup_set = dup if isinstance(dup, set) else set(dup)
    tried = common.load_json(TRIED, {})
    nb_review = common.load_json(NB_REVIEW, {})
    review = common.load_json(REVIEW, {})
    skip = common.load_json(SKIP, {})
    med = FM.city_medians(db, spots, dup_set)

    by_key = {common.spot_key(s, dup_set): s for s in spots}
    todo = []
    skipped_known = 0
    for s in spots:
        k = common.spot_key(s, dup_set)
        if k in db:
            continue
        done = review.get(k)
        if isinstance(done, dict) and done.get('d'):
            if args.recheck and done.get('why') == 'no-wiki-coord':
                todo.append((s, k, title_of(s, desc, dup_set)))
            else:
                skipped_known += 1
            continue
        todo.append((s, k, title_of(s, desc, dup_set)))

    print('坐标缺口 %d 处（已裁定 %d 处，本轮待判 %d 处）'
          % (sum(1 for s in spots if common.spot_key(s, dup_set) not in db),
             skipped_known, len(todo)), flush=True)
    if not todo:
        return

    terms = list(dict.fromkeys(term for _, _, term in todo))
    got = wiki_lookup(terms)
    qids = []
    for _, k, term in todo:
        r = got.get(term) or {}
        if r.get('lon') is None and r.get('qid') and term not in qids:
            qids.append(r['qid'])
    wd = FC.wikidata_coords(qids) if qids else {}
    cands = collect_candidates(todo, got, wd)

    # 先按单条就能判死的闸门（省界 / 标题夹带异地 / 人工跳过）筛一遍，
    # 再做重名同坐标分组 —— 否则「镜湖·内蒙古」的越界候选会把同词条但
    # 坐标正确的「镜湖·芜湖」一起拖下水判成 shared-coord-dup。
    early = {}
    for k, (lon, lat, src, t) in cands.items():
        s = by_key[k]
        if not geo_bounds.inside(s['prov'], lon, lat):
            early[k] = 'bbox'
        else:
            hit = title_conflict(t, s['name'], s.get('city', ''), s.get('prov', ''))
            if hit:
                early[k] = 'title-conflict:' + ','.join(hit[:2])
            elif k in skip:
                early[k] = 'manual:' + str(skip[k])

    # 同名同坐标组：同一词条解析出的同一条坐标不许一次挂给多处同名景点
    groups = {}
    for k, (lon, lat, src, term) in cands.items():
        if k in early:
            continue
        s = by_key[k]
        if s['name'] in dup_set:
            groups.setdefault((s['name'], round(lon, 4), round(lat, 4)), []).append(k)
    shared = set()
    for ks in groups.values():
        if len(ks) > 1:
            shared.update(ks)
    # 已有同名景点坐标与之完全相同的，也拒绝（unit_test 守重名景点坐标互异）
    existing_by_name = {}
    for s in spots:
        k = common.spot_key(s, dup_set)
        v = db.get(k)
        if isinstance(v, list) and len(v) >= 2:
            existing_by_name.setdefault(s['name'], []).append((v[0], v[1]))

    added = rejected = 0
    print('本轮有维基/维基数据坐标的候选 %d 处' % len(cands), flush=True)
    for s, k, term in todo:
        cand = cands.get(k)
        if not cand:
            review[k] = {'d': common_date(), 'ok': False, 'why': 'no-wiki-coord',
                         't': term, 'src': '', 'dist': None}
            continue
        lon, lat, src, t = cand
        why = early.get(k)
        if why is None and k in shared:
            why = 'shared-coord-dup'
        if why is None and any(abs(lon - x) < 1e-7 and abs(lat - y) < 1e-7
                               for x, y in existing_by_name.get(s['name'], [])):
            why = 'same-coord-existing'
        dkm = None
        if (s['prov'], s.get('city', '')) in med:
            dkm = round(FM.haversine_km((lon, lat), med[(s['prov'], s['city'])][:2]), 1)
        rec = {'d': common_date(), 'ok': why is None, 'why': why or ('%s' % src),
               't': t, 'src': src, 'dist': dkm}
        if why is not None:
            review[k] = rec
            rejected += 1
            print('  ✗ %-14s %s/%s（%s）%s'
                  % (s['name'], s['prov'], s['city'], why, t), flush=True)
            continue
        review[k] = rec
        added += 1
        if not args.dry_run:
            db[k] = [round(lon, 5), round(lat, 5), SRC]
            tried.pop(k, None)
            nb_review.pop(k, None)
            print('  ✓ %-14s %s/%s → %.5f,%.5f [%s] %s'
                  % (s['name'], s['prov'], s['city'], lon, lat, src, t), flush=True)
        else:
            print('  ✓ %-14s %s/%s → %.5f,%.5f [%s] %s'
                  % (s['name'], s['prov'], s['city'], lon, lat, src, t), flush=True)

    print('判定：采用 %d / 否决 %d / 无坐标候选 %d｜dry-run=%s'
          % (added, rejected, len(todo) - len(cands), args.dry_run), flush=True)
    if args.dry_run:
        return
    common.save_json(COORDS, db)
    common.save_json(TRIED, tried)
    common.save_json(NB_REVIEW, nb_review)
    common.save_json(REVIEW, review)
    FC.export(db)
    print('已写回 data/coords.json 并重导出 js/coords-db.js + 按省分片（共 %d 条）'
          % len(db), flush=True)


def common_date():
    import time
    return time.strftime('%Y-%m-%d')


if __name__ == '__main__':
    main()
