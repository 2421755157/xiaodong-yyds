#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""补抓「本地简介库里还没有」的景点文案。

为什么要单独一个工具：`fetch_descriptions.py` 走的是维基接口，国内网络下
基本拿不到（zh.wikipedia.org 不可达），所以它只覆盖了早期的那批。
现役通道是百度百科 openapi，已有 1710 条来自它，但当初抓的时候有一批
恰好失败/被风控，于是留下 130 个空白（陆家嘴、龙华寺、南湖公园这些
明显有词条的也在里面）。

这里对这批景点重跑一次百科 openapi，并且比原来的判定多一层
**城市一致性**：像「南湖公园」这种全国同名的，标题和摘要都不区分城市，
直接取第一条很可能拿到长春的公园去描述唐山的公园。做法是：
    摘要里出现城市 +3，出现省份 +1，词条名完全相同 +1
取分数最高的候选；只有出现城市时提前结束（不用再试）。

产出直接写回 data/desc_db.json（[简介, 词条名]），键规则与导出/前端一致：
重名景点用「省|市|名」，其余用裸名；重名景点要求摘要里明确出现本市名，
只出现省名不算（韶关丹霞山的词条也写着「广东省」）。
之后照常 `fetch_descriptions.py --export-only` 导出。

**俗称要走别名表**（2026-12-10 补）：百科 openapi 是「词条卡片」接口，只认精确
标题、不做模糊搜索，`鸟巢水立方` `鸽子窝` `室韦` 这类俗称一律返回空对象 ——
当时 253 处缺简介里一大半是这种。`data/spot_alias.json` 存「省|市|名 → 正式词条名」，
别名只用来换检索词，**返回的词条仍然要过城市/省份闸门**（否则「文山老君山」会被
精确命中到河南洛阳那座、「哈密鸣沙山」会命中敦煌）。表本身的完整性由巡检第 41 项守。

用法：
    python tools/fill_missing_desc.py --dry-run
    python tools/fill_missing_desc.py --limit 40 --conc 1 --gap 0.7   # 风控期建议这样跑
    python tools/fill_missing_desc.py --names "重庆|重庆|李子坝,赤山"   # 只补指定景点（键同 desc_db：重名 省|市|名，唯一裸名）
