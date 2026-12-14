#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""把详情页附带的两个小库（景点坐标、实景全景）按省份切片，供详情页按需加载。

背景（2026-12-15）：
    详情页打开任意一处景点，都会先下两份整库：
      · js/coords-db.js    64KB（gzip 19KB）—— 小地图 / 街景按钮 / 百度地图链接
      · js/panorama-db.js  26KB（gzip 7KB） —— 「360° 全景 / 宽幅全景」按钮
    但眼前这一处景点只用得到**它所在那一省**的那几十条；全国 1002 条坐标、
    85 条全景，99% 都和这次点击无关。简介（11-13 按省、12-12 按市）、
    图组（11-25 按省）、历史沿革（12-12 按市）都已分片，只剩这两份还是整库。

分片规则（与 shard_gallery / shard_long 同一套键规则，不另立规则）：
    · 归属省份：键是「省|市|名」的取第一段；键是裸名的，用 data/spots_uniq.json
      里该景点名唯一的省份（重名景点一律走分城键）
    · **一省一片**，只给库里真有数据的省建片；省名排序决定片号，写进
      js/coords-shard-map.js / js/panorama-shard-map.js，前端只查表不自己算
    · 找不到归属省份的键直接报错（幽灵键 = 前端永远取不到，应该先清掉）

产物（全部生成，不要手改）：
    js/coords-shard-0.js … js/coords-shard-<N-1>.js
    js/coords-shard-map.js
    js/panorama-shard-0.js … js/panorama-shard-<M-1>.js
    js/panorama-shard-map.js

js/coords-db.js / js/panorama-db.js 仍是导出的源（tools/fetch_coords.py、
tools/fetch_panorama.py 生成，巡检与单测读它）；本工具只做派生，两个导出
入口收尾都会自动重跑一次。派生结果是否与源一致由 check_integrity.py 第 48 项
把关，前端「只拉本省那片、不拉整库」由 unit_test 与 e2e 各自把关。

用法：
    python tools/shard_detail_db.py            # 生成
    python tools/shard_detail_db.py --check    # 只比对，不写盘（有差异返回 1）
