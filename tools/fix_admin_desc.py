#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""景点简介被「同名行政区划」词条顶替 → 换稿 / 从长介绍取首句 / 撤稿。

背景：不少景点的名字同时是一个乡镇、街道、县的名字（千山 / 飞天山 / 绵山 /
庞泉沟…）。维基对这些名字只有行政区词条，抓取管线按名字命中后，卡面上就写着
「绵山镇，是中华人民共和国山西省晋中市介休市下辖的一个乡镇级行政单位」——
那段话说的是镇，不是山。83 处简介 + 3 处长介绍是这种写法，其中 7 成是
mountain / water / forest 这类自然景观，配一段志书条目比没有简介更糟。

处理优先级（每一档都要过同一道「这段讲的是这处风景吗」的判据）：
  1) 换稿：按「名+城市」「名+景区」「名+风景名胜区」等关键词重查维基，
     只收**标题里带景区类后缀**（景区/风景/旅游区/公园/地质公园/古城/古镇/
     遗址/瀑布/水库/湖/岛/峡/峰/山/寺/塔/陵…）的词条——不带后缀的十有八九
     是同名的高速公路、白酒、机场、水电站、瓷窑（实测踩了 9 条）。
  2) 取长介绍首句：本站 long_db 里已有一批正经景区正文（哈达山、嶂石岩、
     嵖岈山…），把前一两句抬成简介，长介绍用 place_guard.intro_repeat 裁掉
     这段开头——否则巡检第 30 项（长介绍复读简介）会立刻报红。
  3) 撤稿：既换不到、原词条讲的又是**另一个名字的实体**（飞天山 ← 桥口镇），
     或行政区层级明显对不上（山体景点 ← 街道/市辖区），删掉简介，
     让页面回退到手写一句话。词条与景点同名且层级对得上的（朱家角 ← 朱家角镇）
     保留：那确实是同一个地方，只是文风偏志书。

长介绍开头即行政区定义（五当召 ← 五当召镇、柘溪 ← 柘溪镇）一律删掉：
详情页的「历史沿革」讲成行政区划沿革，比空着更误导。

用法：
    python tools/fix_admin_desc.py --dry-run   # 只检索、只报告，不落盘
    python tools/fix_admin_desc.py             # 应用并写账本
