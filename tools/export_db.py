#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""导出前端静态库：
    data/img_db.json → js/spot-images-db.js（主图，首屏必需）
                   → js/spot-gallery-db.js（补充图组，详情页懒加载）

导出时统一做三件事：
    1) 政治敏感内容过滤（涉独/分裂类图像剔除；主图命中则回退干净版本或交前端占位图）
    2) 按文件名去重（同一文件的 960px/1200px 缩略图是同一张照片）
    3) 附加图上限 2 张（主图 + 2 = 图集正好 3 格）

用法：python tools/export_db.py
"""
import json, os, sys
from collections import Counter

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import DATA, JS, base_of, is_blocked, js_export, load_json, \
    is_dead_img, shrink_img

SRC_CONF = {'wikidata': 3, 'wiki': 3, 'kept3': 3, 'kept2': 2, 'commons': 2,
            'wiki-search': 2, 'article': 2, 'region': 1,
            # 百度百科词条主图：景点专属，按最高置信度处理
            'baike': 3,
            # 同上，但由图搜/换图流程按「城市+景点名」重取并人工核过（tools/fix_bad_subject.py）：
            # 与 'baike' 分开只为让「这条换好没有」有明确标记，置信度一样
            'baike-fix': 3,
            # 360 图搜（按「城市+景点名」检索，tools/fix_bad_subject.py 逐张核过图）：
            # 用来替换百科词条配错的同名异地照片，可信度低于词条主图、高于地区泛图
            'qsou': 2}


def main():
    db = load_json(os.path.join(DATA, 'img_db.json'), {})
    if not db:
        print('data/img_db.json 为空，拒绝覆盖现有前端库（先跑 fetch_images.py）')
        return
    # 重名景点（西湖/东湖/南湖…）只认「省|市|名」分城键：
    # 裸名键如果留在库里，没抓到本地照的那一处会回落到别处的照片，
    # 杭州西湖的荷花就会挂到惠州西湖头上。宁可空着显示占位图。
    spots = load_json(os.path.join(DATA, 'spots_uniq.json'), [])
    seen_names = Counter(s['name'] for s in spots)
    dup = {n for n, c in seen_names.items() if c > 1}
    # 上一版主图库作为干净回退源
    prev = {}
    p = os.path.join(JS, 'spot-images-db.js')
    if os.path.exists(p):
        s = open(p, encoding='utf-8').read()
        a = s.index('SPOT_IMAGES_DB')
        prev = json.loads(s[s.index('{', a):s.rindex('}') + 1])

    data, gallery = {}, {}
    cleaned = dropped = 0
    for k, v in db.items():
        if '|' not in k and k in dup:
            dropped += 1          # 重名景点的裸名图，来源城市不可靠，不导出
            continue
        main = v['u']
        seen = {base_of(main)}
        ex = []
        for u in (v.get('extra') or []):
            b = base_of(u)
            if is_blocked(u) or b in seen:
                cleaned += 1
                continue
            # 死链域名直接丢（wikimedia 国内不可达、bcebos 防盗链），
            # 360 CDN 换成缩放地址（原图 1.2MB → 720px 约 70KB）
            if is_dead_img(u):
                cleaned += 1
                continue
            u = shrink_img(u)
            seen.add(b)
            ex.append(u)
        if is_blocked(main):
            alt = prev.get(k)
            if alt and not is_blocked(alt[0]):
                main = alt[0]
            else:
                dropped += 1
                continue
        data[k] = [main, SRC_CONF.get(v.get('src'), 1)]
        if ex:
            gallery[k] = ex[:2]

    open(os.path.join(JS, 'spot-images-db.js'), 'w', encoding='utf-8').write(js_export(
        data,
        '// ═══ 景点真实照片静态库（Wikimedia Commons / 维基词条图）═══\n'
        '// 生成：tools/fetch_images.py + tools/export_db.py\n'
        '// 格式：{ 景点名: [主图URL, 置信分] }；补充图组见 spot-gallery-db.js（懒加载）\n'
        '// 置信分：3=景点专属权威图, 2=Commons/词条精匹配, 1=地区泛图(运行时再精搜替换)\n'
        'export const SPOT_IMAGES_DB = '))
    open(os.path.join(JS, 'spot-gallery-db.js'), 'w', encoding='utf-8').write(js_export(
        gallery,
        '// ═══ 景点补充图组（构建源，不再直接进前端）═══\n'
        '// 生成：tools/export_db.py。每景点最多 2 张，与主图合成 3 格图集。\n'
        '// 补图：tools/fill_gallery_extra.py（补完必须重跑本脚本，否则前端看不到）。\n'
        '// 前端读的是按省切片的 js/gallery-shard-*.js（tools/shard_gallery.py 派生），\n'
        '// 本文件保留为唯一导出源：build_home_stats 与 check_integrity 读它做校验。\n'
        'export const SPOT_GALLERY_DB = '))

    # 导出后立刻重分片：只更新源库却忘了分片，前端会一直显示旧图组，
    # 而且只有部分省份看得出来 —— 最难查的一类。这里顺手做掉。
    import shard_gallery
    gal_files = shard_gallery.write()
    gal_shards = sum(1 for p in gal_files if 'gallery-shard-map' not in p)

    # 主图库同理按省分片（前端不再整库 import spot-images-db.js）
    import shard_spot_images
    simg_files = shard_spot_images.write()
    simg_shards = sum(1 for p in simg_files if 'shard-map' not in p)

    # 主图换了/新增了，卡片用的 640 宽 WebP 变体也要跟着补，否则那个景点的卡片
    # 会退回 800px 原图（能看，但白吃 84KB）。工具是幂等的：没变化时只做存在性检查。
    import card_webp
    card_webp.main()

    # 详情页封面的 3:1 宽幅 WebP 同理：主图换了/新增了，变体也要跟着补，
    # 否则详情弹窗（或线上缓存还没这一版变体时）只能整张下 800px 原图。
    import detail_webp
    detail_webp.main()

    print('主图库 %d 条，置信分布 %s' % (len(data), dict(Counter(v[1] for v in data.values()))))
    print('图组库 %d 处；过滤/去重 %d 条；不导出 %d 条（重名裸名键 / 敏感图）'
          % (len(gallery), cleaned, dropped))
    print('图组分片 %d 片（一省一片）→ js/gallery-shard-*.js' % gal_shards)
    print('主图分片 %d 片（一省一片）→ js/spot-img-shard-*.js' % simg_shards)


if __name__ == '__main__':
    main()
