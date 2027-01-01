#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""裁掉简介 / 长介绍末尾「被截断的半句 + 省略号」

背景：景点简介（data/desc_db.json）与历史沿革（data/long_db.json）里有一批
文案来自百科摘要接口，接口把正文在约 400 字处硬截断并补上「...」：

    五莲山    …春夏之交万亩野生杜鹃花盛开。秋霜季节，满山红叶层林尽染，与山光石景相...
    龙宫      …世界最大的水旱溶洞集群，世界上最大植物汉字“龙”字...
    小公园    …骑楼风情文化核心则是展示传统...

详情页把简介挂进 #intro-desc、把长介绍挂进 #hist-text，用户点「展开全文」
读到的最后一句就断在半截并带着三个点（2026-12 全量扫描：简介 122 条、长介绍
16 条，均恰为 403 字）。这些残句不是作者写的省略，是抓取源截断留下的伤疤。

处理：只认「以省略号（后面可能还被补了一个句号）结尾」的文本，找到省略号
之前最后一个完整句末标点（。！？，含紧随其后的右引号/括号），把后面那截残句
连同省略号一起裁掉。不重抓、不改写、不猜内容 —— 裁完就是原文里一个完整的
句子，最短保留 60 字（实测最短 264 字，不会被裁成碎片）。

两种截断形状都要管（2026-12 全量扫描）：
    ...       简介 122 条 + 长介绍 16 条，恰为 403 字（百科摘要接口原样截断）
    ...。     长介绍 203 条：早先 normalize_long 把末尾「...」替换成「。」留下
              半句 + 省略号 + 句号，比上一种更隐蔽，上一轮只数了「...」没收掉

裁完可能暴露「长介绍其实是简介复述」的旧账（简介残尾被裁掉后，长介绍整段
都落在简介里，check_integrity 第 30 项会报红）——按既有流程再跑一遍
python tools/trim_dup_long.py 即可（整条复述的删掉、只复述开头的裁掉）。

账本 data/text_tail_trim.json 逐条留痕（裁掉的原文 cut、理由 why、裁前/后字数、
裁后结尾 tail 便于校验漂移）。派生分片由现有导出工具重写：
    js/spot-desc-db.js + js/spot-desc-shard-*.js  ← fetch_descriptions.py --export-only
    js/long-db-*.js                               ← shard_long.py

幂等：处理过的条目不再以省略号结尾，重跑不会二次裁剪。
校验：check_integrity.py 第 64 项守「文本库不得再以省略号结尾 + 账本必须落地」。
回填比对：normalized() 给出「清理后的规范文本」，fill_baike_cache 与巡检第 54 项
都按它比对缓存摘要，免得把裁过的条目当成「未回填」。

用法：
    python tools/trim_trunc_tail.py --dry-run   # 只看会怎么改
    python tools/trim_trunc_tail.py             # 写库、记账并重导出分片
