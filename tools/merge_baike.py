#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""把百科抓到的图文并入 img_db / desc_db / long_db（带全部写库闸门）。

历史：2026-11 的原型按**裸名**直接写库，不过 place_guard、不读拉黑账本、主图不校
词条标题、图组每次整库重刷。2026-12-25 另一条数据维护自动化在风控窗口重跑它，
实测会把 70 条简介（含已人工拉黑的 鴜鹭湖/查干浩特/中华巴洛克）、290 条长介绍
和 63 张已核验主图改回旧值，并把 1538 处人工审计过的图组重刷成图搜原始候选。
现在所有写入都先过与抓取管线同一套闸门：

  · 键规则只认 common.spot_key（重名景点「省|市|名」，唯一景点裸名）；重名景点还要求
    素材记录自带的省/市与这一处一致（缓存按裸名存，后抓的那座会覆盖前一座）。
  · 短简介：已有内容不覆盖；过 desc_ok，且不在 desc_block / desc_reject /
    desc_dropped / baike_backfill 拒绝账本里。
  · 长介绍：已有内容不覆盖；过 long_reject、desc_ok，正文须提本市，须已有短简介且
    不与简介整句重复；long_block / long_dropped / long_dup / long_disambig /
    baike_backfill 拒绝账本里的不碰。
  · 主图：src 已是人工核过的 baike-fix / qsou 不动；词条标题提到别处省市
    （place_guard.title_conflict）不采用；重名景点只在 --names 明确点名时才写图
    （裸名缓存分不清是哪一座）；本地 800px 图只给唯一景点用。
  · 图组：只给「本次新增主图且原本没有图组」的景点补，过滤拉黑/死链/重复；已有
    图组绝不重刷（那是 audit_gallery_images / fill_gallery_extra 的地盘）。

对当前全库 dry-run（2026-12-25）：简介 0、长介绍 0、主图 0、图组 0——全部被已有
内容或闸门挡住，即重复执行是幂等的；`--selftest` 用构造样本守每道闸门，
check_integrity 第 60 项会调用它。

