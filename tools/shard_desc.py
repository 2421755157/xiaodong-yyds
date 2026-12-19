#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""把景点简介库切成「一省一片」的分片，供前端按需加载。

背景（2026-11-13）：
    详情页只要一个景点的简介，景点列表只要一个城市的，却要先把 656KB（gzip 276KB）
    的整库下完才能开弹窗、才能把卡片摘要从手写文案换成词条原文。
    这和「历史沿革」当年遇到的是同一个问题，解法也照它来：分片。

分片规则（公共骨架见 tools/shard_common.py）：
    · 归属省份：键是「省|市|名」的取第一段；键是裸名的，用 data/spots_uniq.json
      里该景点名唯一的省份（重名景点一律走分城键，裸名键不会命中重名景点）
    · 一省一片（当前 34 片），片内只有本省景点；省名按字典序定片号，
      某省增删景点不会让别省的片号漂移。
      粒度演变：按首字 8 片（单片 213~411KB）→ 按省归并的 8 个平衡桶
      （单片 ~85KB，北京也得下整桶）→ 一省一片（北京 12KB、江苏 33KB、最大四川 40KB）
    · 省份 → 分片号的映射写进 js/spot-desc-shard-map.js，前端只查表，不自己算，
      这样片号怎么排是构建期的事，改规则也不会和运行时对不上

产物（全部生成，不要手改）：
    js/spot-desc-shard-0.js …  js/spot-desc-shard-<N-1>.js
    js/spot-desc-shard-map.js

js/spot-desc-db.js 仍是唯一的源（抓取管线写它，搜索与构建期统计读它）；
本工具只做派生。派生结果是否与源一致由 check_integrity.py 第 16 项把关。

用法：
    python tools/shard_desc.py            # 生成
    python tools/shard_desc.py --check    # 只比对，不写盘（有差异返回 1）
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import DATA, JS, js_export, load_json
from shard_common import (index_by_province, unique_prov_by_name, mapping_json,
                          drifted, write_files, read_export_db)

SRC = os.path.join(JS, 'spot-desc-db.js')
MAP = os.path.join(JS, 'spot-desc-shard-map.js')
PREFIX = 'spot-desc-shard-'
UNKNOWN = '有 %d 条简介找不到归属省份（如 %s）—— 先修 data/spots_uniq.json'


def shard_path(i):
    return os.path.join(JS, PREFIX + '%d.js' % i)


def read_source_db():
    return read_export_db(SRC, 'export const SPOT_DESC_DB',
                          'js/spot-desc-db.js 不存在 —— 先跑 python tools/fetch_descriptions.py')


def render_map(mapping):
    head = ('// ═══ 景点简介分片映射（生成文件，勿手改）═══\n'
            '// 生成：tools/shard_desc.py（一省一片）。省份 → 分片号，前端只查表。\n'
            'export const DESC_SHARD_COUNT = %d;\n'
            'export const DESC_SHARD_OF = ' % len(mapping))
    return head + mapping_json(mapping)


def render_shard(i, data, count):
    head = ('// ═══ 景点简介分片 %d/%d（生成文件，勿手改）═══\n'
            '// 生成：tools/shard_desc.py。一省一片，源是 js/spot-desc-db.js。\n'
            'export const DESC_SHARD_%d = ' % (i, count, i))
    return js_export(data, head)


def plan():
    """算出「应该写成什么样」：{路径: 全文}。main 用它写盘，check_integrity 用它比对。

    返回 (files, buckets, mapping, sizes, total)。
    """
    db = read_source_db()
    spots = load_json(os.path.join(DATA, 'spots_uniq.json'), [])
    buckets, mapping, _provs = index_by_province(
        db, unique_prov_by_name(spots), UNKNOWN)
    sizes = [sum(len(k) + len(t) for k, t in b.items()) for b in buckets]
    out = {MAP: render_map(mapping)}
    for i, b in enumerate(buckets):
        out[shard_path(i)] = render_shard(i, b, len(buckets))
    return out, buckets, mapping, sizes, len(db)


def main():
    check_only = '--check' in sys.argv[1:]
    files, buckets, mapping, sizes, total = plan()
    count = len(buckets)

    if check_only:
        bad = drifted(files)
        if bad:
            print('分片与源不一致：%s → python tools/shard_desc.py' % '、'.join(bad))
            return 1
        print('简介分片与源一致（%d 片，%d 条）' % (count, total))
        return 0

    write_files(files, (PREFIX,), JS)
    print('简介库 %d 条 → %d 片（一省一片），单片字符量 %d~%d'
          % (total, count, min(sizes), max(sizes)))
    by_shard = {i: p for p, i in mapping.items()}
    for i in range(count):
        print('  片 %d：%d 条 / %dKB ← %s'
              % (i, len(buckets[i]), os.path.getsize(shard_path(i)) // 1024, by_shard[i]))
    return 0


if __name__ == '__main__':
    sys.exit(main())