"""
import argparse
import os
import re
import subprocess
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import DATA, ROOT, load_json, save_json   # noqa: E402

DESC_CACHE = os.path.join(DATA, 'desc_db.json')
LONG_CACHE = os.path.join(DATA, 'long_db.json')
BOOK = os.path.join(DATA, 'text_tail_trim.json')
TOOLS = os.path.dirname(os.path.abspath(__file__))

# 结尾的省略号：三个及以上英文点，或一个及以上省略号字符；后面还常被补一个句号
# （「…成为洛阳老城历史文...。」是早先 normalize_long 把「...」换成「。」留下的形状）
TRUNC_TAIL = re.compile(r'(?:\.{3,}|…+)\s*[。！？]?\s*$')
# 只认句末的 。！？（分号「；」后面通常还接着半句，拿它收尾读起来还是断的）
SENT_END = '。！？'
CLOSERS = '”’」』）"\''
MIN_KEEP = 60            # 裁完不足 60 字说明原文本身就不成句，宁可不动
WHY = '省略号截断半句'


def ends_truncated(text):
    """文本是不是以「...」/「…」结尾（被截断的样子）"""
    return bool(TRUNC_TAIL.search(text or ''))


def trim_tail(text):
    """裁掉省略号及其前面的半句。返回 (裁后文本, 被裁掉的原文) 或 (None, '')。

    只认省略号结尾；找不到完整句末标点、或裁完不足 MIN_KEEP 字时返回 (None, '')。
    """
    if not isinstance(text, str):
        return None, ''
    s = text.rstrip()
    m = TRUNC_TAIL.search(s)
    if not m:
        return None, ''
    core = s[:m.start()]
    idx = -1
    for i in range(len(core) - 1, -1, -1):
        if core[i] in SENT_END:
            idx = i
            break
    if idx < 0:
        return None, ''
    end = idx + 1
    while end < len(core) and core[end] in CLOSERS:
        end += 1
    keep = core[:end]
    if len(keep) < MIN_KEEP:
        return None, ''
    return keep, s[len(keep):]


def normalized(text):
    """截断残尾清理后的规范文本（没有残尾就原样返回）。

    回填工具 / 巡检比对「缓存摘要 vs 库里文案」时两边都先过这一道，
    裁掉残尾的条目不至于被当成「没回填」。
    """
    keep, _ = trim_tail(text)
    return keep if keep is not None else (text if isinstance(text, str) else '')


def _get_text(sec, val):
    """desc_db 的值是 [正文, 来源词条]，long_db 的值是纯正文"""
    if sec == 'desc':
        return val[0] if isinstance(val, list) and val else (val if isinstance(val, str) else '')
    return val if isinstance(val, str) else ''


def _set_text(sec, val, text):
    if sec == 'desc':
        return [text] + list(val[1:])
    return text


def plan(desc_db, long_db, book):
    """算出要裁哪些条目。返回 {sec: [(key, before, after, keep, cut)], ...} 与漂移清单。"""
    todo = {'desc': [], 'long': []}
    drift = []
    skip = []
    for sec, db in (('desc', desc_db), ('long', long_db)):
        led = book.setdefault(sec, {})
        for key in sorted(db):
            text = _get_text(sec, db[key])
            ent = led.get(key)
            if ent:
                # 账本已有：要么还没裁（以 cut 结尾），要么已是裁完的样子
                if ends_truncated(text):
                    keep, cut = trim_tail(text)
                    if keep is None:
                        drift.append((sec, key, '账本在但当前文本仍被截断且裁不动'))
                        continue
                    todo[sec].append((key, len(text), len(keep), keep, cut))
                elif len(text) == ent.get('after') and text.endswith(ent.get('tail', '\0')):
                    continue
                else:
                    drift.append((sec, key, '既不是待裁的截断文本，也与账本 after/tail 对不上'))
                continue
            if not ends_truncated(text):
                continue
            keep, cut = trim_tail(text)
            if keep is None:
                skip.append((sec, key, len(text)))
                continue
            todo[sec].append((key, len(text), len(keep), keep, cut))
    return todo, drift, skip


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--dry-run', action='store_true', help='只报告，不改数据')
    a = ap.parse_args()

    desc_db = load_json(DESC_CACHE, {})
    long_db = load_json(LONG_CACHE, {})
    book = load_json(BOOK, {})
    if not desc_db or not long_db:
        print('简介库或长介绍库为空，无事可做')
        return 1
    if not isinstance(book, dict):
        book = {}

    todo, drift, skip = plan(desc_db, long_db, book)
    for sec in ('desc', 'long'):
        print('%s：待裁 %d 条' % ('简介' if sec == 'desc' else '长介绍', len(todo[sec])))
        for key, before, after, keep, cut in todo[sec][:8]:
            print('    %-14s %4d → %4d | 裁掉「%s」' % (key, before, after, cut[:24]))
    for sec, key, why in drift:
        print('  ✗  [%s] %s：%s' % (sec, key, why))
    for sec, key, n in skip:
        print('  -  跳过 [%s] %s（%d 字无可裁的完整句）' % (sec, key, n))

    if drift:
        print('\n有 %d 条与账本对不上，未改动任何文件' % len(drift))
        return 1
    if a.dry_run:
        print('\n--dry-run：未改动任何文件')
        return 0
    if not (todo['desc'] or todo['long']):
        print('\n无需处理')
        return 0

    for sec, db in (('desc', desc_db), ('long', long_db)):
        led = book.setdefault(sec, {})
        for key, before, after, keep, cut in todo[sec]:
            db[key] = _set_text(sec, db[key], keep)
            led[key] = {'before': before, 'after': after, 'cut': cut,
                        'why': WHY, 'tail': keep[-16:]}

    save_json(BOOK, book)
    if todo['desc']:
        save_json(DESC_CACHE, desc_db)
    if todo['long']:
        save_json(LONG_CACHE, long_db)

    # 派生分片重写：简介的导出入口是 fetch_descriptions.py --export-only（内含 shard_desc），
    # 长介绍的分片工具直接读 data/long_db.json。
    if todo['desc']:
        subprocess.run([sys.executable, os.path.join(TOOLS, 'fetch_descriptions.py'),
                        '--export-only'], check=True, cwd=ROOT)
    if todo['long']:
        subprocess.run([sys.executable, os.path.join(TOOLS, 'shard_long.py')],
                       check=True, cwd=ROOT)

    n = len(todo['desc']) + len(todo['long'])
    removed = sum(b - a for sec in ('desc', 'long') for _, b, a, _, _ in todo[sec])
    print('\n已裁 %d 条（共 -%d 字），账本 %d 条，分片已重导出'
          % (n, removed, len(book.get('desc', {})) + len(book.get('long', {}))))
    return 0


if __name__ == '__main__':
    sys.exit(main())