账本：data/admin_desc_ledger.json（幂等：已处理过的键不再重复检索）
检索缓存：data/admin_search_cache.json（重跑不重复打维基）
"""
import argparse, os, re, sys, urllib.parse

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import (DATA, ZHW, clean_text, dup_names, get_json, is_disambig,
                    load_json, save_json, spot_key)
from place_guard import (admin_subject, desc_reject, intro_repeat, strip_admin,
                         village_list)
from fetch_descriptions import off_topic
from fetch_long_desc import export_chunks

SPOTS = os.path.join(DATA, 'spots_uniq.json')
DESC = os.path.join(DATA, 'desc_db.json')
LONG = os.path.join(DATA, 'long_db.json')
LEDGER = os.path.join(DATA, 'admin_desc_ledger.json')
SEARCH = os.path.join(DATA, 'admin_search_cache.json')

# 标题里出现这些词，才认它是「这处风景的词条」。
# 反例（都被实测抓到过）：西柏坡高速公路、哈达山酒、五大连池德都机场、
# 嘉荫河、龍泉青瓷、铜官山市、东兴口岸、黑龙滩农田水利工程、刘家峡水电站。
SCENIC_TITLE = re.compile(
    r'景区|风景|旅游|公园|地质|自然保护区|古城|古镇|遗址|石窟|瀑布|水库|'
    r'湖|岛|洞|峡|峰|山|寺|庙|塔|陵|宫|祠|关|寨|泉|林|园')

# 「下辖 20 个行政村：关村、壶口村…」这类村级名录，不是景区正文。
VILLAGE_LIST = re.compile(r'下辖.{0,12}(村级行政区划单位|个行政村|个社区)|【行政区划】|^截至\d{4}年')

# 词条名以景点名开头、后面紧跟这些词时，讲的必然是别的东西
# （样本来自 --dry-run，不是臆测）。
BAD_COMPOUND = re.compile(r'^(高速公路|公路|机场|铁路|车站|站|酒|青瓷|瓷|厂|公司|集团|'
                          r'大学|学院|医院|市|区|县|镇|乡|村|社区|街道|口岸|水电站|影城)')

SENT = re.compile(r'[。！？]')


def search(q, limit=5):
    u = urllib.parse.urlencode({
        'action': 'query', 'format': 'json', 'generator': 'search',
        'gsrsearch': q, 'gsrlimit': limit, 'gsrnamespace': '0',
        'prop': 'extracts', 'exintro': '1', 'explaintext': '1',
        'exlimit': 'max', 'variant': 'zh-cn'})
    d = get_json(ZHW + u, retries=1, timeout=15)
    if not d or 'query' not in d:
        return []
    ps = sorted(d['query'].get('pages', {}).values(), key=lambda p: p.get('index', 99))
    return [(p['title'], p.get('extract') or '') for p in ps]


def good_intro(text, name, city, prov, title=''):
    """这段正文讲的确实是这处风景吗？（简介与长介绍首句共用同一道判据）"""
    if not text or len(text) < 30:
        return False
    head = text[:26]
    if name not in head:
        return False
    if text.startswith(name) and BAD_COMPOUND.match(text[len(name):]):
        return False
    # 主语必须落在开头：「省属嘉荫农场和乌拉嘎金矿在境内…」也含景点名，
    # 但那句话的主语是农场，抬成简介就是半句志书。
    starts = (text.startswith(name) or text.startswith(city + name)
              or text.startswith(prov + name)
              or re.match(r'(?:国家级|省级|国家|世界|中国)[^，。]{0,10}?' + re.escape(name), text))
    if not starts:
        return False
    if is_disambig(text) or VILLAGE_LIST.search(text[:40]):
        return False
    if admin_subject(text):
        return False
    if off_topic(text, name):
        return False
    if desc_reject(text, city, prov, name=name) is not None:
        return False
    # 地域：正文得落到本市/本省，或词条标题里带了城市消歧义括号
    if city not in text and prov not in text and city not in title:
        return False
    return True


def pick_sentences(text, limit=130):
    """取前一两句，别把一整段志书塞进卡片"""
    out = ''
    for s in SENT.split(text):
        s = s.strip()
        if not s:
            continue
        if out and len(out) + len(s) + 1 > limit:
            break
        out += s + '。'
        if len(out) >= 60:
            break
    return out


def look_for(name, city, prov, cache):
    """按关键词由严到宽检索维基，返回第一段合格的（查询词, 标题, 正文）"""
    queries = ['%s %s' % (name, city), name + '景区', name + '风景名胜区',
               name + '风景区', name + '国家森林公园', name + '古镇', name]
    for q in queries:
        if q not in cache:
            cache[q] = search(q)
        for ti, x in cache[q]:
            if not SCENIC_TITLE.search(ti):
                continue
            if not good_intro(x, name, city, prov, ti):
                continue
            return q, ti, clean_text(x)
    return None


def level_mismatch(token, t):
    """行政区层级与景点类型对不上：山体/湖泊景点不该配街道、市辖区的条目。

    「东方山街道是…下辖的一个街道办事处」挂在一座山上，说的是街道办不是山。
    古镇类景点（t=town）本就是镇/乡，层级对得上，一律放过。
    """
    if t == 'town':
        return False
    return bool(re.search(r'(?:街道|市辖区|区|县|县级市|市)$', token or ''))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--dry-run', action='store_true')
    ap.add_argument('--force', action='store_true', help='连账本里已处理过的键也重查')
    args = ap.parse_args()

    spots = load_json(SPOTS, [])
    desc = load_json(DESC, {})
    long_db = load_json(LONG, {})
    ledger = load_json(LEDGER, {})
    cache = load_json(SEARCH, {})
    dup = dup_names(spots)

    targets, long_drops = [], []
    for s in spots:
        k = spot_key(s, dup)
        if k in ledger and not args.force:
            continue
        e = desc.get(k)
        text = e[0] if isinstance(e, list) else (e or '')
        if admin_subject(text):
            targets.append(s)
        elif admin_subject(long_db.get(k, '')):
            long_drops.append(s)

    print('简介待处理 %d 处；长介绍抬头即行政区定义 %d 处' % (len(targets), len(long_drops)))
    stat = {'换稿': 0, '取长句': 0, '撤稿': 0, '保留': 0}

    for s in targets:
        k, name, city, prov = spot_key(s, dup), s['name'], s['city'], s['prov']
        old = desc.get(k)
        old_text = old[0] if isinstance(old, list) else (old or '')
        old_title = (old[1] if isinstance(old, list) else '') or ''
        got = look_for(name, city, prov, cache)
        L = long_db.get(k, '')
        if got:
            q, ti, x = got
            new = pick_sentences(x)
            if ti == old_title and new == old_text:
                stat['保留'] += 1
                ledger[k] = {'action': 'kept', 'old': old_title, 'why': '词条已正确'}
                print('保留 %-20s ← %s（本来就对）' % (k, old_title))
                continue
            if not args.dry_run:
                desc[k] = [new, ti]
                ledger[k] = {'action': 'replaced', 'query': q, 'old': old_title, 'new': ti}
            stat['换稿'] += 1
            print('换稿 %-20s %s ← %s  «%s»' % (k, ti, old_title, new[:36]))
            continue

        # 长介绍首句能不能抬成简介
        if L and good_intro(L, name, city, prov):
            new = pick_sentences(L)
            rest = intro_repeat(L, new)
            if new and (rest is None or len(rest[2]) >= 40):
                if not args.dry_run:
                    desc[k] = [new, old_title or name]
                    if rest and rest[0] == 'trim':
                        long_db[k] = rest[2]
                    ledger[k] = {'action': 'from-long', 'old': old_title, 'chars': len(new)}
                stat['取长句'] += 1
                print('取长句 %-18s «%s»' % (k, new[:36]))
                continue

        # 撤稿 or 保留
        # 判据以**正文主语**为准：词条名会被重定向骗过去（飞天山那条的词条名写的
        # 是「飞天山」，正文开头却是「桥口镇，是…乡镇级行政单位」）。
        token = admin_subject(old_text) or ''
        base = strip_admin(token) or strip_admin(old_title or '')
        same = bool(base) and (base == name or base in name or name in base)
        if same and not level_mismatch(token or old_title, s.get('t', '')):
            stat['保留'] += 1
            if not args.dry_run:
                ledger[k] = {'action': 'kept', 'old': old_title,
                             'why': '词条与景点同名同地，无更好稿源'}
            print('保留 %-20s ← %s（同名同地）' % (k, old_title))
        else:
            stat['撤稿'] += 1
            if not args.dry_run:
                desc.pop(k, None)
                ledger[k] = {'action': 'dropped', 'old': old_title,
                             'why': '词条讲的是另一个实体/层级对不上，回退手写'}
            print('撤稿 %-20s ← %s（讲的是别处）' % (k, old_title))

    for s in long_drops:
        k = spot_key(s, dup)
        if not args.dry_run:
            long_db.pop(k, None)
            ledger[k] = {'action': 'long-dropped', 'why': '长介绍开头即行政区划定义'}
        print('删长文 %-20s（历史沿革是行政区划沿革）' % k)

    # 第三遍：长介绍整段是村级名录（「关村、壶口村、小罗村…」）
    # 这不是「讲错了对象」，而是把词条的行政区划小节整段搬了过来，
    # 详情页的「历史沿革」读出来是一串村名 —— 删掉，宁缺不错。
    vil = []
    for s in spots:
        k = spot_key(s, dup)
        if village_list(long_db.get(k, '')):
            vil.append(k)
            if not args.dry_run:
                long_db.pop(k, None)
                ledger[k] = {'action': 'long-dropped', 'why': '长介绍是村级行政区划名录'}
    for k in vil:
        print('删长文 %-20s（村级名录，不是这处地方的沿革）' % k)

    print('\n合计：换稿 %(换稿)d / 取长句 %(取长句)d / 撤稿 %(撤稿)d / 保留 %(保留)d'
          ' / 删长文 %(ld)d（另 + %(vil)d 条村级名录）'
          % dict(stat, ld=len(long_drops), vil=len(vil)))
    save_json(SEARCH, cache)
    if args.dry_run:
        print('（--dry-run，未写盘；检索缓存已存，重跑不再打维基）')
        return
    save_json(DESC, desc)
    save_json(LONG, long_db)
    save_json(LEDGER, ledger)
    export_chunks(long_db)
    print('已写盘并重新导出长介绍分片')


if __name__ == '__main__':
    main()
