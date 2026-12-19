#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""分片工具公共骨架：5 个 shard_*.py 共用的「读源库 → 归桶 → 定片号 → 写盘/比对」。

tools/shard_desc.py（简介，一省一片）、shard_long.py（长介绍，一市一片）、
shard_gallery.py（图组，一省一片）、shard_spot_images.py（主图，一省一片）、
shard_detail_db.py（坐标 + 全景，一省一片）原先各抄了一份同样的骨架：
    · 从 js 导出文件 / data 源库里取对象字面量
    · 键 → 归属（「省|市|名」取第一段；「省|市」取前两段；裸名键查
      data/spots_uniq.json 里该景点名唯一的那一处 —— 重名景点一律走分城键）
    · 找不到归属的键直接报错，不静默丢内容/图片
    · 按桶键字典序定片号，写映射表；写盘时清掉旧规则残留的分片
    · --check 逐字节比对「应该写成什么样」与盘上现有文件

规则只有这一份：改键规则、改片号规则、改清理逻辑都只动这里，五个工具自动一致
（此前 shard_desc 的 entry_prov 不校验「省|市|名」段数、也不清理过期分片，就是
抄多份之后各自漂移的例子）。

各工具仍保留自己的部分：源库路径与导出变量名、分片粒度（省 / 市）、文件命名、
导出变量名与注释头、映射表里附带的计数常量，以及 main 的 --check 输出。
"""
import io
import json
import os


def read_export_db(path, var, missing_msg):
    """读导出的 js 对象字面量（js_export 格式）：find var 后从第一个 { 到最后一个 }。"""
    if not os.path.exists(path):
        raise SystemExit(missing_msg)
    s = io.open(path, encoding='utf-8').read()
    a = s.index(var)
    return json.loads(s[s.index('{', a):s.rindex('}') + 1])


def unique_prov_by_name(spots):
    """景点名 → 省份，只收全表唯一的裸名（重名景点在库里没有裸名键）。"""
    cnt = {}
    for s in spots:
        cnt[s['name']] = cnt.get(s['name'], 0) + 1
    return {s['name']: s['prov'] for s in spots if cnt[s['name']] == 1}


def unique_city_by_name(spots):
    """景点名 → 「省|市」，只收全表唯一的裸名。"""
    cnt = {}
    for s in spots:
        cnt[s['name']] = cnt.get(s['name'], 0) + 1
    return {s['name']: s['prov'] + '|' + s['city']
            for s in spots if cnt[s['name']] == 1}


def prov_of(key, prov_by_name):
    """键 → 省份：分城键「省|市|名」取第一段（段数不足视为幽灵键）；裸名键查索引。"""
    if '|' in key:
        parts = key.split('|')
        return parts[0] if len(parts) >= 3 else None
    return prov_by_name.get(key)


def city_of(key, city_by_name):
    """键 → 「省|市」：分城键取前两段；裸名键查索引。"""
    if '|' in key:
        parts = key.split('|')
        return parts[0] + '|' + parts[1] if len(parts) >= 3 else None
    return city_by_name.get(key)


def _group(db, entry_fn, unknown_msg):
    groups = {}
    unknown = []
    for k, v in db.items():
        b = entry_fn(k)
        if not b:
            unknown.append(k)
            continue
        groups.setdefault(b, {})[k] = v
    if unknown:
        raise SystemExit(unknown_msg % (len(unknown), '、'.join(unknown[:3])))
    return groups


def index_by_province(db, prov_by_name, unknown_msg, extra_provs=()):
    """返回 (buckets, mapping, provs)。桶键是省名，字典序定片号。

    extra_provs：即使库里一条都没有也保留的空片（主图/图组给每个有景点的省
    都留一片，前端按表取片不用判空；坐标/全景/简介则只给真有数据的省建片）。
    """
    groups = _group(db, lambda k: prov_of(k, prov_by_name), unknown_msg)
    provs = sorted(set(groups) | set(extra_provs))
    return [groups.get(p, {}) for p in provs], {p: i for i, p in enumerate(provs)}, provs


def index_by_city(db, city_by_name, unknown_msg):
    """返回 (buckets, mapping, cities)。桶键是「省|市」，字典序定片号。"""
    groups = _group(db, lambda k: city_of(k, city_by_name), unknown_msg)
    cities = sorted(groups)
    return [groups[c] for c in cities], {c: i for i, c in enumerate(cities)}, cities


def mapping_json(mapping):
    """映射表正文：键排序、缩进 1、结尾分号（与历史产物逐字节一致）。"""
    return json.dumps({k: mapping[k] for k in sorted(mapping)},
                      ensure_ascii=False, indent=1) + ';\n'


def drifted(files):
    """盘上文件与「应该写成什么样」逐字节不一致的路径（按文件名返回）。"""
    bad = []
    for path, text in files.items():
        cur = io.open(path, encoding='utf-8').read() if os.path.exists(path) else ''
        if cur != text:
            bad.append(os.path.basename(path))
    return bad


def write_files(files, prefixes, js_dir):
    """写盘：先清掉旧规则残留的同前缀分片，再逐字节写出（LF 换行）。"""
    keep = {os.path.basename(p) for p in files}
    for f in os.listdir(js_dir):
        if f.endswith('.js') and f not in keep and any(f.startswith(p) for p in prefixes):
            os.remove(os.path.join(js_dir, f))
    for path, text in files.items():
        io.open(path, 'w', encoding='utf-8', newline='\n').write(text)