"""
import argparse
import json
import os
import re
import sys
import time
import urllib.parse
from concurrent.futures import ThreadPoolExecutor

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import DATA, dup_names, pick_keyed, spot_key, load_json, save_json
import fetch_baike_api as F
from fetch_descriptions import desc_ok

# 俗称 → 正式词条名。百科 openapi 是「词条卡片」接口，**只认精确标题**，
# 不做模糊搜索：`鸟巢水立方`、`鸽子窝`、`室韦` 这些俗称一律返回空对象，
# 于是这批景点永远补不上简介（2026-12-10 实测 253 处里一大半是这种）。
# 别名只用来换检索词，**词条返回后仍然要过下面的城市/省份闸门** ——
# 否则「文山老君山」会被精确命中到河南洛阳那座、「哈密鸣沙山」会命中敦煌，
# 地域闸门正是拦这个的。裁定过的别名在 data/spot_alias.json。
ALIAS = load_json(os.path.join(DATA, 'spot_alias.json'), {}).get('items') or {}
# 人工拉黑账本（维基/百科词条讲的是同名别的事物）。补写前先排除：
# 别名放开「按景点名判错」的规则后，拉黑过的景点可能又被百科词条捞回来，
# 巡检第 11 项（已拉黑的简介不许进库）会直接报红。
BLOCK = load_json(os.path.join(DATA, 'desc_block.json'), {})


def alias_of(s):
    """取这处景点的正式词条名。

    别名表一律按「省|市|名」存（同名不同地的景点各是各的），所以这里
    **不能**用 spot_key()（唯一景点会退成裸名，查不到）。先查分城键，再退裸名。
    """
    full = '%s|%s|%s' % (s.get('prov', ''), s.get('city', ''), s['name'])
    return ALIAS.get(full) or ALIAS.get(s['name']) or ''

# 词条讲的是「这一类」而不是「这一处」。典型：「矿山公园是以展示矿业遗迹景观为主体的
# 特定空间地域…根据管理级别分为国家级和省级」——黄石国家矿山公园只是文末举例，
# 挂到景点卡片上等于放了一段百科定义。
CONCEPT_RE = re.compile(r'特定空间地域|一类(?:景区|公园|建筑|景观|场所)|'
                        r'一种(?:景区|公园|建筑|景观)|泛指|分为国家级和省级')
# 开头就是「多地同名 / 多地共用的地名」——这是消歧义摘要。
# 「城子山为中国多地同名山体…」「下梅是中国多地共用的地名…」，
# 卡片只露前两行，用户看到的就是这句"这是好几个地方"。
MULTI_RE = re.compile(r'多地同名|多地共用|多地共有|多指')


def fetch_best(name, city, prov, need_city=False, alias=''):
    """在候选查询串里找最匹配的一条，返回 (score, abstract, title, q)

    alias（人工核定的词条名）排在最前：它通常就是唯一能命中的那个查询串。
    """
    qs = ([alias] if alias else []) + F.candidates(name, city, prov)
    best = None
    for q in qs[:7]:
        url = F.API + '?' + urllib.parse.urlencode({
            'scope': 103, 'format': 'json', 'appid': 379020,
            'bk_key': q, 'bk_length': 1000})
        d = F.jget(url)
        if not d or not d.get('title'):
            continue
        ok, _ = F.accept(d, name, q)
        if not ok:
            continue
        a = (d.get('abstract') or '').strip()
        title = (d.get('title') or '').strip()
        score = 0.0
        if city and city in a:
            score += 3
        if prov and prov in a:
            score += 1
        if title == name:
            score += 1
        score += min(len(a), 200) / 200.0
        # 地名必须落到这座城市/省份，否则宁可不写。
        # 反例：「盐官」（嘉兴的古镇）会精确命中「盐官」词条——那是秦汉管盐政的
        # 官职，摘要里只有盐城/江苏，跟海宁盐官镇毫无关系。标题相同不代表实体相同。
        # need_city：重名景点只认「本市」，省名命中不算数。韶关的丹霞山词条里
        # 明明白白写着「广东省」，清远那处会被省名放行，正文却讲的是韶关。
        if not ((city and city in a) or (prov and prov in a)):
            continue
        if need_city and not (city and city in a):
            continue
        # 讲「这一类」或「好几处」的摘要，不是这处景点的介绍
        if CONCEPT_RE.search(a[:60]) or MULTI_RE.search(a[:60]):
            continue
        # 与 fetch_descriptions 同一道闸：消歧义页 / 同名作品机构 / 地域错位
        # 别名是人工核定的词条名，按它搜出来的词条不再套「按景点名判错」的规则
        if not desc_ok(a, name, city, prov, alias=bool(alias) and q == alias):
            continue
        if best is None or score > best[0]:
            best = (score, a, title, q)
        if city and city in a:
            break                      # 城市对上了，不必再试
    return best


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--dry-run', action='store_true')
    ap.add_argument('--conc', type=int, default=4)
    ap.add_argument('--gap', type=float, default=0.12)
    # 百科 openapi 有风控：一次几百个容易连坐限流（12-04 那批就是 errno 6）。
    # 分批跑用 --limit，跑完再跑一次接着补（已补的会被上面的 pick_keyed 自然跳过）。
    ap.add_argument('--limit', type=int, default=0, help='本轮最多处理多少个')
    # 定向补写：给了 --names 就只处理这些键（与 desc_db 同一套键规则：
    # 重名景点「省|市|名」，唯一景点裸名）。别名表一次加几十条时用它逐批验收，
    # 不必把整张待补清单重跑一遍。未知键直接报错，避免拼错后静默 0 命中。
    ap.add_argument('--names', default='', help='逗号分隔的景点键，只补这些')
    args = ap.parse_args()

    spots = load_json(os.path.join(DATA, 'spots_uniq.json'), [])
    desc = load_json(os.path.join(DATA, 'desc_db.json'), {})
    # 键规则必须和前端 spotDescKey / 导出脚本完全一致：
    # 重名景点存「省|市|名」，其余存裸名。早先这里用裸名判断+写入，
    # 重名景点会被判成"还没有"再抓一条按裸名存进去，前端 pickSpotDesc
    # 的 `read(key) || read(name)` 就会把这唯一一条发给所有同名景点——
    # 11-04 刚清掉的串城问题会原样长回来。
    #
    # 2026-11-26：键函数原先从 fetch_descriptions 导入 spot_desc_key，
    # 但 11-17（46c568b）把键规则收敛进 common.spot_key 时删掉了那个函数，
    # 这里的 import 没跟着改 → 脚本一加载就 ImportError，整整 9 天补不了简介。
    # 现在统一走 common.spot_key / pick_keyed（后者严格遵守"重名不许退到裸名"）。
    dup = dup_names(spots)
    todo = [s for s in spots
            if not pick_keyed(desc, s, dup)
            and spot_key(s, dup) not in BLOCK and s['name'] not in BLOCK]
    wanted = [x.strip() for x in args.names.split(',') if x.strip()]
    if wanted:
        known = {spot_key(s, dup): s for s in spots}
        missing_keys = [k for k in wanted if k not in known]
        if missing_keys:
            ap.error('--names 里有景点表没有的键：%s' % '、'.join(missing_keys[:3]))
        todo = [s for s in todo if spot_key(s, dup) in set(wanted)]
    if args.limit > 0:
        todo = todo[:args.limit]
    print('待补简介 %d 个（其中重名景点 %d 个，只认本市词条）'
          % (len(todo), sum(1 for s in todo if s['name'] in dup)))
    if args.dry_run:
        print('  ' + '、'.join(s['name'] for s in todo[:12]) + '…')
        return

    def work(s):
        try:
            r = fetch_best(s['name'], s.get('city', ''), s.get('prov', ''),
                           need_city=s['name'] in dup,
                           alias=alias_of(s))
            time.sleep(args.gap)
            return s, r
        except Exception as e:
            return s, ('ERR:' + str(e)[:40])

    hit = noc = 0
    with ThreadPoolExecutor(max_workers=args.conc) as ex:
        for s, r in ex.map(work, todo):
            if isinstance(r, str):
                continue
            if not r:
                noc += 1
                continue
            score, a, title, q = r
            desc[spot_key(s, dup)] = [a, title]
            hit += 1
            if hit % 20 == 0:
                print('  …已补 %d' % hit)

    print('补上 %d 个｜无词条或地名对不上 %d 个' % (hit, noc))
    if not args.dry_run:
        save_json(os.path.join(DATA, 'desc_db.json'), desc)
        print('已写回 data/desc_db.json，下一步 fetch_descriptions.py --export-only')


if __name__ == '__main__':
    main()