用法：python tools/merge_baike.py [--dry-run] [--names a,b]
"""
import os
import sys
from collections import Counter

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import (DATA, NOISE_PAREN, PINYIN_PAREN, base_of, clean_text_residue,  # noqa: E402
                    dup_names, is_blocked, is_dead_img, load_json, pick_keyed,
                    save_json, spot_key)
from fetch_descriptions import desc_ok                                       # noqa: E402
from place_guard import intro_repeat, long_reject, title_conflict            # noqa: E402

LONG_MIN = 140
# 人工核过的图源（fix_bad_subject / fix_main_subject / fill_gallery_extra 写入）：
# 自动化合并不得拿旧缓存把它们盖回去
MANUAL_IMG_SRC = ('baike-fix', 'qsou')
LEDGER_FILES = ('desc_block', 'desc_reject', 'desc_dropped', 'long_block', 'long_ok',
                'long_dropped', 'long_dup', 'long_disambig', 'baike_backfill',
                'img_gallery_block')


def normalize_text(text):
    """与 fill_baike_cache.normalize_long / 抓取管线同一套清洗。"""
    text = clean_text_residue(text or '')
    return PINYIN_PAREN.sub('', NOISE_PAREN.sub('', text)).strip()


def desc_value(v):
    """简介库的一条：新格式 [正文, 词条名]，老格式纯字符串。"""
    if isinstance(v, list):
        return v[0] if v else ''
    return v or ''


def load_ledgers():
    """所有「人工拉黑 / 已裁定」账本一次读齐。"""
    led = {}
    for name in LEDGER_FILES:
        led[name] = load_json(os.path.join(DATA, name + '.json'), {}) or {}
    rej = (led['baike_backfill'].get('reject') or {})
    led['bb_desc_reject'] = rej.get('desc') or {}
    led['bb_long_reject'] = rej.get('long') or {}
    gb = led['img_gallery_block']
    led['gallery_block_urls'] = set((gb.get('items') or {}).keys()) if isinstance(gb, dict) else set()
    return led


def in_ledger(name, key, ledger):
    return name in ledger or key in ledger


def source_ok(rec, s, dup):
    """缓存记录是不是这一处景点的素材。

    重名景点（西湖/南湖/东华门…）的缓存只有一份（按裸名存，后抓的覆盖前一座），
    记录里带着抓取目标省/市；必须对得上才敢用到这一处。
    """
    if not rec:
        return False
    c, p = rec.get('city') or '', rec.get('prov') or ''
    if c and c != s.get('city', ''):
        return False
    if p and p != s.get('prov', ''):
        return False
    if s['name'] in dup and not (c and p):
        return False
    return True


def text_source(s, api, bhtml, dup):
    """这一处景点可用的最新文案与词条名：openapi 优先，其次百科 HTML。"""
    n = s['name']
    v = api.get(n) or {}
    if v.get('ok') and v.get('abs') and source_ok(v, s, dup):
        return normalize_text(v['abs']), (v.get('title') or '').strip()
    h = bhtml.get(n) or {}
    if h.get('ok') and h.get('desc') and source_ok(h, s, dup):
        return normalize_text(h['desc']), (h.get('title') or '').strip()
    return '', ''


def image_candidate(s, api, bhtml, local_img, dup):
    """(候选主图, 对应词条/图题)。本地 800px 图只给唯一景点；重名景点用带省市校验的图搜首图。"""
    n = s['name']
    if n not in dup and local_img.get(n):
        v, h = api.get(n) or {}, bhtml.get(n) or {}
        title = ''
        if source_ok(v, s, dup) and v.get('title'):
            title = v['title'].strip()
        elif source_ok(h, s, dup) and h.get('title'):
            title = h['title'].strip()
        return local_img[n], title
    v = api.get(n) or {}
    if source_ok(v, s, dup) and (v.get('imgs') or []):
        return v['imgs'][0], (v.get('title') or '').strip()
    h = bhtml.get(n) or {}
    if source_ok(h, s, dup) and h.get('img'):
        return h['img'], (h.get('title') or '').strip()
    return '', ''


def extra_ok(urls, main, led):
    """新图组候选过滤：排除拉黑图、死链域名、与主图/彼此同图。"""
    out, seen = [], {base_of(main)} if main else set()
    for u in (urls or []):
        if not u or u in led['gallery_block_urls'] or is_blocked(u) or is_dead_img(u):
            continue
        b = base_of(u)
        if b in seen:
            continue
        seen.add(b)
        out.append(u)
    return out[:2]


def plan(spots, api, bhtml, local_img, img_db, desc_db, long_db, led, only=None):
    """算出一轮合并要写什么，不改入参。

    返回 (writes, stats)：writes = {'desc': {键: [正文, 词条名]}, 'long': {键: 正文},
    'img': {键: img_db 新记录}}。
    """
    dup = dup_names(spots)
    stats = Counter()
    wd, wl, wi = {}, {}, {}
    for s in spots:
        n = s['name']
        if only and n not in only:
            continue
        key = spot_key(s, dup)
        city, prov = s.get('city', ''), s.get('prov', '')
        text, title = text_source(s, api, bhtml, dup)

        # ── 短简介：只补缺，过地域/实体闸门与全部拉黑账本 ──
        if text:
            if pick_keyed(desc_db, s, dup) is not None:
                stats['简介已有'] += 1
            elif (in_ledger(n, key, led['desc_block'])
                  or in_ledger(n, key, led['desc_reject'])
                  or in_ledger(n, key, led['desc_dropped'])
                  or in_ledger(n, key, led['bb_desc_reject'])):
                stats['简介拉黑'] += 1
            elif desc_ok(text, n, city, prov):
                wd[key] = [text, title or n]
                stats['简介新增'] += 1
            else:
                stats['简介闸门'] += 1

        # ── 长介绍：须已有短简介、过 long_reject/地域闸门、不与简介整句重复 ──
        if text:
            if pick_keyed(long_db, s, dup) is not None:
                stats['长介绍已有'] += 1
            elif (in_ledger(n, key, led['long_block'])
                  or in_ledger(n, key, led['long_dropped'])
                  or in_ledger(n, key, led['long_dup'])
                  or in_ledger(n, key, led['long_disambig'])
                  or in_ledger(n, key, led['bb_long_reject'])):
                stats['长介绍拉黑'] += 1
            elif len(text) < LONG_MIN:
                stats['长介绍太短'] += 1
            elif long_reject(text, [(prov, city)], ok=(n in led['long_ok']), name=n):
                stats['长介绍闸门'] += 1
            elif not desc_ok(text[:400], n, city, prov):
                stats['长介绍地域'] += 1
            elif city not in text:
                stats['长介绍未提本市'] += 1
            else:
                st = desc_value(pick_keyed(desc_db, s, dup) or '')
                if not st:
                    stats['长介绍缺简介'] += 1
                elif intro_repeat(text, st):
                    stats['长介绍复读'] += 1
                else:
                    wl[key] = text
                    stats['长介绍新增'] += 1

        # ── 主图 / 图组 ──
        cand, ititle = image_candidate(s, api, bhtml, local_img, dup)
        if not cand:
            continue
        cur = img_db.get(key)
        if cur is not None:
            if (cur.get('u') or '') == cand:
                stats['主图未变'] += 1
                continue
            if cur.get('src') in MANUAL_IMG_SRC:
                stats['主图人工核过'] += 1
                continue
            if cur.get('u', '').startswith('img/') and not cand.startswith('img/'):
                # 已经同源托管（img/baike、img/gallery…）的图不拿外链图搜候选去换
                stats['主图已本地化'] += 1
                continue
            if title_conflict(ititle, n, city, prov):
                stats['主图标题异市'] += 1
                continue
            if n in dup and not (only and n in only):
                stats['主图重名待定'] += 1
                continue
            rec = dict(cur)
            rec['u'] = cand
            rec['src'] = 'baike'
            rec['conf'] = 3
            if ititle:
                rec['t'] = ititle
            if not rec.get('extra'):
                v = api.get(n) or {}
                raw = (v.get('imgs') or []) if source_ok(v, s, dup) else []
                ex = extra_ok(raw[1:3], cand, led)
                if ex:
                    rec['extra'] = ex
            wi[key] = rec
            stats['主图更新'] += 1
        else:
            if n in dup and not (only and n in only):
                stats['主图重名待定'] += 1
                continue
            if title_conflict(ititle, n, city, prov):
                stats['主图标题异市'] += 1
                continue
            v = api.get(n) or {}
            raw = (v.get('imgs') or []) if source_ok(v, s, dup) else []
            rec = {'u': cand, 't': ititle or n, 'src': 'baike', 'conf': 3}
            ex = extra_ok(raw[1:3], cand, led)
            if ex:
                rec['extra'] = ex
            wi[key] = rec
            stats['主图新增'] += 1
    return {'desc': wd, 'long': wl, 'img': wi}, stats


def selftest():
    """构造样本验证每道闸门：返回失败原因列表（空 = 通过）。

    不读写磁盘、不联网。check_integrity 第 60 项调用它，负向注入（删掉任一闸门）
    都能在固定断言上变红。
    """
    errs = []
    spots = [
        {'name': '西湖', 'city': '杭州', 'prov': '浙江'},
        {'name': '西湖', 'city': '惠州', 'prov': '广东'},
        {'name': '中山陵', 'city': '南京', 'prov': '江苏'},
        {'name': '中俄边境', 'city': '黑河', 'prov': '黑龙江'},
        {'name': '壶口瀑布', 'city': '临汾', 'prov': '山西'},
        {'name': '云瀑', 'city': '南京', 'prov': '江苏'},
        {'name': '鹳雀楼', 'city': '运城', 'prov': '山西'},
        {'name': '翠湖', 'city': '昆明', 'prov': '云南'},
    ]
    good_xihu = ('西湖位于浙江省杭州市，是中国著名的淡水湖泊，也是杭州的城市名片，'
                 '湖光山色吸引大量游客前来游览。')
    zsl = ('中山陵位于江苏省南京市，是孙中山先生的陵寝，坐落在紫金山南麓，前临平川后拥青嶂，'
           '建筑群依山势逐级升高，气势庄严雄伟。陵园由博爱坊、墓道、陵门、碑亭、石阶、祭堂等组成，'
           '整体布局呈警钟形，寓意唤起民众。1929年孙中山先生奉安于此，此后这里成为海内外游客'
           '瞻仰纪念的重要场所，也是全国重点文物保护单位。')
    yunque = ('鹳雀楼位于山西省运城市永济市蒲州古城西郊的黄河东岸，始建于北周时期，'
              '因时有鹳雀栖其上而得名。楼体为四檐三层仿唐建筑，高台重檐，黑瓦朱楹，'
              '登楼可远眺黄河奔流，视野开阔。唐代诗人王之涣登楼作《登鹳雀楼》，使此楼名扬天下；'
              '现楼为2002年重建，是国内仿古建筑的代表之一，也是运城重要的文化旅游地标。')
    hubu = ('壶口瀑布位于山西省临汾市吉县，是黄河干流上的一处著名瀑布，'
            '两岸石壁峭立，河口收束如壶口，飞瀑咆哮而下，声震数里。')
    yunpu = ('云瀑位于江苏省南京市郊，山谷间云雾如瀑布般倾泻而下，'
             '每逢雨后初晴便会出现这一景观，吸引摄影爱好者前来观赏。')
    api = {
        '西湖': {'ok': True, 'title': '杭州西湖', 'abs': good_xihu, 'city': '杭州', 'prov': '浙江',
                 'imgs': ['https://p1.ssl.qhimgs1.com/t018a.jpg',
                          'https://p1.ssl.qhimgs1.com/t018x.jpg', 'https://p2.ssl.qhimgs1.com/t018y.jpg']},
        '中山陵': {'ok': True, 'title': '中山陵', 'abs': zsl, 'city': '南京', 'prov': '江苏'},
        '中俄边境': {'ok': True, 'title': '黑河中俄边境', 'city': '黑河', 'prov': '黑龙江',
                  'abs': ('黑河位于黑龙江省北部，与俄罗斯布拉戈维申斯克隔江相望，'
                          '中俄边境线在这里蜿蜒而过，口岸城市风光独特，吸引不少游客。')},
        '壶口瀑布': {'ok': True, 'title': '陕西壶口瀑布', 'abs': hubu, 'city': '临汾', 'prov': '山西'},
        '云瀑': {'ok': True, 'title': '南京云瀑', 'abs': yunpu, 'city': '南京', 'prov': '江苏',
                 'imgs': ['https://p1.ssl.qhimgs1.com/t018x.jpg',
                          'https://p3.ssl.qhimgs1.com/t018z.jpg',
                          'https://p1.ssl.qhimgs1.com/t018x.jpg']},
        '鹳雀楼': {'ok': True, 'title': '鹳雀楼', 'abs': yunque, 'city': '运城', 'prov': '山西'},
        '翠湖': {'ok': True, 'title': '昆明翠湖', 'city': '昆明', 'prov': '云南',
                 'abs': '翠湖位于云南省昆明市市区，湖水碧绿，柳树成荫，是市民休闲游览的好去处。'},
    }
    local_img = {'西湖': 'img/baike/dup.jpg', '壶口瀑布': 'img/baike/hubu.jpg',
                 '翠湖': 'img/baike/cuihu-new.jpg'}
    img_db = {
        '浙江|杭州|西湖': {'u': 'img/baike/xihu-old.jpg', 't': '西湖', 'src': 'qsou', 'conf': 2,
                         'extra': ['img/gallery/keep.webp']},
        '壶口瀑布': {'u': 'img/baike/old.jpg', 't': '壶口瀑布', 'src': 'baike', 'conf': 3},
        # 人工换过的图（qsou）即使本地 800px 图存在也不得覆盖
        '翠湖': {'u': 'img/baike/cuihu-old.jpg', 't': '翠湖', 'src': 'qsou', 'conf': 2},
    }
    led = {
        'desc_block': {'中俄边境': '边界总述'}, 'desc_reject': {}, 'desc_dropped': {},
        'long_block': {}, 'long_ok': {}, 'long_dropped': {}, 'long_dup': {},
        'long_disambig': {}, 'bb_desc_reject': {}, 'bb_long_reject': {},
        'img_gallery_block': {'items': {'https://p1.ssl.qhimgs1.com/t018x.jpg': {}}},
        'gallery_block_urls': {'https://p1.ssl.qhimgs1.com/t018x.jpg'},
    }
    desc0 = {
        '中山陵': [zsl, '中山陵'],            # 已有简介 → 不许重复挂、同文长介绍要挡下
        '鹳雀楼': ['鹳雀楼位于山西省运城市永济市，是黄河岸边著名的历史文化名楼。', '鹳雀楼'],
        '翠湖': ['翠湖位于云南省昆明市市区，是市民休闲游览的好去处。', '翠湖'],
    }
    w, st = plan(spots, api, {}, local_img, img_db, desc0, {}, led)
    keys = set(w['desc'])
    if keys != {'浙江|杭州|西湖', '壶口瀑布', '云瀑'}:
        errs.append('简介应只写 3 处、且重名按分城键，实际 %s' % sorted(keys))
    if '西湖' in w['desc'] or '广东|惠州|西湖' in w['desc']:
        errs.append('重名景点串城：西湖裸名键或惠州分键被写入')
    if '中俄边境' in w['desc'] or '中俄边境' in w['long']:
        errs.append('desc_block 拉黑的景点仍被写入')
    if '中山陵' in w['long']:
        errs.append('长介绍与简介同文（intro_repeat）仍被写入')
    if set(w['long']) != {'鹳雀楼'}:
        errs.append('合格的独立长介绍应写入，实际 %s' % sorted(w['long']))
    if '壶口瀑布' in w['img']:
        errs.append('词条标题是外省（陕西）的主图被采用')
    if '浙江|杭州|西湖' in w['img'] or '翠湖' in w['img']:
        errs.append('人工核过的 qsou 主图被旧缓存覆盖')
    if '云瀑' not in w['img']:
        errs.append('缺主图的唯一景点应新增主图')
    elif w['img']['云瀑'].get('extra') != ['https://p3.ssl.qhimgs1.com/t018z.jpg']:
        errs.append('新图组未过滤 black url / 重复 base：%s' % w['img']['云瀑'].get('extra'))
    # 幂等：把本轮写入应用后再算一遍，不应再有任何新增
    desc2 = dict(desc0, **w['desc'])
    long2 = dict(w['long'])
    img2 = dict(img_db, **w['img'])
    w2, _ = plan(spots, api, {}, local_img, img2, desc2, long2, led)
    if any(w2[k] for k in ('desc', 'long', 'img')):
        errs.append('合并不幂等：再算一遍仍有写入 %s' % {k: len(v) for k, v in w2.items()})
    if not yunpu or not st:
        errs.append('样本缺失')
    return errs


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    if '--selftest' in argv:
        errs = selftest()
        for e in errs:
            print('  ✗', e)
        print('merge_baike 闸门自检：%s' % ('通过' if not errs else '%d 项失败' % len(errs)))
        return 1 if errs else 0
    dry = '--dry-run' in argv
    only = set()
    if '--names' in argv:
        only = {x.strip() for x in argv[argv.index('--names') + 1].split(',') if x.strip()}

    spots = load_json(os.path.join(DATA, 'spots_uniq.json'), [])
    api = load_json(os.path.join(DATA, 'baike_api_db.json'), {})
    bhtml = load_json(os.path.join(DATA, 'baike_db.json'), {})
    local_img = load_json(os.path.join(DATA, 'baike_img_local.json'), {})
    img_db = load_json(os.path.join(DATA, 'img_db.json'), {})
    desc_db = load_json(os.path.join(DATA, 'desc_db.json'), {})
    long_db = load_json(os.path.join(DATA, 'long_db.json'), {})
    led = load_ledgers()

    openapi_ok = sum(1 for v in api.values() if v.get('ok'))
    html_ok = sum(1 for v in bhtml.values() if v.get('ok'))
    print('合并源：openapi %d 条可用，HTML %d 条可用；景点 %d 处%s'
          % (openapi_ok, html_ok, len(spots),
             ('；只合并 %d 个：%s' % (len(only), '、'.join(sorted(only)))) if only else ''))

    writes, st = plan(spots, api, bhtml, local_img, img_db, desc_db, long_db, led, only)

    print('短简介：新增 %d（已有 %d，拉黑账本 %d，闸门挡下 %d）'
          % (len(writes['desc']), st['简介已有'], st['简介拉黑'], st['简介闸门']))
    print('长介绍：新增 %d（已有 %d，拉黑账本 %d，太短 %d，长闸门 %d，地域 %d，未提本市 %d，缺简介 %d，复读 %d）'
          % (len(writes['long']), st['长介绍已有'], st['长介绍拉黑'], st['长介绍太短'],
             st['长介绍闸门'], st['长介绍地域'], st['长介绍未提本市'], st['长介绍缺简介'],
             st['长介绍复读']))
    print('主图：更新 %d，新增 %d（未变 %d，人工核过 %d，已本地化 %d，标题异市 %d，重名待定 %d）'
          % (st['主图更新'], st['主图新增'], st['主图未变'], st['主图人工核过'],
             st['主图已本地化'], st['主图标题异市'], st['主图重名待定']))
    for k, v in writes['desc'].items():
        print('  + 简介 %s（%d 字）' % (k, len(v[0])))
    for k in writes['long']:
        print('  + 长介绍 %s（%d 字）' % (k, len(writes['long'][k])))
    for k, v in writes['img'].items():
        print('  + 主图 %s → %s' % (k, v['u']))

    if dry:
        print('\n[dry-run] 未写盘')
        return 0
    changed = False
    if writes['desc']:
        desc_db.update(writes['desc'])
        save_json(os.path.join(DATA, 'desc_db.json'), desc_db)
        changed = True
    if writes['long']:
        long_db.update(writes['long'])
        save_json(os.path.join(DATA, 'long_db.json'), long_db)
        changed = True
    if writes['img']:
        img_db.update(writes['img'])
        save_json(os.path.join(DATA, 'img_db.json'), img_db)
        changed = True
    if not changed:
        print('\n无改动。')
        return 0
    print('\n已写回 data/*.json，接下来执行导出：')
    if writes['img']:
        print('  python tools/export_db.py')
    if writes['desc']:
        print('  python tools/fetch_descriptions.py --export-only')
    if writes['long']:
        print('  python tools/fetch_long_desc.py --export-only')
    return 0


if __name__ == '__main__':
    sys.exit(main())