"""
import io
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import DATA, JS, js_export, load_json

SPECS = [
    {
        'key': 'coords',
        'label': '景点坐标',
        'src': os.path.join(JS, 'coords-db.js'),
        'src_var': 'COORD_DB',
        'file_prefix': 'coords-shard-',
        'export_prefix': 'COORD_SHARD_',
        'map_file': os.path.join(JS, 'coords-shard-map.js'),
        'map_var': 'COORD_SHARD_OF',
        'max_kb': 8,
    },
    {
        'key': 'panorama',
        'label': '实景全景',
        'src': os.path.join(JS, 'panorama-db.js'),
        'src_var': 'PANORAMA_DB',
        'file_prefix': 'panorama-shard-',
        'export_prefix': 'PANORAMA_SHARD_',
        'map_file': os.path.join(JS, 'panorama-shard-map.js'),
        'map_var': 'PANORAMA_SHARD_OF',
        'max_kb': 8,
    },
]


def read_src(path, var):
    """读导出的源库（js 文件里的对象字面量，格式与 js_export 一致）。"""
    if not os.path.exists(path):
        raise SystemExit('%s 不存在 —— 先跑 python tools/fetch_coords.py 或 fetch_panorama.py'
                         % os.path.relpath(path, os.path.dirname(JS)))
    s = io.open(path, encoding='utf-8').read()
    a = s.index('export const ' + var)
    return json.loads(s[s.index('{', a):s.rindex('}') + 1])


def entry_prov(key, prov_by_name):
    """键 → 省份。分城键取第一段；裸名键查景点索引。查不到返回 None。"""
    if '|' in key:
        parts = key.split('|')
        return parts[0] if len(parts) >= 3 else None
    return prov_by_name.get(key)


def province_index(db, spots):
    """返回 (buckets, mapping, provs)。只给真有数据的省建片。"""
    name_cnt = {}
    for s in spots:
        name_cnt[s['name']] = name_cnt.get(s['name'], 0) + 1
    # 重名景点在库里没有裸名键，裸名一旦出现必然唯一
    prov_by_name = {s['name']: s['prov'] for s in spots if name_cnt[s['name']] == 1}

    groups = {}
    unknown = []
    for k, v in db.items():
        p = entry_prov(k, prov_by_name)
        if not p:
            unknown.append(k)
            continue
        groups.setdefault(p, {})[k] = v
    if unknown:
        raise SystemExit('有 %d 条找不到归属省份（如 %s）—— 幽灵键先清掉，前端永远取不到'
                         % (len(unknown), '、'.join(unknown[:3])))

    provs = sorted(groups)
    buckets = [groups[p] for p in provs]
    mapping = {p: i for i, p in enumerate(provs)}
    return buckets, mapping, provs


def render_map(spec, mapping):
    head = ('// ═══ %s分片映射（生成文件，勿手改）═══\n'
            '// 生成：tools/shard_detail_db.py。省份 → 分片号，前端只查表。\n'
            '// 一省一片：详情页打开一处景点只下它所在的那一片，没数据的省不在表里。\n'
            'export const %s = ' % (spec['label'], spec['map_var']))
    return head + json.dumps({k: mapping[k] for k in sorted(mapping)},
                             ensure_ascii=False, indent=1) + ';\n'


def render_shard(spec, i, prov, data, total):
    head = ('// ═══ %s · %s（分片 %d/%d）═══\n'
            '// 生成：tools/shard_detail_db.py。源是 js/%s，一省一片，详情页按需加载。\n'
            'export const %s%d = ' % (spec['label'], prov, i + 1, total,
                                      os.path.basename(spec['src']),
                                      spec['export_prefix'], i))
    return js_export(data, head)


def shard_path(spec, i):
    return os.path.join(JS, spec['file_prefix'] + '%d.js' % i)


def plan_one(spec, spots):
    db = read_src(spec['src'], spec['src_var'])
    if not db:
        raise SystemExit('%s 为空，拒绝分片' % os.path.basename(spec['src']))
    buckets, mapping, provs = province_index(db, spots)
    n = len(buckets)
    files = {spec['map_file']: render_map(spec, mapping)}
    for i, b in enumerate(buckets):
        files[shard_path(spec, i)] = render_shard(spec, i, provs[i], b, n)
    return {
        'spec': spec, 'files': files, 'buckets': buckets,
        'mapping': mapping, 'provs': provs, 'total': len(db),
    }


def plan():
    """算出「应该写成什么样」。返回 {key: {spec, files, buckets, mapping, provs, total}}。"""
    spots = load_json(os.path.join(DATA, 'spots_uniq.json'), [])
    if not spots:
        raise SystemExit('data/spots_uniq.json 为空，拒绝分片')
    return {spec['key']: plan_one(spec, spots) for spec in SPECS}


def write(plans=None):
    """写盘（供 main 与两个导出入口复用）。"""
    if plans is None:
        plans = plan()
    for r in plans.values():
        spec = r['spec']
        files = r['files']
        keep = {os.path.basename(p) for p in files}
        # 旧规则残留的分片：片号多于新方案时必须删掉，否则前端会请求到旧内容
        for f in os.listdir(JS):
            if f.startswith(spec['file_prefix']) and f.endswith('.js') and f not in keep:
                os.remove(os.path.join(JS, f))
        for path, text in files.items():
            io.open(path, 'w', encoding='utf-8', newline='\n').write(text)
    return plans


def main():
    check_only = '--check' in sys.argv[1:]
    plans = plan()

    if check_only:
        bad = []
        for r in plans.values():
            for path, text in r['files'].items():
                cur = io.open(path, encoding='utf-8').read() if os.path.exists(path) else ''
                if cur != text:
                    bad.append(os.path.basename(path))
        if bad:
            print('详情页附带库分片与源不一致：%s → python tools/shard_detail_db.py'
                  % '、'.join(bad[:4]))
            return 1
        print('详情页附带库分片与源一致（%s）'
              % '、'.join('%s %d 片 / %d 条' % (r['spec']['label'], len(r['buckets']), r['total'])
                         for r in plans.values()))
        return 0

    write(plans)
    for r in plans.values():
        sizes = [os.path.getsize(shard_path(r['spec'], i)) for i in range(len(r['buckets']))]
        print('%s %d 条 → %d 片（一省一片），单片 %dB~%dB，中位 %dB'
              % (r['spec']['label'], r['total'], len(r['buckets']), min(sizes), max(sizes),
                 sorted(sizes)[len(sizes) // 2]))
    return 0


if __name__ == '__main__':
    sys.exit(main())
