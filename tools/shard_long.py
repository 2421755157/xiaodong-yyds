#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""把景点「历史沿革」长介绍库按城市切片，供详情页按需加载。

背景：
    长介绍库最初是「按景点名首字取模」分 8 片：单片 213~411KB，打开一处景点
    要把八分之一全国的长文拖下来（大理洱海实测 336KB，它自己那条正文才 900 字）。
    2026-11-23 改成「一省一片」：单片 8~138KB，中位 31KB。但对详情页来说仍然
    大了一个量级 —— 江苏 96KB 只为看南京中山陵那几百字；广东 96 处景点挤一片。
    详情页永远只显示**眼前这一处**的正文，所以粒度对齐到「市」：
    一市一片，单片 188B~30KB、中位 4KB（353 片，合计仍是那 1966KB）。

分片规则：
    · 归属城市：键是「省|市|名」的取前两段；键是裸名的，用 data/spots_uniq.json
      里该景点名唯一的那一处所在的城市（重名景点一律走分城键，裸名键不会命中
      重名景点）
    · **一市一片**，不做桶合并：片号由「省|市」排序决定，写进 js/long-shard-map.js，
      前端只查表不自己算 —— 桶怎么排是构建期的事，改规则不会和运行时对不上
    · 找不到归属城市的键直接报错，不静默丢内容（丢了就是整段正文消失）

产物（全部生成，不要手改）：
    js/long-db-0.js … js/long-db-<N-1>.js
    js/long-shard-map.js

data/long_db.json 仍是唯一的源（抓取管线写它，clean_long_desc / rekey_long_desc
改它）；本工具只做派生。派生结果是否与源一致由 check_integrity.py 第 21 项把关，
前端「只拉本市那片」由 e2e 与 unit_test 各自把关。

用法：
    python tools/shard_long.py            # 生成
    python tools/shard_long.py --check    # 只比对，不写盘（有差异返回 1）
"""
import io
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import DATA, JS, js_export, load_json

SRC = os.path.join(DATA, 'long_db.json')
MAP = os.path.join(JS, 'long-shard-map.js')

# 单片体积上限（KB）。一市一片的实测最大 30KB（北京 23 条），中位 4KB。
# 留一倍余量；超过它说明分片规则又被合并回「一省一片」甚至整库，
# 详情页首开又会为一条正文拖下几十上百 KB。
SHARD_MAX_KB = 64


def shard_path(i):
    return os.path.join(JS, 'long-db-%d.js' % i)


def entry_city(key, city_by_name):
    """键 → 「省|市」。分城键取前两段；裸名键查景点索引。查不到返回 None。"""
    if '|' in key:
        parts = key.split('|')
        if len(parts) < 3:
            return None
        return parts[0] + '|' + parts[1]
    return city_by_name.get(key)


def city_index(db, spots):
    """返回 (buckets, mapping, cities, total)。buckets[i] 是第 i 片的 {键: 正文}。"""
    name_cnt = {}
    for s in spots:
        name_cnt[s['name']] = name_cnt.get(s['name'], 0) + 1
    # 重名景点在库里没有裸名键，裸名一旦出现必然唯一
    city_by_name = {s['name']: s['prov'] + '|' + s['city']
                    for s in spots if name_cnt[s['name']] == 1}

    groups = {}
    unknown = []
    for k, v in db.items():
        ck = entry_city(k, city_by_name)
        if not ck:
            unknown.append(k)
            continue
        groups.setdefault(ck, {})[k] = v
    if unknown:
        raise SystemExit('有 %d 条长介绍找不到归属城市（如 %s）—— 先修 data/spots_uniq.json'
                         % (len(unknown), '、'.join(unknown[:3])))

    cities = sorted(groups)
    buckets = [groups[c] for c in cities]
    mapping = {c: i for i, c in enumerate(cities)}
    return buckets, mapping, cities, len(db)


def render_map(mapping):
    head = ('// ═══ 景点历史沿革分片映射（生成文件，勿手改）═══\n'
            '// 生成：tools/shard_long.py。键是「省|市」，值是分片号，前端只查表。\n'
            '// 一市一片：详情页打开一处景点只下它所在的那一片。\n'
            'export const LONG_SHARD_OF = ')
    return head + json.dumps({k: mapping[k] for k in sorted(mapping)},
                             ensure_ascii=False, indent=1) + ';\n'


def render_shard(i, city, data, total):
    head = ('// ═══ 景点历史沿革长介绍 · %s（分片 %d/%d）═══\n'
            '// 生成：tools/shard_long.py。源是 data/long_db.json，一市一片，详情页按需加载。\n'
            'export const LONG_DESC_DB_%d = ' % (city.replace('|', ' / '), i + 1, total, i))
    return js_export(data, head)


def plan():
    """算出「应该写成什么样」：{路径: 全文}。main 用它写盘，check_integrity 用它比对。

    返回 (files, buckets, mapping, cities, total)。
    """
    db = load_json(SRC, {})
    if not db:
        raise SystemExit('data/long_db.json 为空，拒绝分片')
    spots = load_json(os.path.join(DATA, 'spots_uniq.json'), [])
    buckets, mapping, cities, total = city_index(db, spots)
    n = len(buckets)
    files = {MAP: render_map(mapping)}
    for i, b in enumerate(buckets):
        files[shard_path(i)] = render_shard(i, cities[i], b, n)
    return files, buckets, mapping, cities, total


def write(files=None):
    """写盘（供 main 与 fetch_long_desc.py 复用）。"""
    if files is None:
        files = plan()[0]
    # 旧规则残留的分片文件：片号多于新方案时必须删掉，否则那些文件里
    # 的内容会被 check_integrity 当成「库里还有的正文」，前端却永远读不到。
    keep = {os.path.basename(p) for p in files}
    for f in os.listdir(JS):
        if f.startswith('long-db-') and f.endswith('.js') and f not in keep:
            os.remove(os.path.join(JS, f))
    for path, text in files.items():
        io.open(path, 'w', encoding='utf-8', newline='\n').write(text)
    return files


def main():
    check_only = '--check' in sys.argv[1:]
    files, buckets, mapping, cities, total = plan()

    if check_only:
        bad = []
        for path, text in files.items():
            cur = io.open(path, encoding='utf-8').read() if os.path.exists(path) else ''
            if cur != text:
                bad.append(os.path.basename(path))
        if bad:
            print('长介绍分片与源不一致：%s → python tools/shard_long.py' % '、'.join(bad))
            return 1
        print('长介绍分片与源一致（%d 片，%d 条）' % (len(buckets), total))
        return 0

    write(files)
    sizes = [os.path.getsize(shard_path(i)) for i in range(len(buckets))]
    biggest = max(sizes) / 1024.0
    if biggest > SHARD_MAX_KB:
        print('⚠ 单片 %.0fKB 超过上限 %dKB（%s）—— 分片规则可能又合并回去了'
              % (biggest, SHARD_MAX_KB, cities[sizes.index(max(sizes))]))
    # 最小的城市正文只有几百字节，"0KB" 看着像空文件，直接给字节数
    lo = '%dB' % min(sizes) if min(sizes) < 1024 else '%dKB' % (min(sizes) // 1024)
    print('长介绍 %d 条 → %d 片（一市一片），单片 %s~%dKB，中位 %.1fKB'
          % (total, len(buckets), lo, max(sizes) // 1024,
             sorted(sizes)[len(sizes) // 2] / 1024.0))
    return 0


if __name__ == '__main__':
    sys.exit(main())
