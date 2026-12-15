#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""清掉简介 / 长介绍里原样上屏的维基残留（HTML 实体 + 行首经纬度）。

两类都在页面上肉眼可见，而且不是错配、不触发任何地域闸门：

    &#34;     古北水镇 / 胜芳古镇 / 1933老场坊 / 那曲草原 / 广东会馆 / 翠枫山
             卡片上印成「素有&#34;燕京门户&#34;」—— 4 条简介 + 5 条长介绍
    28°22′N 121°04′E雁荡山…
             雁荡山 / 天台山 / 崂山 / 云台山 / 伏牛山 / 神农山 / 九宫山 / 阿尼玛卿
             8 条简介把信息框坐标当成了第一句话

清洗规则只有一份：common.clean_text_residue（抓取管线 clean_text /
clean_wiki_sections 入库前调同一份，新抓的数据不会再带进来）。
本工具处理存量：data/desc_db.json（缓存）+ js/spot-desc-db.js（前端源库）+
data/long_db.json，并重新导出分片。幂等。

用法：
    python tools/clean_text_residue.py --dry-run   # 只看会改哪些
    python tools/clean_text_residue.py             # 清洗并重导出
"""
import argparse
import json
import os
import subprocess
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import DATA, JS, clean_text_residue, js_export, load_json, save_json   # noqa: E402
from fetch_long_desc import export_chunks                                           # noqa: E402

DESC_RAW = os.path.join(DATA, 'desc_db.json')
DESC_JS = os.path.join(JS, 'spot-desc-db.js')
LONG_DB = os.path.join(DATA, 'long_db.json')
DESC_HEADER = ('// ═══ 景点真实简介库（中文维基百科词条首段，已转简体）═══\n'
               '// 生成：tools/fetch_descriptions.py。格式：{ 景点名: 简介正文 }\n'
               'export const SPOT_DESC_DB = ')


def read_js_desc():
    s = open(DESC_JS, encoding='utf-8').read()
    a = s.index('export const SPOT_DESC_DB')
    return json.loads(s[s.index('{', a):s.rindex('}') + 1])


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--dry-run', action='store_true', help='只报告，不改数据')
    a = ap.parse_args()

    raw = load_json(DESC_RAW, {})
    js_desc = read_js_desc()
    long_db = load_json(LONG_DB, {})

    desc_changes = []
    new_raw = dict(raw)
    for k, entry in raw.items():
        if isinstance(entry, list) and entry:
            t = clean_text_residue(entry[0])
            if t != entry[0]:
                desc_changes.append((k, entry[0], t))
                new_raw[k] = [t] + entry[1:]
        elif isinstance(entry, str):
            t = clean_text_residue(entry)
            if t != entry:
                desc_changes.append((k, entry, t))
                new_raw[k] = t
    new_js = {}
    js_changed = 0
    for k, v in js_desc.items():
        t = clean_text_residue(v)
        if t != v:
            js_changed += 1
        new_js[k] = t

    long_changes = []
    new_long = dict(long_db)
    for k, v in long_db.items():
        if isinstance(v, str):
            t = clean_text_residue(v)
            if t != v:
                long_changes.append((k, v, t))
                new_long[k] = t

    print('简介缓存 %d 条：改 %d 条；前端源库 %d 条：改 %d 条；长介绍 %d 条：改 %d 条'
          % (len(raw), len(desc_changes), len(js_desc), js_changed,
             len(long_db), len(long_changes)))
    for k, before, after in desc_changes:
        print('  简介 %-14s %s → %s' % (k, before[:26], after[:26]))
    for k, before, after in long_changes:
        print('  长文 %-14s %s → %s' % (k, before[:26], after[:26]))

    if a.dry_run:
        print('\n--dry-run：未改动任何文件')
        return 0

    if not desc_changes and not js_changed and not long_changes:
        print('无需清洗')
        return 0

    if desc_changes:
        save_json(DESC_RAW, new_raw)
    if js_changed:
        open(DESC_JS, 'w', encoding='utf-8').write(js_export(new_js, DESC_HEADER))
        r = subprocess.run([sys.executable, os.path.join(os.path.dirname(os.path.abspath(__file__)),
                                                         'shard_desc.py')])
        if r.returncode != 0:
            return r.returncode
    if long_changes:
        save_json(LONG_DB, new_long)
        export_chunks(new_long)
    print('\n完成：简介 %d 条 / 长介绍 %d 条已清洗，分片已重导出'
          % (len(desc_changes), len(long_changes)))
    return 0


if __name__ == '__main__':
    sys.exit(main())
