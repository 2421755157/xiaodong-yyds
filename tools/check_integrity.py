#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""静态集成检查：
1) app.js 里所有 $('#id') 引用的元素是否存在于 index.html
2) 所有 import 路径是否有对应文件
3) 所有 addEventListener / querySelector 绑定的关键元素是否存在
"""
import io, json, os, re, struct, sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
JS = os.path.join(ROOT, 'js')
HTML = os.path.join(ROOT, 'index.html')
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import geo_bounds  # noqa: E402  （省界外包框，audit_coords 共用一份）

# 单张卡片封面变体的体积上限。640 宽 WebP(q75) 的中位数 36KB、最大 96KB；
# 卡到 140KB 是"这不是一张 640 宽的照片"的意思（编码参数被放大、或图源本身变了）。
COVER_MAX_BYTES = 140 * 1024

html = io.open(HTML, encoding='utf-8').read()
html_ids = set(re.findall(r'id="([^"]+)"', html))
# 运行期由 JS 动态创建的元素（不在 HTML 里属正常）
DYNAMIC_IDS = {'lightbox'}

problems = []


def img_w(path):
    """读 JPEG/PNG 宽高，不依赖 Pillow（CI 上不一定装）。读不出返回 None。"""
    try:
        with open(path, 'rb') as f:
            head = f.read(262144)
    except OSError:
        return None
    if head[:2] == b'\xff\xd8':
        i = 2
        while i < len(head) - 9:
            if head[i] != 0xFF:
                i += 1
                continue
            m = head[i + 1]
            if m in (0xC0, 0xC1, 0xC2, 0xC3):
                h, w = struct.unpack('>HH', head[i + 5:i + 9])
                return w, h
            if m in (0xD8, 0xD9, 0x01) or 0xD0 <= m <= 0xD7:
                i += 2
                continue
            i += 2 + struct.unpack('>H', head[i + 2:i + 4])[0]
        return None
    if head[:8] == b'\x89PNG\r\n\x1a\n':
        w, h = struct.unpack('>II', head[16:24])
        return w, h
    return None

def _webp_w(path):
    """读 WebP 宽度（VP8X / VP8 / VP8L 三种块），读不出返回 None。与 img_w 一样不依赖 Pillow。"""
    try:
        with open(path, 'rb') as f:
            head = f.read(64)
    except OSError:
        return None
    if head[:4] != b'RIFF' or head[8:12] != b'WEBP':
        return None
    ck = head[12:16]
    if ck == b'VP8X' and len(head) >= 30:
        return 1 + int.from_bytes(head[24:27], 'little')
    if ck == b'VP8 ' and len(head) >= 28:
        return struct.unpack('<H', head[26:28])[0] & 0x3FFF
    if ck == b'VP8L' and len(head) >= 25:
        return 1 + (head[21] | ((head[22] & 0x3F) << 8))
    return None


def _webp_wh(path):
    """读 WebP 宽高（VP8X / VP8 / VP8L），读不出返回 (None, None)。不依赖 Pillow。"""
    try:
        with open(path, 'rb') as f:
            head = f.read(64)
    except OSError:
        return None, None
    if head[:4] != b'RIFF' or head[8:12] != b'WEBP':
        return None, None
    ck = head[12:16]
    if ck == b'VP8X' and len(head) >= 30:
        return (1 + int.from_bytes(head[24:27], 'little'),
                1 + int.from_bytes(head[27:30], 'little'))
    if ck == b'VP8 ' and len(head) >= 30:
        return (struct.unpack('<H', head[26:28])[0] & 0x3FFF,
                struct.unpack('<H', head[28:30])[0] & 0x3FFF)
    if ck == b'VP8L' and len(head) >= 25:
        b0 = int.from_bytes(head[21:25], 'little')
        return (b0 & 0x3FFF) + 1, ((b0 >> 14) & 0x3FFF) + 1
    return None, None


# 1) JS 里引用的 id
# 注意动态拼接：$('#map-view-' + v.key) 这类的前缀 id 在 HTML 里不存在是正常的，
# 但要验证「确实有元素以此 id 开头」，否则前缀写错也查不出来。
for f in sorted(os.listdir(JS)):
    if not f.endswith('.js'):
        continue
    src = io.open(os.path.join(JS, f), encoding='utf-8').read()
    for m in re.finditer(r"""\$\(\s*['"]#([A-Za-z0-9_-]+)['"](\s*\+)""", src):
        prefix = m.group(1)
        if not any(i.startswith(prefix) for i in html_ids):
            problems.append('%s: 拼接 id 前缀 #%s 在 HTML 里没有任何匹配元素' % (f, prefix))
    for m in re.finditer(r"""\$\(\s*['"]#([A-Za-z0-9_-]+)['"]""", src):
        i = m.group(1)
        if i not in html_ids and i not in DYNAMIC_IDS:
            # 动态拼接的（后面跟着 +）已在上面单独校验
            if re.search(r"""\$\(\s*['"]#%s['"](\s*\+)""" % re.escape(i), src):
                continue
            problems.append('%s: 引用了不存在的 DOM id  #%s' % (f, i))
    # 动态创建的 id（如 lightbox）不在 HTML 里属正常，单独标注
    for m in re.finditer(r"""querySelector\(\s*['"]#([A-Za-z0-9_-]+)['"]""", src):
        i = m.group(1)
        if i not in html_ids and ("'#' + i" not in src):
            pass  # 动态元素，跳过

# 2) import 路径
# 覆盖三种写法：
#   静态 import ... from './x.js'
#   再导出     export ... from './x.js'
#   动态 import('./x.js')        ← 按需加载模块必须也能被静态校验，
#                                  否则路径写错要等用户点到那里才暴露
IMPORT_PATTERNS = [
    (re.compile(r"""from\s+['"](\./[^'"]+)['"]"""), 'import'),
    (re.compile(r"""import\s*\(\s*['"](\./[^'"]+)['"]\s*\)"""), 'dynamic import'),
]
for f in sorted(os.listdir(JS)):
    if not f.endswith('.js'):
        continue
    src = io.open(os.path.join(JS, f), encoding='utf-8').read()
    seen_specs = set()
    for pat, kind in IMPORT_PATTERNS:
        for m in pat.finditer(src):
            spec = m.group(1)
            if (spec, kind) in seen_specs:
                continue
            seen_specs.add((spec, kind))
            if not os.path.exists(os.path.normpath(os.path.join(JS, spec))):
                problems.append('%s: %s 路径不存在  %s' % (f, kind, spec))

# 3) HTML 里引用的脚本/样式文件
for m in re.finditer(r'(?:src|href)="([^"]+\.(?:js|css))"', html):
    rel = m.group(1)
    if rel.startswith('http'):
        continue
    p = os.path.join(ROOT, rel.lstrip('/'))
    if not os.path.exists(p):
        problems.append('index.html: 引用文件不存在  %s' % rel)

# 4) 导出名检查：js/xxx.js 里 export const NAME 是否真的被导出
exports = {}
for f in sorted(os.listdir(JS)):
    if not f.endswith('.js'):
        continue
    src = io.open(os.path.join(JS, f), encoding='utf-8').read()
    for m in re.finditer(r'export\s+(?:const|function|let|class|async\s+function)\s+([A-Za-z0-9_]+)', src):
        exports.setdefault(m.group(1), set()).add(f)
    for m in re.finditer(r'export\s*\{([^}]+)\}', src):   # export { a, b as c }
        for part in m.group(1).split(','):
            name = part.strip().split(' as ')[0].strip()
            if name:
                exports.setdefault(name, set()).add(f)

for f in sorted(os.listdir(JS)):
    if not f.endswith('.js'):
        continue
    src = io.open(os.path.join(JS, f), encoding='utf-8').read()
    for m in re.finditer(r"""import\s*\{([^}]+)\}\s*from\s*['"]\./([^'"]+)['"]""", src):
        names = [n.strip().split(' as ')[0].strip() for n in m.group(1).split(',') if n.strip()]
        target = os.path.join(JS, m.group(2))
        tsrc = io.open(target, encoding='utf-8').read() if os.path.exists(target) else ''
        for n in names:
            pat = (r'export\s+(?:const|function|let|class|async\s+function)\s+' + re.escape(n) + r'\b'
                   r'|export\s*\{[^}]*\b' + re.escape(n) + r'\b[^}]*\}')
            if not re.search(pat, tsrc):
                problems.append('%s: 从 %s 导入的 %s 未在目标文件导出' % (f, m.group(2), n))

# 5) 省市封面库：每个省级行政区都要有封面，且引用的图片文件必须真的存在
#    （封面是卡片的第一眼内容，漏一个省就是一张光秃秃的渐变卡）
cover_path = os.path.join(JS, 'cover-db.js')
if os.path.exists(cover_path):
    csrc = io.open(cover_path, encoding='utf-8').read()

    def cover_block(name):
        m = re.search(name + r'\s*=\s*(\{.*?\n\});', csrc, re.S)
        try:
            return json.loads(m.group(1)) if m else {}
        except ValueError:
            problems.append('cover-db.js: %s 不是合法 JSON' % name)
            return {}

    prov_cov = cover_block('PROV_COVER')
    city_cov = cover_block('CITY_COVER')
    spots = json.load(io.open(os.path.join(ROOT, 'data', 'spots_uniq.json'), encoding='utf-8'))
    for prov in sorted({s.get('prov', '') for s in spots} - {''}):
        if prov not in prov_cov:
            problems.append('cover-db.js: 省份缺少封面  %s' % prov)
    for key, rel in list(prov_cov.items()) + list(city_cov.items()):
        if not os.path.exists(os.path.join(ROOT, rel.replace('/', os.sep))):
            problems.append('cover-db.js: %s 的封面文件不存在  %s' % (key, rel))

    # 封面账本（tools/cover_webp.py 产出）：变体 → 原图。
    # 城市封面的「是不是本城照片」必须回查原图 —— 变体文件名是 md5，看名字看不出来。
    cov_manifest = {}
    try:
        cov_manifest = json.load(io.open(os.path.join(ROOT, 'data', 'cover_webp.json'),
                                         encoding='utf-8'))
    except Exception:
        problems.append('data/cover_webp.json 读不到（跑 python tools/cover_webp.py 生成）')

    def cover_src(rel):
        """封面地址对应的原图地址；没有账本记录就认为地址本身就是原图"""
        return (cov_manifest.get(rel) or {}).get('src') or rel

    # 5a) 卡片封面必须是 640 宽 WebP 变体。
    #   卡片在 2x 屏只占 632 设备像素，而原图是 720~800 宽的 JPEG：进站第一屏
    #   21 张省封面 1.2MB、进省后一屏 21 张城市封面 1.5MB，是整站最重的两块。
    #   改走变体后两块各降到约 0.6MB / 0.7MB。这条守两件事：
    #     · cover-db.js 被别的脚本按原图 JPEG 覆写回 jpg（只要跑过旧版
    #       build_covers 就会这样）—— 收益一夜回到解放前，还不会报任何错；
    #     · 单张变体体积异常（编码参数被人改大、或某张图源突然变大）。
    _not_webp, _fat, _no_meta = [], [], []
    _small_missing, _small_bad = [], []
    for key, rel in list(prov_cov.items()) + list(city_cov.items()):
        if not rel.endswith('.webp'):
            _not_webp.append('%s→%s' % (key, rel.rsplit('/', 1)[-1]))
            continue
        meta = cov_manifest.get(rel)
        if not meta or not meta.get('src'):
            _no_meta.append('%s→%s' % (key, rel.rsplit('/', 1)[-1]))
            continue
        p = os.path.join(ROOT, rel.replace('/', os.sep))
        if os.path.exists(p) and os.path.getsize(p) > COVER_MAX_BYTES:
            _fat.append('%s（%dKB）' % (key, os.path.getsize(p) // 1024))
        # 320 小档（1x 屏的 srcset 选它）：路径由前端按 "-320.webp" 拼出来，
        # 不读账本，所以文件在不在、宽度对不对，只能这里守。
        small_rel = rel[:-len('.webp')] + '-320.webp'
        small_abs = os.path.join(ROOT, small_rel.replace('/', os.sep))
        if not os.path.exists(small_abs):
            _small_missing.append('%s→%s' % (key, small_rel.rsplit('/', 1)[-1]))
        elif (meta.get('small') or {}).get('p') != small_rel:
            _small_bad.append('%s（账本 %s）' % (small_rel, (meta.get('small') or {}).get('p')))
        elif _webp_w(small_abs) != 320:
            _small_bad.append('%s（宽 %s）' % (small_rel, _webp_w(small_abs)))
    if _not_webp:
        problems.append('cover-db.js: %d 个封面直接引用了原图（不是 640 宽 WebP 变体）%s '
                        '→ 跑 python tools/cover_webp.py' % (len(_not_webp), '、'.join(_not_webp[:3])))
    if _no_meta:
        problems.append('cover-db.js: %d 个封面在 data/cover_webp.json 里查不到原图%s '
                        '→ 跑 python tools/cover_webp.py 补账本'
                        % (len(_no_meta), '、'.join(_no_meta[:3])))
    if _fat:
        problems.append('卡片封面单张超过 %dKB：%s → 检查 tools/cover_webp.py 的 TARGET_W/QUALITY'
                        % (COVER_MAX_BYTES // 1024, '、'.join(_fat[:3])))
    if _small_missing:
        problems.append('封面缺 320 小档 %d 张（如 %s）→ python tools/cover_webp.py'
                        '（1x 屏的 srcset 会选它，缺了就是 404）'
                        % (len(_small_missing), '、'.join(_small_missing[:3])))
    if _small_bad:
        problems.append('封面 320 小档宽度/账本对不上 %d 张（如 %s）→ python tools/cover_webp.py --force'
                        % (len(_small_bad), '、'.join(_small_bad[:3])))

    # 省封面分辨率：省卡与城市/景点卡同宽（2x 屏 632 设备像素），但省封面的
    # 图源是图搜结果，早年回来的一批是 400×265 缩略图，进站第一屏就能看出糊。
    # 2026-11-30 逐张核过 34 张：4 张只有 400px 上下（内蒙古/新疆/海南/西藏），
    # 另 8 张分辨率够但压着图库水印（"图查查""百家号/××""携程网"、摄影师签名）。
    # 12 张已按 data/prov_cover_override.json 换成本省城市/景点的自有照片（720~800 宽）。
    # 这里守住分辨率这一半：省封面宽度不得低于 640（水印只能靠人眼，故记在清单里）。
    _prov_small = []
    for key, rel in sorted(prov_cov.items()):
        p = os.path.join(ROOT, rel.replace('/', os.sep))
        if not os.path.exists(p):
            continue                    # 文件缺失上面已经报过
        _wh = img_w(p)
        if _wh and _wh[0] < 640:
            _prov_small.append('%s（%dpx）' % (key, _wh[0]))
    if _prov_small:
        problems.append('省封面偏小（<640px，2x 屏要放大）%d 张：%s → 写进 '
                        'data/prov_cover_override.json 并重跑 tools/build_covers.py'
                        % (len(_prov_small), '、'.join(_prov_small)))

    # 城市封面另外三条（省份封面是手工指定地标去图搜的，不适用）：
    #   ① 每座城市都要有封面 —— 漏一座就是一张光秃秃的渐变卡；
    #   ② 挂的必须是**本城**景点自己的照片。旧版按裸名取图（baike_img_local 一个
    #      名字只存一个路径），于是深圳的卡片挂成了 "TheWorld_UI.PNG"（世界之窗
    #      浏览器）、赣州挂的是北京明城墙、自贡挂的是延吉恐龙博物馆 —— 重名景点
    #      全国只留了一条路径，谁撞上谁错；
    #   ③ 宽度 ≥640：城市卡与景点卡同宽，2x 屏要 632 设备像素，400px 的早年
    #      图搜缩略图会被放大 1.6 倍。
    try:
        _cv_spots = json.load(io.open(os.path.join(ROOT, 'data', 'spots_uniq.json'),
                                      encoding='utf-8'))
        _cv_img = json.load(io.open(os.path.join(ROOT, 'data', 'img_db.json'),
                                    encoding='utf-8'))
        _cv_cnt = {}
        for _s in _cv_spots:
            _cv_cnt[_s['name']] = _cv_cnt.get(_s['name'], 0) + 1
        _own, _cities = {}, set()
        for _s in _cv_spots:
            _cp, _cc = _s.get('prov', ''), _s.get('city', '')
            if not _cp or not _cc:
                continue
            _ck = _cp + '|' + _cc
            _cities.add(_ck)
            _k = ('%s|%s|%s' % (_cp, _cc, _s['name'])) if _cv_cnt[_s['name']] > 1 else _s['name']
            _e = _cv_img.get(_k)
            if _e and _e.get('u'):
                _own.setdefault(_ck, set()).add(_e['u'])
        _no_cov = sorted(_cities - set(city_cov))
        if _no_cov:
            problems.append('cover-db.js: 城市缺少封面 %d 座（%s）→ python tools/build_covers.py'
                            % (len(_no_cov), '、'.join(_no_cov[:3])))
        _wrong, _thin = [], []
        for _k, _rel in city_cov.items():
            # 封面是 640 宽 WebP 变体，文件名是 md5 —— 必须回查账本里的原图地址，
            # 否则「是不是本城景点自己的照片」这条会因改名而恒假。
            if cover_src(_rel) not in _own.get(_k, set()):
                _wrong.append(_k)
                continue
            _wh = img_w(os.path.join(ROOT, _rel.replace('/', os.sep)))
            if _wh and _wh[0] < 640:
                _thin.append('%s（%dpx）' % (_k, _wh[0]))
        if _wrong:
            problems.append('cover-db.js: 城市封面不是本城景点自己的照片 %d 座（%s）'
                            '→ 别按裸名取图，走「省|市|名」分城键'
                            % (len(_wrong), '、'.join(_wrong[:3])))
        if _thin:
            problems.append('cover-db.js: 城市封面偏小（<640px）%d 座（%s）'
                            % (len(_thin), '、'.join(_thin[:3])))
    except Exception as e:
        problems.append('城市封面校验失败（%s）' % e)
else:
    problems.append('js/cover-db.js 不存在（跑 python tools/build_covers.py 生成）')

# 6) 首页统计是否与导出库一致
#    HOME_STATS 是构建期算好写死的常量（为了首屏不去拉 800KB 的库），
#    数据更新后忘了重跑就会一直显示旧数字 —— 这类"不报错但不对"最难发现，必须静态守。
def js_obj(path, name):
    s = io.open(path, encoding='utf-8').read()
    i = s.index(name)
    return json.loads(s[s.index('{', i):s.rindex('}') + 1])


try:
    hs_src = io.open(os.path.join(JS, 'home-stats.js'), encoding='utf-8').read()
    m = re.search(r'HOME_STATS\s*=\s*(\{[^}]*\})', hs_src)
    hs = json.loads(m.group(1)) if m else {}
    imgs = js_obj(os.path.join(JS, 'spot-images-db.js'), 'SPOT_IMAGES_DB')
    gal = js_obj(os.path.join(JS, 'spot-gallery-db.js'), 'SPOT_GALLERY_DB')
    desc = js_obj(os.path.join(JS, 'spot-desc-db.js'), 'SPOT_DESC_DB')
    # 简介库的键不是一景一键：重名景点用「省|市|名」分开存，所以"有简介的景点数"
    # 必须逐景点去查（与 build_home_stats.mjs 同口径），不能拿键数当景点数。
    spots_idx = json.load(io.open(os.path.join(ROOT, 'data', 'spots_uniq.json'), encoding='utf-8'))
    name_cnt = {}
    for s in spots_idx:
        name_cnt[s['name']] = name_cnt.get(s['name'], 0) + 1
    dup = {n for n, c in name_cnt.items() if c > 1}
    desc_covered = 0
    for s in spots_idx:
        key = '%s|%s|%s' % (s.get('prov', ''), s.get('city', ''), s['name']) if s['name'] in dup else s['name']
        if desc.get(key) or desc.get(s['name']):
            desc_covered += 1
    actual = {
        'photos': len(imgs),
        'exclusive': len([1 for v in imgs.values() if v[1] >= 3]),
        'gallery': len(gal),
        'desc': desc_covered,
    }
    for k, v in actual.items():
        if hs.get(k) != v:
            problems.append('home-stats.js: %s 过期（写死 %s，实际 %s）→ node tools/build_home_stats.mjs'
                            % (k, hs.get(k), v))
except Exception as e:
    problems.append('home-stats.js: 解析失败（%s）' % e)

# 7) 图片外链必须"打得开且不过大"
#    两个真实踩过的坑：
#    - wikimedia 域名国内不可达、bcebos 有防盗链 → 详情页图集就是空白格
#    - 360 CDN 直出 1.2MB 原图 → 一次详情页拉 3MB
#    这两类在浏览器里都"看着像加载中"，不报错，只能静态守。
try:
    dead, big = [], []
    for name, url in list(imgs.items()) + [(k, u) for k, vs in gal.items() for u in vs]:
        u = url[0] if isinstance(url, list) else url
        if not isinstance(u, str) or not u.startswith('http'):
            continue
        host = re.sub(r'^https?://([^/]+).*', r'\1', u).lower()
        if host.endswith('wikimedia.org') or host.endswith('bcebos.com'):
            dead.append('%s → %s' % (name, host))
        elif 'qhimgs' in host and '/dr/' not in u:
            big.append('%s → %s' % (name, u.split('/')[-1]))
    if dead:
        problems.append('图片引用了国内不可达域名 %d 处（%s）→ python tools/fix_remote_images.py'
                        % (len(dead), dead[0]))
    if big:
        problems.append('图片还是 CDN 原图未缩放 %d 处（%s）→ python tools/fix_remote_images.py'
                        % (len(big), big[0]))
except Exception as e:
    problems.append('图片外链校验失败（%s）' % e)

# 8) 拼音索引覆盖：新增景点若忘了重跑 build_pinyin_db.py，
#    拼音搜索会静默搜不到（中文搜索照样正常，所以很难发现）。
try:
    py_path = os.path.join(JS, 'pinyin-db.js')
    if not os.path.exists(py_path):
        problems.append('js/pinyin-db.js 不存在（跑 python tools/build_pinyin_db.py 生成）')
    else:
        py_src = io.open(py_path, encoding='utf-8').read()
        start = py_src.index('PINYIN_DB')   # 注释里也有花括号，必须从声明之后找
        py_db = json.loads(py_src[py_src.index('{', start):py_src.rindex('}') + 1])
        spot_names = {s['name'] for s in json.load(
            io.open(os.path.join(ROOT, 'data', 'spots_uniq.json'), encoding='utf-8'))}
        miss = sorted(n for n in spot_names if not py_db.get(n))
        if len(miss) > len(spot_names) * 0.02:
            problems.append('拼音索引缺 %d/%d 个景点（如 %s）→ python tools/build_pinyin_db.py'
                            % (len(miss), len(spot_names), '、'.join(miss[:3])))
except Exception as e:
    problems.append('拼音索引校验失败（%s）' % e)

# 9) 死导出：export 出去但全仓没有任何地方引用
#    这类代码不报错、不影响测试，只会一直烂在模块里，等有人以为它还在用。
#    2026-11-04 一次清查就抓到 7 个（findSpot / panoramaOpen / 4 个纹理函数…），
#    其中有 4 个在 3D 懒加载块里，是纯负担。这里守一道，避免以后又长回来。
#    只检查 `export const/function/class` 声明式导出；`export { x } from './y'`
#    这类再导出要看调用链，误报多，不纳入。
DEAD_EXPORT_SKIP = ('long-db-', 'spot-desc-shard-')   # 数据块：导出名是按 '<前缀>_' + i 拼出来的
# 图组/坐标/全景数据块 <prefix>-shard-<i>.js 同理（导出名由加载器按前缀 + 片号拼出）；
# 但加载器 gallery-shard.js / spot-shards.js 要照常查，
# 所以这里用「数字结尾」精确匹配，不能用前缀（前缀会把加载器一起放过）。
DEAD_EXPORT_SKIP_RE = re.compile(r'^(?:gallery|coords|panorama|spot-img)-shard-\d+\.js$')
try:
    consumers = {}
    for root, _dirs, files in os.walk(JS):
        for fn in files:
            if fn.endswith('.js'):
                p = os.path.join(root, fn)
                consumers[p] = io.open(p, encoding='utf-8').read()
    for fn in sorted(os.listdir(os.path.join(ROOT, 'tools'))):
        if fn.endswith('.mjs'):
            p = os.path.join(ROOT, 'tools', fn)
            consumers[p] = io.open(p, encoding='utf-8').read()
    consumers[HTML] = html

    for p, src in consumers.items():
        if not p.endswith('.js') or not p.startswith(JS):
            continue
        base = os.path.basename(p)
        if base.startswith(DEAD_EXPORT_SKIP) or DEAD_EXPORT_SKIP_RE.match(base):
            continue
        for m in re.finditer(r'export\s+(?:async\s+)?(?:const|let|var|function|class)\s+([A-Za-z0-9_$]+)',
                             src):
            name = m.group(1)
            pat = re.compile(r'\b' + re.escape(name) + r'\b')
            refs = 0
            for cp, csrc in consumers.items():
                for line in csrc.splitlines():
                    if cp == p and re.match(
                            r'\s*export\s+(?:async\s+)?(?:const|let|var|function|class)\s+'
                            + re.escape(name) + r'\b', line):
                        continue          # 定义行本身不算引用
                    refs += len(pat.findall(line))
            if refs == 0:
                problems.append('%s: 导出 %s 全仓无人引用（死导出，可删）' % (base, name))
except Exception as e:
    problems.append('死导出校验失败（%s）' % e)

# 10) 坐标库：结构、来源、国境范围
#     小地图拿到的坐标一旦出了国境，用户看到的就是"景点在哈萨克斯坦"。
#     Photon 是 OSM 数据，同名地点遍布全球（「龙泉寺」「南山」都有境外条目），
#     抓取时做了省份校验，这里再守一道数据出口。
COORD_SOURCES = {'wiki', 'wikidata', 'osm', 'osm-fix', 'osm-nb', 'wiki-nb'}
try:
    cd_src = io.open(os.path.join(JS, 'coords-db.js'), encoding='utf-8').read()
    cd_head = cd_src.index('export const COORD_DB')
    coord_db = json.loads(cd_src[cd_src.index('{', cd_head):cd_src.rindex('}') + 1])
    spots_all = json.load(io.open(os.path.join(ROOT, 'data', 'spots_uniq.json'), encoding='utf-8'))
    dup_names = {n for n in {s['name'] for s in spots_all}
                 if sum(1 for s in spots_all if s['name'] == n) > 1}
    bad_struct, bad_range, bad_src, bare_dup = [], [], [], []
    for k, v in coord_db.items():
        if not (isinstance(v, list) and len(v) >= 3):
            bad_struct.append(k)
            continue
        lng, lat, src = v[0], v[1], v[2]
        if not (isinstance(lng, (int, float)) and isinstance(lat, (int, float))
                and -180 <= lng <= 180 and -90 <= lat <= 90):
            bad_struct.append(k)
        elif not (73 <= lng <= 136 and 3 <= lat <= 54):
            bad_range.append('%s(%.2f,%.2f)' % (k, lng, lat))
        if src not in COORD_SOURCES:
            bad_src.append('%s=%s' % (k, src))
        if '|' not in k and k in dup_names:
            bare_dup.append(k)
    if bad_struct:
        problems.append('坐标库结构异常 %d 条（如 %s）' % (len(bad_struct), '、'.join(bad_struct[:3])))
    if bad_range:
        problems.append('坐标落在国境之外的 %d 条（如 %s）' % (len(bad_range), '、'.join(bad_range[:3])))
    if bad_src:
        problems.append('坐标来源标记不认识 %d 条（如 %s）' % (len(bad_src), '、'.join(bad_src[:3])))
    if bare_dup:
        problems.append('重名景点仍用裸名键 %d 个（如 %s）→ python tools/fetch_coords.py'
                        % (len(bare_dup), '、'.join(bare_dup[:3])))
except Exception as e:
    problems.append('坐标库校验失败（%s）' % e)

# 11) 简介库：挂上来的这条正文必须真在讲这处景点
#     泛名景点的词条标题完全对得上，正文却是别处的（「长岛」是纽约长岛、
#     「铁塔」是济宁崇觉寺铁塔、「天河山」是加拿大一位政治人物）。
#     页面上就是「山东烟台的景点，简介在讲美国长岛」，比没有简介更糟。
#     后来发现还有两类「真空通过」地域校验的：站点模板文字（「百度百科是一部…」）
#     和同名别类事物（鸽子窝是高粱变种、《月河》是歌曲、灵山县在广西）。
#     判定规则见 tools/place_guard.py 的 desc_reject，抓取管线用的是同一份。
try:
    sys.path.insert(0, os.path.join(ROOT, 'tools'))
    from place_guard import desc_reject                     # noqa: E402
    sd_src = io.open(os.path.join(JS, 'spot-desc-db.js'), encoding='utf-8').read()
    sd_head = sd_src.index('export const SPOT_DESC_DB')
    desc_db = json.loads(sd_src[sd_src.index('{', sd_head):sd_src.rindex('}') + 1])
    sd_spots = json.load(io.open(os.path.join(ROOT, 'data', 'spots_uniq.json'),
                                 encoding='utf-8'))
    # 别名表（人工核定的正式词条名）：按别名搜到的词条正文里出现「电影/有限公司」
    # 或「景点名+镇/区」是正常的（长影世纪城、国安第一城…），不再套同名误命中规则；
    # 前提是库里这条的词条名确实就是别名表里那个，随便挂一条正文照样会被拦。
    _sd_raw = json.load(io.open(os.path.join(ROOT, 'data', 'desc_db.json'),
                                encoding='utf-8'))
    _sd_alias = (json.load(io.open(os.path.join(ROOT, 'data', 'spot_alias.json'),
                                   encoding='utf-8')).get('items') or {})
    cnt = {}
    for s in sd_spots:
        cnt[s['name']] = cnt.get(s['name'], 0) + 1
    misplaced = []
    for s in sd_spots:
        key = ('%s|%s|%s' % (s['prov'], s['city'], s['name'])) \
            if cnt[s['name']] > 1 else s['name']
        txt = desc_db.get(key)
        if not txt:
            continue
        _ent = _sd_raw.get(key)
        _title = _ent[1] if isinstance(_ent, list) and len(_ent) > 1 else ''
        _al = _sd_alias.get('%s|%s|%s' % (s['prov'], s['city'], s['name'])) \
            or _sd_alias.get(s['name'])
        why = desc_reject(txt, s.get('city', ''), s.get('prov', ''), name=s['name'],
                          alias=bool(_al and _title == _al))
        if why:
            misplaced.append('%s %s/%s（%s）' % (s['name'], s['prov'], s['city'], why))
    if misplaced:
        problems.append('简介讲的不是这处景点 %d 条（如 %s）→ 见 tools/place_guard.py 的 desc_reject'
                        % (len(misplaced), '；'.join(misplaced[:2])))
    blocked = json.load(io.open(os.path.join(ROOT, 'data', 'desc_block.json'),
                                encoding='utf-8'))
    leaked = [k for k in blocked if k in desc_db]
    if leaked:
        problems.append('已拉黑的景点简介又出现在库里 %d 个（如 %s）'
                        % (len(leaked), '、'.join(leaked[:3])))
except Exception as e:
    problems.append('简介库校验失败（%s）' % e)

# 12) 图片库：重名景点不得共用一张主图
#     图片库长期按裸名做键，46 个重名景点（101 处）共用一张照片：
#     杭州西湖的荷花挂到了惠州西湖、绍兴东湖的石壁挂到了武汉东湖。
#     现在按「省|市|名」分城存，裸名键必须彻底消失 —— 留着就会被没抓到本地照的
#     那一处回落命中，等于又串回去。抓不到的分城键宁可空着显示占位图。
try:
    si_src = io.open(os.path.join(JS, 'spot-images-db.js'), encoding='utf-8').read()
    si_head = si_src.index('export const SPOT_IMAGES_DB')
    img_db = json.loads(si_src[si_src.index('{', si_head):si_src.rindex('}') + 1])
    img_spots = json.load(io.open(os.path.join(ROOT, 'data', 'spots_uniq.json'),
                                  encoding='utf-8'))
    img_cnt = {}
    for s in img_spots:
        img_cnt[s['name']] = img_cnt.get(s['name'], 0) + 1
    img_dup = {n for n, c in img_cnt.items() if c > 1}
    leaked_bare = sorted(n for n in img_dup if n in img_db)
    if leaked_bare:
        problems.append('重名景点仍挂着裸名主图 %d 个（如 %s）'
                        % (len(leaked_bare), '、'.join(leaked_bare[:3])))
    # 同一名字的不同城市，主图不能是同一个文件
    by_img = {}
    for s in img_spots:
        if img_cnt[s['name']] <= 1:
            continue
        e = img_db.get('%s|%s|%s' % (s['prov'], s['city'], s['name']))
        if e:
            by_img.setdefault(s['name'], []).append((s['city'], e[0]))
    same = []
    for n, rows in by_img.items():
        us = [u for _, u in rows]
        if len(set(us)) != len(us):
            same.append('%s（%s）' % (n, '、'.join(c for c, _ in rows)))
    if same:
        problems.append('同名景点共用同一张主图 %d 个（如 %s）'
                        % (len(same), '；'.join(same[:2])))
except Exception as e:
    problems.append('图片库校验失败（%s）' % e)

# 13) 图组：3 格图集里不该出现重复照片
#     详情页把「主图 + 图组 2 张」拼成 3 格，主图混进图组或图组内部重复，
#     用户看到的就是同一张照片占两格。补图组的脚本按文件名去重，
#     这里守数据出口，防止有人手工往 img_db 里塞。
try:
    gl_src = io.open(os.path.join(JS, 'spot-gallery-db.js'), encoding='utf-8').read()
    gl_head = gl_src.index('export const SPOT_GALLERY_DB')
    gal_db = json.loads(gl_src[gl_src.index('{', gl_head):gl_src.rindex('}') + 1])

    def base_name(u):
        return (u or '').rstrip('/').split('/')[-1].split('?')[0]

    dup_in = [k for k, v in gal_db.items()
              if len({base_name(u) for u in v}) != len(v)]
    main_in = [k for k, v in gal_db.items()
               if k in img_db and base_name(img_db[k][0]) in {base_name(u) for u in v}]
    if dup_in:
        problems.append('图组内部有重复照片 %d 处（如 %s）'
                        % (len(dup_in), '、'.join(dup_in[:3])))
    if main_in:
        problems.append('图组里混进了主图那张 %d 处（如 %s）'
                        % (len(main_in), '、'.join(main_in[:3])))
except Exception as e:
    problems.append('图组校验失败（%s）' % e)

# 14) 长介绍：详情页「历史沿革」整段不得讲别的城市，且重名景点必须分城存
#     短简介从 11-07 起就有上面的闸门，长介绍一直没人管：抓下来直接入库，
#     于是青岛「金沙滩」配的是山西朔州金沙滩镇的镇史、嘉兴「南湖」配的是
#     唐山南湖公园的修复史。这类错误不报错、不 404，只能靠扫。
#     11-11 补了地域闸门，但库里仍是「裸名」做键：46 组重名景点共用一条正文，
#     惠州西湖照样挂杭州那条。所以现在还要校验键本身——
#       · 重名景点（跨市同名）不许再有裸名键，必须是「省|市|名」
#       · 分城键必须能对上列表里真实存在的那一处
#     11-24 又补一类：**同名异地清单页**（「万佛山 (东安)…万佛山 (凤冈)…」）。
#     它没有「可以指」这种关键词，老的消歧义判据抓不到，于是遂宁灵泉寺的
#     历史沿革成了鄂州/汕头/柳州五座同名寺庙的清单。判据见 common.is_list_page()，
#     人工只能拉长介绍的记在 data/long_block.json（短简介仍保留）。
#     校验的是导出的 js/long-db-*.js（用户实际拿到的），data 改了忘导出会在这里露馅。
try:
    from place_guard import long_block_reason, long_reject   # noqa: E402
    long_all = {}
    for _f in sorted(os.listdir(JS)):
        if not (_f.startswith('long-db-') and _f.endswith('.js')):
            continue
        _src = io.open(os.path.join(JS, _f), encoding='utf-8').read()
        _head = _src.index('export const LONG_DESC_DB_')
        long_all.update(json.loads(_src[_src.index('{', _head):_src.rindex('}') + 1]))
    if not long_all:
        problems.append('js/long-db-*.js 读不出长介绍（跑 python tools/fetch_long_desc.py --export-only 重新导出）')
    else:
        _places = {}
        for _s in json.load(io.open(os.path.join(ROOT, 'data', 'spots_uniq.json'),
                                    encoding='utf-8')):
            _places.setdefault(_s['name'], []).append((_s.get('prov', ''),
                                                       _s.get('city', '')))
        _ok = json.load(io.open(os.path.join(ROOT, 'data', 'long_ok.json'),
                                encoding='utf-8'))
        _blk = json.load(io.open(os.path.join(ROOT, 'data', 'desc_block.json'),
                                 encoding='utf-8'))
        _lblk = json.load(io.open(os.path.join(ROOT, 'data', 'long_block.json'),
                                  encoding='utf-8'))
        _bad, _leak, _ghost, _stale = [], [], [], []
        for _k, _t in long_all.items():
            _parts = _k.split('|')
            if len(_parts) == 3:
                _prov, _city, _name = _parts
                _own = [(_prov, _city)]
                if (_prov, _city) not in _places.get(_name, []):
                    _ghost.append(_k)
                    continue
            else:
                _name = _k
                _own = _places.get(_name, [])
                if len({c for _p, c in _own}) > 1:
                    _leak.append(_k)
                    continue
            _why = long_reject(_t, _own, ok=_name in _ok, blocked=_name in _blk,
                               name=_name, long_block=long_block_reason(_lblk, _k))
            if _why:
                _bad.append('%s（%s）' % (_k, _why))

        # 人工拉黑账本不能「拉了还在」：说明清洗没跑，或名字写错了。
        _blocked_left = [k for k in long_all if long_block_reason(_lblk, k)]
        if _blocked_left:
            _stale = _blocked_left
        if _stale:
            problems.append('已人工拉黑的长介绍仍在库里 %d 条（如 %s）→ python tools/clean_long_desc.py'
                            % (len(_stale), '、'.join(_stale[:3])))
        if _leak:
            problems.append('长介绍仍是裸名键的重名景点 %d 处（如 %s）→ python tools/rekey_long_desc.py --apply'
                            % (len(_leak), '、'.join(_leak[:3])))
        if _ghost:
            problems.append('长介绍挂着列表里没有的「省|市|名」%d 处（如 %s）'
                            % (len(_ghost), '、'.join(_ghost[:3])))
        if _bad:
            problems.append('长介绍讲的是别处 %d 条（如 %s）→ python tools/clean_long_desc.py'
                            % (len(_bad), '；'.join(_bad[:2])))
except Exception as e:
    problems.append('长介绍校验失败（%s）' % e)

# 15) 简介库：重名景点不许留裸名键，三键必须对得上真实的那一处
#     前端的 pickSpotDesc 是 `read(key) || read(name)` —— 分城键没有就退到裸名。
#     只要库里存在一条裸名键，没抓到本地词条的那一处就会把这唯一一条当自己的，
#     11-04 清掉的「惠州西湖讲杭州」就是这样长回来的。工具（fill_missing_desc）
#     以前也按裸名判断+写入，等于每次补抓都往这个坑里填土。
try:
    sd_keys = set(desc_db.keys())          # 上面第 11 项已经读进内存
    sd_dup = {n for n, c in cnt.items() if c > 1}
    sd_places = {}
    for _s in sd_spots:
        sd_places.setdefault(_s['name'], set()).add((_s['prov'], _s['city']))
    sd_bare = sorted(k for k in sd_keys if '|' not in k and k in sd_dup)
    sd_ghost = []
    for k in sd_keys:
        p = k.split('|')
        if len(p) == 3 and (p[0], p[1]) not in sd_places.get(p[2], ()):
            sd_ghost.append(k)
    if sd_bare:
        problems.append('简介库重名景点还留着裸名键 %d 个（如 %s）—— 前端会把它发给所有同名景点'
                        % (len(sd_bare), '、'.join(sd_bare[:3])))
    if sd_ghost:
        problems.append('简介库挂着列表里没有的「省|市|名」%d 处（如 %s）'
                        % (len(sd_ghost), '、'.join(sd_ghost[:3])))
except Exception as e:
    problems.append('简介库键规则校验失败（%s）' % e)

# 16) 简介分片：派生文件必须和源库逐条一致
#     前端列表层与详情页只下「当前省」那一片（一省一片：北京 12KB、江苏 33KB、
#     最大四川 40KB），搜索才拉整库。粒度退回「8 个平衡桶」时北京也要下 85KB，
#     所以这里同时守：每省独占一个片号（不许两个省共用）、单片不超过 56KB
#     （一省一片粒度的退化线是 85KB；最大省广东补完简介后约 49KB，离 85KB 仍远）。
#     分片是 js/spot-desc-db.js 的派生缓存：抓取管线更新了源库却忘了重新分片，
#     页面就会继续显示旧简介，而且只在部分省份看得出来 —— 最难查的一类问题。
#     这条校验把「忘了跑工具」变成硬失败。分片规则见 tools/shard_desc.py。
try:
    sys.path.insert(0, os.path.join(ROOT, 'tools'))
    import shard_desc                                   # noqa: E402
    sd_files, sd_buckets, sd_map, sd_sizes, sd_total = shard_desc.plan()
    sd_drift = []
    for _p, _text in sd_files.items():
        _cur = io.open(_p, encoding='utf-8').read() if os.path.exists(_p) else ''
        if _cur != _text:
            sd_drift.append(os.path.basename(_p))
    if sd_drift:
        problems.append('简介分片与源库不一致 %d 个（%s）→ python tools/shard_desc.py'
                        % (len(sd_drift), '、'.join(sd_drift[:3])))
    _spots = json.load(io.open(os.path.join(ROOT, 'data', 'spots_uniq.json'),
                              encoding='utf-8'))
    _cnt = {}
    for _s in _spots:
        _cnt[_s['name']] = _cnt.get(_s['name'], 0) + 1
    _prov_by_name = {_s['name']: _s['prov'] for _s in _spots if _cnt[_s['name']] == 1}
    # 前端只信 spot-desc-shard-map.js 这张表：表里把某省指到别的片，
    # 那一省就会「请求成功但一条简介都没有」，页面看着正常、内容静默缺失。
    # 所以拿**盘上的映射表**回头核每个分片里的每条键，而不是核刚算出来的那份。
    _map_src = io.open(os.path.join(JS, 'spot-desc-shard-map.js'), encoding='utf-8').read()
    _map_at = _map_src.index('DESC_SHARD_OF')
    _disk_map = json.loads(_map_src[_map_src.index('{', _map_at):_map_src.rindex('}') + 1])
    _wrong = []
    for _i, _b in enumerate(sd_buckets):
        for _k in _b:
            _prov = _k.split('|')[0] if '|' in _k else _prov_by_name.get(_k)
            if _disk_map.get(_prov) != _i:
                _wrong.append('%s（%s→片%s，实际在片%d）'
                              % (_k, _prov, _disk_map.get(_prov), _i))
    if _wrong:
        problems.append('简介分片与映射表对不上 %d 条（如 %s）→ python tools/shard_desc.py'
                        % (len(_wrong), '；'.join(_wrong[:2])))
    _empty = [i for i, b in enumerate(sd_buckets) if not b]
    if _empty:
        problems.append('简介分片有空片 %s（前端会白拉一趟）' % _empty)
    # 一省一片：两个省共用一个片号 = 某一省还是得为别省的内容买单
    _shared = [p for p in set(_disk_map.values())
               if list(_disk_map.values()).count(p) > 1]
    if _shared:
        problems.append('简介分片有 %d 个片号被多个省份共用（应一省一片）' % len(_shared))
    _big = []
    for _path, _text in sd_files.items():
        if _path == os.path.join(JS, 'spot-desc-shard-map.js'):
            continue
        _kb = len(_text.encode('utf-8'))
        if _kb > 56 * 1024:
            _big.append('%s=%dKB' % (os.path.basename(_path), _kb // 1024))
    if _big:
        problems.append('简介单片超过 56KB（粒度退化了）：%s' % '、'.join(_big[:3]))
    _lost = sd_total - sum(len(b) for b in sd_buckets)
    if _lost:
        problems.append('简介分片丢了 %d 条（源库 %d 条，分片合计 %d 条）'
                        % (_lost, sd_total, sum(len(b) for b in sd_buckets)))
except Exception as e:
    problems.append('简介分片校验失败（%s）' % e)

# 17) 景点归属：一处景观只能挂在它的行政归属城市
#     目录里的景点是手写的，同一处景观很容易被顺手抄到相邻的旅游集散城市：
#     清远抄了韶关的丹霞山、银川抄了石嘴山的沙湖、三亚抄了保亭的呀诺达、
#     伊犁抄了博州的赛里木湖、齐齐哈尔抄了白城的嫩江湾。列表页看不出来，
#     点进详情才发现简介里写着「位于石嘴山市平罗县」——比缺一条景点难查得多。
#     这类错只能靠人判定，所以裁定结果落在 data/spot_city_owners.json，
#     清单里的名字每多挂一座城市就报错。泛名（凤凰山/莲花山/南湖）不在清单内。
try:
    _guard = json.load(io.open(os.path.join(ROOT, 'data', 'spot_city_owners.json'),
                               encoding='utf-8'))['owners']
    _all_spots = json.load(io.open(os.path.join(ROOT, 'data', 'spots_uniq.json'),
                                   encoding='utf-8'))
    _at = {}
    for _s in _all_spots:
        _at.setdefault(_s['name'], set()).add('%s|%s' % (_s['prov'], _s['city']))
    _bad_own, _stale = [], []
    for _n, _v in _guard.items():
        _have = _at.get(_n)
        if not _have:
            _stale.append(_n)          # 改名/删景点后守卫还在，等于没守
            continue
        _want = set(_v['cities'])
        if _have != _want:
            _bad_own.append('%s（应只在 %s，实际 %s）'
                            % (_n, '、'.join(sorted(_want)), '、'.join(sorted(_have))))
    if _stale:
        problems.append('景点归属清单里的名字在景点列表里找不到 %d 个（%s）→ 数据/改名后同步 '
                        'data/spot_city_owners.json' % (len(_stale), '、'.join(_stale[:3])))
    if _bad_own:
        problems.append('景点挂错城市 %d 处（%s）→ 列表里挪走，内容库也要清掉那座城市的键'
                        % (len(_bad_own), '；'.join(_bad_own[:3])))
except Exception as e:
    problems.append('景点归属校验失败（%s）' % e)

# 18) 图组：data/img_db.json 里补上的图必须已经导出到前端库
#     补图（tools/fill_gallery_extra.py）只写数据层，导出要另外跑
#     tools/export_db.py。忘了这一步的话，数据看着补好了，用户点开详情
#     还是两格占位图 —— 不报错、测试也全绿，只能靠这道闸发现。
#     只校验"已经导出的键"：重名裸名键等被导出层有意丢弃的条目不算。
try:
    _img_db = json.load(io.open(os.path.join(ROOT, 'data', 'img_db.json'), encoding='utf-8'))
    _not_exported = []
    for _k, _v in _img_db.items():
        if _k not in gal:
            continue
        _have = {u.rsplit('/', 1)[-1] for u in gal[_k]}
        for _u in (_v.get('extra') or []):
            _b = _u.rsplit('/', 1)[-1]
            if _b not in _have:
                _not_exported.append('%s → %s' % (_k, _b))
    if _not_exported:
        problems.append('图组有 %d 张图只在 data/img_db.json 里、没导出到前端（如 %s）'
                        '→ python tools/export_db.py'
                        % (len(_not_exported), _not_exported[0]))
except Exception as e:
    problems.append('图组导出校验失败（%s）' % e)

# 19) 全景库：键规则与简介 / 长介绍 / 坐标同一套「省|市|名」
#     前端 pickBySpotKey 是 `read(key) || read(name)`：库里只要还留一条裸名键，
#     没有分城键的那一处就会把它当成自己的图 —— 惠州西湖详情页放的其实是杭州
#     地铁 1 号线站厅的全景（Line 1 concourse ... West Lake Cultural Square Station）。
#     抓取脚本（fetch_panorama）以前按裸名判断+写入，等于每跑一次就把这坑填回去，
#     所以这条闸同时守住数据与管线。
#     另外库里还有一批键根本不在景点列表里（桂林/重庆/兰州这些城市天际线），
#     前端永远取不到，白占一个按需加载的模块。
try:
    pano_data = json.load(io.open(os.path.join(ROOT, 'data', 'panorama_db.json'),
                                  encoding='utf-8'))
    pano_js = js_obj(os.path.join(JS, 'panorama-db.js'), 'PANORAMA_DB')
    pano_names = {s['name'] for s in spots_idx}
    pano_places = {}
    for _s in spots_idx:
        pano_places.setdefault(_s['name'], set()).add((_s['prov'], _s['city']))
    pano_bare, pano_ghost = [], []
    for _k in pano_data:
        _p = _k.split('|')
        if len(_p) == 3:
            if (_p[0], _p[1]) not in pano_places.get(_p[2], ()):
                pano_ghost.append(_k)
        elif _k in dup:
            pano_bare.append(_k)
        elif _k not in pano_names:
            pano_ghost.append(_k)
    if pano_bare:
        problems.append('全景库重名景点还留着裸名键 %d 个（%s）—— 同一张图会发给所有同名景点'
                        '→ python tools/fetch_panorama.py --export-only'
                        % (len(pano_bare), '、'.join(pano_bare[:3])))
    if pano_ghost:
        problems.append('全景库挂着景点列表里没有的键 %d 个（%s）—— 前端永远取不到'
                        % (len(pano_ghost), '、'.join(pano_ghost[:3])))
    if pano_js != pano_data:
        problems.append('全景库 js（%d 条）与 data（%d 条）不一致'
                        '→ python tools/fetch_panorama.py --export-only'
                        % (len(pano_js), len(pano_data)))
except Exception as e:
    problems.append('全景库键规则校验失败（%s）' % e)

# 20) 3D 引擎（three）必须自托管：importmap 指向本地文件且依赖闭合
#     以前 importmap 直接指向 cdn.jsdelivr.net。国内网络下这条链路经常整段超时，
#     于是「打开 3D 漫游」只剩一句加载失败，连报错都看不懂；连 GitHub Pages 上
#     的线上站点也一样挂。现在 three 与三个 addon 原样拷进 js/vendor/three/，
#     这里校验：importmap 不许再出现外域地址、映射到的文件真的存在、
#     addon 的相对依赖都能落地（少拷一个文件只有运行时才炸）。
try:
    im = re.search(r'<script type="importmap">\s*(\{.*?\})\s*</script>', html, re.S)
    if not im:
        problems.append('index.html 找不到 importmap —— 3D 与全景的裸包名都没法解析')
    else:
        imap = json.loads(im.group(1)).get('imports', {})
        for _name, _target in imap.items():
            if re.match(r'^(https?:)?//', _target):
                problems.append('importmap 里 %s 还指向外域 %s —— 断网/被墙时 3D 全废'
                                '→ 放到 js/vendor/three/ 下'
                                % (_name, _target[:40]))
                continue
            _p = os.path.normpath(os.path.join(ROOT, _target))
            if not os.path.exists(_p):
                problems.append('importmap 里 %s → %s 文件不存在（3D 会静默加载失败）'
                                % (_name, _target))
        # addon 的相对依赖闭合性：addon 之间互相 import，漏拷一个就整条链断
        _addon_root = os.path.join(ROOT, 'js', 'vendor', 'three', 'addons')
        if os.path.isdir(_addon_root):
            for _root, _dirs, _files in os.walk(_addon_root):
                for _f in _files:
                    if not _f.endswith('.js'):
                        continue
                    _fp = os.path.join(_root, _f)
                    _src = io.open(_fp, encoding='utf-8').read()
                    for _m in re.finditer(r"""from\s*['"](\.{1,2}/[^'"]+)['"]""", _src):
                        _dep = os.path.normpath(os.path.join(_root, _m.group(1)))
                        if not os.path.exists(_dep):
                            problems.append('three addon %s 依赖的 %s 没拷进来'
                                            % (_f, _m.group(1)))
except Exception as e:
    problems.append('importmap / three 自托管校验失败（%s）' % e)

# 21) 长介绍分片：派生文件必须与源库逐条一致，且映射表指得对
#     长介绍库 11-11 起按「首字取模」分 8 片，单片 213~411KB（gzip 68~155KB）：
#     打开一处景点要把八分之一全国的长文拖下来（大理洱海实测 336KB）。
#     11-23 改成一省一片（最大 136KB），仍然大一个量级：江苏 96KB 只为看
#     南京中山陵那几百字。现在一市一片（tools/shard_long.py），单片 188B~30KB。
#     分片是 data/long_db.json 的派生缓存，抓取管线更新了源库却忘了重跑分片工具，
#     详情页就会显示旧正文 —— 只在部分城市看得出来，最难查。这条把「忘了跑工具」
#     变成硬失败。
try:
    sys.path.insert(0, os.path.join(ROOT, 'tools'))
    import shard_long                                    # noqa: E402
    lg_files, lg_buckets, lg_map, lg_cities, lg_total = shard_long.plan()
    lg_drift = []
    for _p, _text in lg_files.items():
        _cur = io.open(_p, encoding='utf-8').read() if os.path.exists(_p) else ''
        if _cur != _text:
            lg_drift.append(os.path.basename(_p))
    if lg_drift:
        problems.append('长介绍分片与源库不一致 %d 个（%s）→ python tools/shard_long.py'
                        % (len(lg_drift), '、'.join(lg_drift[:3])))
    if lg_total != sum(len(b) for b in lg_buckets):
        problems.append('长介绍分片丢了 %d 条（源库 %d 条，分片合计 %d 条）'
                        % (lg_total - sum(len(b) for b in lg_buckets), lg_total,
                           sum(len(b) for b in lg_buckets)))
    # 前端只信 js/long-shard-map.js 这张表：把某市指到别的片，那一市的历史沿革
    # 就会「请求成功但一条都没有」，页面看着正常、内容静默缺失。
    # 所以拿**盘上的映射表**回头核每片里的每条键，而不是核刚算出来的那份。
    _lg_map_src = io.open(os.path.join(JS, 'long-shard-map.js'), encoding='utf-8').read()
    _lg_at = _lg_map_src.index('LONG_SHARD_OF')
    _lg_disk = json.loads(_lg_map_src[_lg_map_src.index('{', _lg_at):_lg_map_src.rindex('}') + 1])
    _lg_spots = json.load(io.open(os.path.join(ROOT, 'data', 'spots_uniq.json'),
                                  encoding='utf-8'))
    _lg_cnt = {}
    for _s in _lg_spots:
        _lg_cnt[_s['name']] = _lg_cnt.get(_s['name'], 0) + 1
    _lg_city_by_name = {_s['name']: _s['prov'] + '|' + _s['city']
                        for _s in _lg_spots if _lg_cnt[_s['name']] == 1}
    _lg_wrong = []
    for _i, _b in enumerate(lg_buckets):
        for _k in _b:
            _city = '|'.join(_k.split('|')[:2]) if _k.count('|') >= 2 \
                else _lg_city_by_name.get(_k)
            if _lg_disk.get(_city) != _i:
                _lg_wrong.append('%s（%s→片%s，实际在片%d）'
                                 % (_k, _city, _lg_disk.get(_city), _i))
    if _lg_wrong:
        problems.append('长介绍分片与映射表对不上 %d 条（如 %s）→ python tools/shard_long.py'
                        % (len(_lg_wrong), '；'.join(_lg_wrong[:2])))
    # 映射表里的每个键必须是「省|市」，且市名要与景点表对得上：键写成裸名或
    # 省名（旧规则残留）时前端按「省|市」永远查不到，整市正文静默消失。
    _lg_known = {(s['prov'], s['city']) for s in _lg_spots}
    _lg_bad_key = [k for k in _lg_disk if k.count('|') != 1 or
                   tuple(k.split('|')) not in _lg_known]
    if _lg_bad_key:
        problems.append('long-shard-map.js 里有 %d 个不是「省|市」的键（如 %s）'
                        '→ python tools/shard_long.py'
                        % (len(_lg_bad_key), '、'.join(_lg_bad_key[:2])))
    # 单片体积：一市一片后最大 30KB。回到「一省一片」时江苏 96KB 会重新出现，
    # 那是这一轮要根治的问题，用数值守住。
    _lg_big = []
    for _i in range(len(lg_buckets)):
        _p = shard_long.shard_path(_i)
        if os.path.exists(_p) and os.path.getsize(_p) > shard_long.SHARD_MAX_KB * 1024:
            _lg_big.append('%s %dKB' % (lg_cities[_i], os.path.getsize(_p) // 1024))
    if _lg_big:
        problems.append('长介绍单片超过 %dKB（%s）—— 分片规则又合并回去了'
                        % (shard_long.SHARD_MAX_KB, '、'.join(_lg_big[:3])))
except Exception as e:
    problems.append('长介绍分片校验失败（%s）' % e)

# 22) 表单控件的可读名字
#     最隐蔽的一类是「只有 placeholder 的输入框」：一填字名字就没了，读屏只剩「编辑框」；
#     <label> 不写 for= 也是同一个结果（可见标签在，语义上却没关联）。
#     E2E 只能覆盖它点到的那几个 id，这里静态守住 index.html 里的全部控件，
#     免得以后新加一个输入框又退回「无名字」。
try:
    _labelled = set(re.findall(r'<label[^>]*\bfor="([^"]+)"', html))
    _unnamed = []
    for _m in re.finditer(r'<(input|textarea|select)\b([^>]*)>', html):
        _tag, _attrs = _m.group(1), _m.group(2)
        _typ = (re.search(r'\btype="([^"]+)"', _attrs) or [None, 'text'])[1]
        if _typ in ('hidden', 'file'):
            continue          # 隐藏控件与文件选择框由按钮代劳，不参与命名
        if re.search(r'\baria-label="[^"]+"', _attrs) or 'aria-labelledby=' in _attrs:
            continue
        _id = re.search(r'\bid="([^"]+)"', _attrs)
        if _id and _id.group(1) in _labelled:
            continue
        _unnamed.append('<%s%s>' % (_tag, (' #' + _id.group(1)) if _id else ''))
    if _unnamed:
        problems.append('表单控件没有可读名字 %d 个（%s）—— 补 aria-label 或 label for='
                        % (len(_unnamed), '、'.join(_unnamed[:4])))
except Exception as e:
    problems.append('表单控件命名校验失败（%s）' % e)

# 23) 主图分辨率：卡片要 632 设备像素，别拿 400px 的图糊上去
#     卡片与详情封面在 2x 屏上渲染宽 316 CSS px（e2e 实测），需要 632 设备像素。
#     早期管线用的是 360 图搜缩略图（多为 400×266），在手机上被放大 1.6 倍。
#     2026-11-24 按百科原图重制了 205 张（400 → 800 宽），剩下 93 张确实没有
#     更大的源（百科原图本身只有 500–600 宽，或词条属别处不能采信），
#     逐条记在 data/img_small_ok.json 里并写明原因。
#     双向守：新出现的偏小主图必须记账；账上的条目变大了也要销账，不留僵尸。
try:
    _sm_ok = json.load(io.open(os.path.join(ROOT, 'data', 'img_small_ok.json'), encoding='utf-8'))
    _sm_db = js_obj(os.path.join(JS, 'spot-images-db.js'), 'SPOT_IMAGES_DB')
    _sm_src = json.load(io.open(os.path.join(ROOT, 'data', 'img_db.json'), encoding='utf-8'))
    _sm_spots = json.load(io.open(os.path.join(ROOT, 'data', 'spots_uniq.json'), encoding='utf-8'))
    _sm_cnt = {}
    for _s in _sm_spots:
        _sm_cnt[_s['name']] = _sm_cnt.get(_s['name'], 0) + 1
    _sm_small, _sm_stale = [], []
    for _s in _sm_spots:
        _k = ('%s|%s|%s' % (_s['prov'], _s['city'], _s['name'])) \
            if _sm_cnt[_s['name']] > 1 else _s['name']
        _e = _sm_db.get(_k) or _sm_db.get(_s['name'])
        if not _e:
            continue                     # 没主图是另一回事（图库缺项），这里只管分辨率
        _p = (_sm_src.get(_k) or _sm_src.get(_s['name']) or {}).get('u') or ''
        if not _p or not os.path.exists(os.path.join(ROOT, _p)):
            continue
        _wh = img_w(os.path.join(ROOT, _p))
        if not _wh:
            continue
        if _wh[0] < 480 and _k not in _sm_ok:
            _sm_small.append('%s（%dpx）' % (_k, _wh[0]))
        elif _wh[0] >= 480 and _k in _sm_ok:
            _sm_stale.append(_k)
    if _sm_small:
        problems.append('主图偏小（<480px，2x 屏会放大 1.6 倍）%d 张（%s）'
                        '→ python tools/upgrade_small_images.py；确实无大图的写进 data/img_small_ok.json'
                        % (len(_sm_small), '、'.join(_sm_small[:3])))
    if _sm_stale:
        problems.append('img_small_ok.json 里有 %d 条已经不小了，白名单要销账（%s）'
                        % (len(_sm_stale), '、'.join(_sm_stale[:3])))
except Exception as e:
    problems.append('主图分辨率校验失败（%s）' % e)

# 24) 图组分片：详情页只拉本省那一片，别再整库 292KB
#     以前打开任意景点都要下完 1873 处景点的图组，只为图集第 2/3 格那两张缩略图。
#     现在一省一片（tools/shard_gallery.py），派生自 js/spot-gallery-db.js。
#     源库导出后忘了重分片，前端就会一直显示旧图组 —— 只有部分省份看得出来。
#     与第 21 项同样三道：分片与源一致 / 一条不少 / 映射表与片内键对得上。
try:
    import shard_gallery                                # noqa: E402
    gl_files, gl_buckets, gl_map, gl_provs, gl_total = shard_gallery.plan()
    gl_drift = []
    for _p, _text in gl_files.items():
        _cur = io.open(_p, encoding='utf-8').read() if os.path.exists(_p) else ''
        if _cur != _text:
            gl_drift.append(os.path.basename(_p))
    if gl_drift:
        problems.append('图组分片与源库不一致 %d 个（%s）→ python tools/shard_gallery.py'
                        % (len(gl_drift), '、'.join(gl_drift[:3])))
    if gl_total != sum(len(b) for b in gl_buckets):
        problems.append('图组分片丢了 %d 处（源库 %d 处，分片合计 %d 处）'
                        % (gl_total - sum(len(b) for b in gl_buckets), gl_total,
                           sum(len(b) for b in gl_buckets)))
    # 拿**盘上的映射表**回头核每片里的每条键：把某省指到别的片，那一省的
    # 图集就永远只有主图，页面看着正常、内容静默缺失。
    _gl_map_src = io.open(os.path.join(JS, 'gallery-shard-map.js'), encoding='utf-8').read()
    _gl_at = _gl_map_src.index('GALLERY_SHARD_OF')
    _gl_disk = json.loads(_gl_map_src[_gl_map_src.index('{', _gl_at):_gl_map_src.rindex('}') + 1])
    _gl_spots = json.load(io.open(os.path.join(ROOT, 'data', 'spots_uniq.json'),
                                  encoding='utf-8'))
    _gl_cnt = {}
    for _s in _gl_spots:
        _gl_cnt[_s['name']] = _gl_cnt.get(_s['name'], 0) + 1
    _gl_prov_by_name = {_s['name']: _s['prov'] for _s in _gl_spots if _gl_cnt[_s['name']] == 1}
    _gl_wrong = []
    for _i, _b in enumerate(gl_buckets):
        for _k in _b:
            _prov = _k.split('|')[0] if '|' in _k else _gl_prov_by_name.get(_k)
            if _gl_disk.get(_prov) != _i:
                _gl_wrong.append('%s（%s→片%s，实际在片%d）'
                                 % (_k, _prov, _gl_disk.get(_prov), _i))
    if _gl_wrong:
        problems.append('图组分片与映射表对不上 %d 条（如 %s）→ python tools/shard_gallery.py'
                        % (len(_gl_wrong), '；'.join(_gl_wrong[:2])))
    # 前端只认 GALLERY_SPOT_COUNT 这个数（首页「多图景点 N 处」用它），写错了
    # 不会报错，只会一直显示一个旧数字。片数则由映射表的键数反推。
    _gl_spots_n = re.search(r'GALLERY_SPOT_COUNT\s*=\s*(\d+)', _gl_map_src)
    if len(_gl_disk) != len(gl_buckets):
        problems.append('gallery-shard-map.js 里的省份数（%d）与实际片数（%d）对不上'
                        '→ python tools/shard_gallery.py' % (len(_gl_disk), len(gl_buckets)))
    if not _gl_spots_n or int(_gl_spots_n.group(1)) != gl_total:
        problems.append('gallery-shard-map.js 的 GALLERY_SPOT_COUNT 与图组源库（%d 处）对不上'
                        '→ python tools/shard_gallery.py' % gl_total)
except Exception as e:
    problems.append('图组分片校验失败（%s）' % e)

# 25) canvas 必须交代自己的角色
#     画在 canvas 上的文字对读屏是不存在的：心情鉴定卡整张报告（类型码、称号、
#     判词、四项指标、宜忌、编号）都是画出来的，没有等价文本时读屏用户打开
#     弹窗只能听到「图像」，报告一个字都没有。规则两条：
#       · 纯装饰（入场星空、3D 画面）→ aria-hidden="true"，别让它进无障碍树；
#       · 承载内容 → role="img" + 可读名，长内容再用 aria-describedby 指到文字版。
#     另外 describedby 指到的元素若在 HTML 里是空的（运行期填），必须真的有人填：
#     只挂一个空 id 的写法看起来"有替代文本"，实际还是空的。
_CANVAS = re.compile(r'<canvas\b[^>]*>', re.I)
_js_src = ''
for _f in (os.path.join(JS, 'app.js'), os.path.join(JS, 'mood.js')):
    if os.path.exists(_f):
        _js_src += io.open(_f, encoding='utf-8').read()
for _m in _CANVAS.finditer(html):
    _tag = _m.group(0)
    _id_m = re.search(r'id="([^"]+)"', _tag)
    _who = '#' + _id_m.group(1) if _id_m else _tag[:36]
    if re.search(r'aria-hidden="true"', _tag):
        continue
    if not re.search(r'role="img"', _tag):
        problems.append('canvas %s 没交代角色：装饰性加 aria-hidden="true"，'
                        '承载内容加 role="img" + 可读名' % _who)
        continue
    _lbl = re.search(r'aria-label="([^"]*)"', _tag)
    if not _lbl or not _lbl.group(1).strip():
        problems.append('canvas %s 是 role="img" 但没有可读名（aria-label 为空）' % _who)
    _db = re.search(r'aria-describedby="([^"]+)"', _tag)
    if _db:
        _tgt = _db.group(1).strip()
        if _tgt not in html_ids:
            problems.append('canvas %s 的 aria-describedby 指向不存在的 #%s' % (_who, _tgt))
        else:
            _body = re.search(r'<[a-z0-9]+[^>]*id="%s"[^>]*>(.*?)</' % re.escape(_tgt),
                              html, re.S)
            if _body and not re.sub(r'<[^>]+>', '', _body.group(1)).strip():
                # 空壳 + 运行期填充：要求 `$('#id').textContent = …` 这个直接赋值。
                # 只看「有没有引用过这个 id」不够 —— 负向注入里把赋值删掉、只留
                # 一句取值，照样能骗过那种宽松写法。
                _fill = re.compile(r"""\$\(\s*['"]#%s['"]\s*\)\s*\.textContent\s*="""
                                   % re.escape(_tgt))
                if not _fill.search(_js_src):
                    problems.append('canvas %s 的文字版 #%s 在 HTML 里是空的，'
                                    '且没有代码往里写内容' % (_who, _tgt))

# 26) 闸门自检：地名校验规则本身要有正反例
#     11 / 14 两项只看得见「库里现在有什么」，看不见「闸门是不是被改松了」——
#     规则一旦放过一类文本，下次抓取会把它们重新灌回来，而 integrity 依旧全绿。
#     这里拿固定样本双向验：该拦的必须拦住，不该拦的必须放行。
#     反例都是真踩过的：佛子岭水库的水电站被当成「佛子岭站」，
#     盘山正文里的「北京市」只是 5A 评定公告的标题。
try:
    from place_guard import desc_reject, long_reject, rail_subject, rival_admin, \
        title_conflict                                        # noqa: E402
    from fetch_descriptions import desc_ok as _gate_desc_ok   # noqa: E402

    _gate_cases = [
        # 正向：走过闸门（desc_reject），不是只测辅助函数 —— 辅助函数留着、
        # 调用点被删掉，是最容易发生的「静默失效」，必须能抓出来。
        ('车站词条要拦住', bool(desc_reject(
            '李子坝站位于重庆市渝中区，是重庆轨道交通2号线车站，车站编号2/07。',
            '重庆', '重庆', name='李子坝'))),
        ('轨道线路词条要拦住', bool(desc_reject(
            '迪士尼线；前称竹篙湾铁路，是港铁系统中营运中的铁路线路之一。', '香港', '香港'))),
        ('长介绍里的车站词条要拦住', bool(long_reject(
            '本站曾为3号线北端终点站。中华巴洛克街区站位于靖宇街与北四道街交叉口东侧。',
            [('黑龙江', '哈尔滨')], name='中华巴洛克'))),
        # 反向：这些都不是车站词条，不能被误杀
        ('水电「站」不是火车站', desc_reject(
            '佛子岭水库，亦称佛子岭水电站，位于中国安徽省西部大别山区淠河上游，'
            '六安市霍山县境内。', '六安', '安徽') is None),
        ('景点介绍里提一句车站不算', desc_reject(
            '五彩滩景区距北屯火车站约24公里，沿额尔齐斯河北岸分布。', '阿勒泰', '新疆') is None),
        ('首句把地点定在别市要拦住',
         bool(rival_admin('距离南京市中心约20公里，距离马鞍山市约30公里。', '铁岭', '辽宁'))),
        ('后段出现别市不算（盘山 5A 公告）', rival_admin(
            '早在清朝，乾隆皇帝就曾发出「早知有盘山，何必下江南」的感叹。'
            '2007 年国家旅游局发布《关于批准发布北京市故宫博物馆等 66 家景区…》的公告。',
            '天津', '天津') is None),
        ('境外机构要拦住', bool(desc_reject(
            '1983 年从该校取得学位，后于 1990 年在加拿大军队服预备役。', '邢台', '河北'))),
        # 别名词条（人工核定的正式词条名）：正文出现「电影/有限公司」不算同名作品；
        # 不带 alias 时同样的字样仍然要拦 —— 两边都钉住，防止 alias 参数被写死成 True。
        ('别名核定的词条提「电影」不算同名作品', desc_reject(
            '长春市长影世纪城位于吉林省长春市净月潭风景区西侧。是中国第一家世界级电影主题娱乐园。',
            '长春', '吉林', name='长影世纪城', alias=True) is None),
        ('按景点名搜到的电影词条仍要拦住', bool(desc_reject(
            '长影世纪城是一部电影，2010年上映。', '长春', '吉林', name='长影世纪城'))),
        # 图片标题的地域判定（第 27 项与 tools/upgrade_small_images.py 共用一份）
        ('图片标题是别市要拦住',
         bool(title_conflict('自贡恐龙博物馆', '恐龙博物馆', '河源', '广东'))),
        ('图片标题只管省份也要拦住',
         bool(title_conflict('湖南雷锋纪念馆', '雷锋纪念馆', '抚顺', '辽宁'))),
        ('图片标题是本地的要放行',
         title_conflict('河源恐龙博物馆', '恐龙博物馆', '河源', '广东') == []),
        ('「马鞍山」里不含「鞍山」（本市名的一部分）',
         title_conflict('马鞍山濮塘自然风景区', '濮塘', '马鞍山', '安徽') == []),
        ('Commons 英文文件名不算地名',
         title_conflict('Wuwei_Wenmiao_2013.12.30_11-37-40.jpg', '文庙', '武威', '甘肃') == []),
        # 2026-12-23 长介绍入库闸门收紧后的回归：每条都是这一轮实测放进来过的错稿
        ('「爱琴海南部」不是海南省（火山口←圣托里尼）', bool(long_reject(
            '圣托里尼火山口，是希腊的一个大型的、基本上被水淹没的火山口，位于爱琴海南部。',
            [('海南', '海口')], name='火山口'))),
        ('首句定在同省另一市要拦住（凌云山←乐山）', bool(long_reject(
            '凌云山是中华人民共和国四川省乐山市的一个山坡，位于岷江、青衣江、大渡河交汇处。',
            [('四川', '南充')], name='凌云山'))),
        ('同省另一市只是路程不算（金秀圣堂山）', long_reject(
            '金秀圣堂山位于广西壮族自治区来宾市金秀瑶族自治县，距柳州市区134公里。',
            [('广西', '来宾')], name='金秀圣堂山') is None),
        ('同名企业词条要拦住（中街←中街冰点）', bool(long_reject(
            '中街冰点是一家主营冷饮食品生产企业，1946年于沈阳成立。',
            [('辽宁', '沈阳')], name='中街'))),
        ('同名水怪传说要拦住（铜山←铜山湖水怪）', bool(long_reject(
            '铜山湖水怪又称泌阳龙，是指出没于中国河南驻马店铜山湖的神秘生物。',
            [('河南', '驻马店')], name='铜山'))),
        ('山脉词条要拦住（莲花山←莲花山脉）', bool(long_reject(
            '莲花山脉，古称揭阳山或揭阳岭，位于中国广东省东部。',
            [('广东', '深圳')], name='莲花山'))),
        ('山脉的余脉讲的仍是本山，不误杀（天台山）', long_reject(
            '天台山脉的余脉没入东海，形成舟山群岛。天台山为仙霞岭的东支。',
            [('浙江', '台州')], name='天台山') is None),
        ('河流通名词条要拦住（莫尔道嘎←莫尔道嘎河）', bool(long_reject(
            '莫尔道嘎河，或称莫里勒克河，位于中华人民共和国内蒙古自治区东北部额尔古纳市境内。',
            [('内蒙古', '呼伦贝尔')], name='莫尔道嘎'))),
        ('行政区划词条要拦住（和顺镇）', bool(long_reject(
            '和顺镇是云南省保山市腾冲市下辖的一个镇。',
            [('云南', '保山')], name='和顺古镇'))),
        ('索引/集合条目要拦住（国家体育场）', bool(long_reject(
            '以下列出了不同的国家体育场，即是由国家或政府机构设置与经营的体育场馆：',
            [('北京', '北京')], name='国家体育场'))),
        ('书名号同名作品要拦住（天鹅湖）', bool(long_reject(
            '《天鹅湖》是柴可夫斯基创作的芭蕾舞剧。',
            [('山东', '东营')], name='天鹅湖'))),
        ('台湾地名不算本地证据（阳明山）', bool(long_reject(
            '阳明山国家公园是中华民国设置的国家公园，位于台北市近郊。',
            [('湖南', '永州')], name='阳明山'))),
        # 2026-12-25 概念/门类/多地总述词条（place_guard.concept_subject）：词条名对得上、
        # 地域也对，正文讲的却不是这一处，而是概念本身或各地同名事物的总述。
        ('多地同名总述要拦住（炎帝陵）', bool(desc_reject(
            '炎帝传说本非信史，现在中国境内有多处炎帝陵，分别是炎陵炎帝陵、宝鸡炎帝陵、高平炎帝陵。',
            '株洲', '湖南', name='炎帝陵'))),
        ('全球品类总称要拦住（迪士尼乐园）', bool(desc_reject(
            '迪士尼乐园（Disneyland）是指迪士尼公司旗下主题乐园的总称，全世界开设有6个迪士尼乐园。',
            '上海', '上海', name='迪士尼乐园'))),
        ('地貌通论且未提景点名要拦住（魔鬼城）', bool(desc_reject(
            '雅丹地貌，即风蚀脊，是一种典型的风蚀地貌，由一系列平行的垄脊和沟槽构成。',
            '哈密', '新疆', name='魔鬼城'))),
        ('以基名讲绘画门类要拦住（唐卡艺术←唐卡）', bool(desc_reject(
            '唐卡是藏族文化中一种独具特色的绘画艺术形式，题材涉及藏族历史、政治、文化。',
            '黄南', '青海', name='唐卡艺术'))),
        ('天文概念词条要拦住（北回归线）', bool(desc_reject(
            '北回归线，是太阳在北半球能够垂直射到的离赤道最远的位置点，位置约在北纬23°26′。',
            '贵港', '广西', name='北回归线'))),
        ('省直辖县级行政区词条要拦住（神农顶←神农架林区）', not _gate_desc_ok(
            '神农架林区是中华人民共和国湖北省的省直辖县级行政区，位于湖北省西北方。',
            '神农顶', '神农架', '湖北')),
        # 反向：本地景区对自己多处构成的统称、本地艺术门类不能误杀
        ('本地寺庙群总称不算错（外八庙）', desc_reject(
            '外八庙是河北承德避暑山庄东北部八座藏传佛教寺庙的总称，现存7座寺庙。',
            '承德', '河北', name='外八庙') is None),
        ('本地丹霞地貌命名地不算概念词条（丹霞山）', desc_reject(
            '丹霞山位于中国广东省北部的韶关市仁化县，是丹霞地貌的命名地，以峰林、赤壁闻名。',
            '韶关', '广东', name='丹霞山') is None),
    ]
    for _label, _ok in _gate_cases:
        if not _ok:
            problems.append('地名校验闸门自检失败：%s' % _label)
    # 人工拉黑账本同时认裸名与完整键：完整键只拉黑那一处（台南孔庙），不连带同名
    # 而内容正确的曲阜孔庙；裸名拉黑该名字的全部实例。
    from place_guard import long_block_reason                     # noqa: E402
    if not (long_block_reason({'台湾|台南|孔庙': 'x'}, '台湾|台南|孔庙') == 'x'
            and long_block_reason({'台湾|台南|孔庙': 'x'}, '山东|曲阜|孔庙') is None
            and long_block_reason({'牌坊街': 'x'}, '广东|潮州|牌坊街') == 'x'
            and long_block_reason({}, '牌坊街') is None):
        problems.append('long_block 账本键匹配不对（裸名/完整键）— 见 place_guard.long_block_reason')
except Exception as e:
    problems.append('闸门自检失败（%s）' % e)

# 27) 主图别挂错对象：图片标题里出现别省/别市的地名，说明抓的是同名异地那一处
#     `fetch_images.py` 的主图闸门只要求「词条标题含景点名」，于是铜陵凤凰山配了
#     杭州凤凰山、昌吉天池配了长白山天池、平凉大云寺配了临汾博物馆里那块匾额，
#     鹰潭泸溪河甚至配成了深圳商场的「泸溪河桃酥」门店。这些照片不 404、卡片上
#     也看着像样，只有把标题里的地名读进去才发现是别处 —— 只能扫。
#     判据只用「省名 / 地级市名 + 该地名的省份与景点不同」，宁漏不错：
#     · 地名是景点名的一部分时跳过（马鞍山·濮塘 里的「鞍山」、上海东方明珠里的「海东」）；
#     · 同省的地名跳过（泉州少林寺 之于 福建莆田南少林 是同省，靠人工清单管）。
#     人工核过、确认「标题虽提别处、照片确实是本地」的进 data/img_subject_ok.json。
#     规则本身在 tools/place_guard.py 的 title_conflict —— 升级主图时用的是同一个函数，
#     两处各写一套的结果就是闸门与巡检对不上（2026-12-04 之前正是如此）。
try:
    from place_guard import title_conflict                     # noqa: E402
    _src = json.load(io.open(os.path.join(ROOT, 'data', 'img_db.json'),
                             encoding='utf-8'))
    _uniq = json.load(io.open(os.path.join(ROOT, 'data', 'spots_uniq.json'),
                              encoding='utf-8'))
    _cnt = {}
    for _s in _uniq:
        _cnt[_s['name']] = _cnt.get(_s['name'], 0) + 1
    _where = {_s['name']: (_s['prov'], _s['city'])
              for _s in _uniq if _cnt[_s['name']] == 1}
    _ok_src = os.path.join(ROOT, 'data', 'img_subject_ok.json')
    _ok = json.load(io.open(_ok_src, encoding='utf-8')) if os.path.exists(_ok_src) else {}
    _wrong_subject = []
    for _k, _v in _src.items():
        _parts = _k.split('|')
        _nm = _parts[-1]
        if '|' in _k:
            _pv, _ct = _parts[0], _parts[1]
        else:
            _pv, _ct = _where.get(_nm, (None, None))
        if not _pv:
            continue
        _title = (_v.get('t') or '') + ' ' + os.path.basename(_v.get('u') or '')
        if not _title.strip():
            continue
        _hit = title_conflict(_title, _nm, _ct, _pv)
        if _hit and _k not in _ok and _nm not in _ok:
            _wrong_subject.append('%s（标题里是%s）' % (_k, '/'.join(sorted(set(_hit)))))
    if _wrong_subject:
        problems.append('主图挂的可能是同名异地的照片 %d 张（如 %s）→ 换图见 '
                        'data/img_subject_fix.json + python tools/fix_bad_subject.py'
                        % (len(_wrong_subject), '；'.join(_wrong_subject[:3])))
except Exception as e:
    problems.append('主图对象校验失败（%s）' % e)

# 28) 省份文案：一个省一句手写，不许退回维基行政首句
#     省市两级的卡片正文与横幅都用 js/data/*.js 里的 desc（"燕赵大地，承德避暑与
#     北戴河听涛。"）。省份以前优先读 region-desc-db.js 的维基首段，手写句只当兜底，
#     于是 34 张省卡全成了被截到 40 字、断在半句上的行政套话（"北京市，简称「京」…
#     也是中国的政治…"），和城市卡的"东方威尼斯，园林之城。"两种风格；进省还要
#     多等一次 9KB 请求才画得出卡片。2026-12 起词条不再导出（仍在 data/region_db.json）。
#     这道检查守四件事：
#       · 某个省漏了 desc → 卡片正文空白，比套话更糟
#       · 套话又混进 desc（导出/手工回填）→ 两层风格再次割裂
#       · desc 被截断（带 …）/ 过长 → 卡片上出现省略号
#       · region-desc-db.js 又被生成或引用回来 → 白下一个请求
try:
    _prov_rows = []
    for _f in sorted(os.listdir(os.path.join(JS, 'data'))):
        if not _f.endswith('.js'):
            continue
        _src = io.open(os.path.join(JS, 'data', _f), encoding='utf-8').read()
        # 省对象才同时带 c（简称字）与 cap（省会）；市对象只有 n/desc/cover
        for _m in re.finditer(
                r"\{\s*n:\s*'([^']+)',\s*c:\s*'([^']*)',\s*cap:\s*'([^']*)',\s*"
                r"cover:\s*'[^']*',\s*\n?\s*desc:\s*'([^']*)'", _src):
            _prov_rows.append((_m.group(1), _m.group(4)))
    _regions = json.load(io.open(os.path.join(ROOT, 'data', 'regions_uniq.json'),
                                 encoding='utf-8'))
    _want = {r['name'] for r in _regions if r.get('level') == 'prov'}
    _got = {}
    for _n, _d in _prov_rows:
        _got.setdefault(_n, _d)
    _missing = sorted(_want - set(_got))
    _stale = sorted(set(_got) - _want)

    # 维基词条首段的特征词：出现即说明这行不是手写文案
    _BORING = ('简称', '中华人民共和国', '地处', '下辖', '总面积', '行政中心',
               '中国东部', '中国西部', '中国南部', '中国北部')
    _boring, _cut, _long = [], [], []
    for _n, _d in sorted(_got.items()):
        _t = (_d or '').strip()
        _hit = [w for w in _BORING if w in _t]
        if _hit:
            _boring.append('%s（%s）' % (_n, '/'.join(_hit)))
        if '…' in _t or _t.count('。') == 0:
            _cut.append(_n)
        elif len(_t) > 30:
            _long.append('%s（%d 字）' % (_n, len(_t)))

    if _missing:
        problems.append('省份缺手写文案 %d 个（%s）→ 省卡正文会是空的'
                        % (len(_missing), '、'.join(_missing[:4])))
    if _stale:
        problems.append('省份文案表里有 %d 个省名对不上（%s）→ 多出来的不会上屏'
                        % (len(_stale), '、'.join(_stale[:4])))
    if _boring:
        problems.append('省份文案混进了维基行政套话 %d 条（%s）→ 省卡会断在半句上'
                        % (len(_boring), '；'.join(_boring[:3])))
    if _cut:
        problems.append('省份文案被截断或没有句号 %d 条（%s）→ 卡片上会出现省略号'
                        % (len(_cut), '、'.join(_cut[:4])))
    if _long:
        problems.append('省份文案超过 30 字 %d 条（%s）→ 卡片两行放不下'
                        % (len(_long), '、'.join(_long[:3])))
    if os.path.exists(os.path.join(JS, 'region-desc-db.js')):
        problems.append('js/region-desc-db.js 还在（省份文案已改用手写句，这份库不再上屏）'
                        '→ 删掉它并检查 fetch_descriptions.py 的导出段')
except Exception as e:
    problems.append('省份文案校验失败（%s）' % e)

# 29) 景点名不能是「泛称裸词」
#     景点名同时是全站检索词：抓简介、抓图、拼音索引、搜索都以它为输入。
#     目录里写一个光秃秃的「城墙」，百科只能返回「城墙」这个概念 —— 简介在讲
#     古代防御设施、主图是从泰安望泰山、历史沿革是城墙通论；「温泉」抓到新疆
#     温泉县的照片，「古城」抓到丽江，照片还有「草原」配的是蒙古草原和玉龙雪山
#     全景。省市的地区校验挡得住「别省」，挡不住「同一个词条的通用概念」：
#     页面有字有图，全是别的对象，比缺图更难发现。
#     唯一的解法是让名字唯一指向本地那处（西安城墙 / 大理古城 / 那曲草原）。
#     清单与旧资料处置见 data/spot_renames.json + tools/rename_spots.py。
#     个别名字确有理由（如按地名命名的城市公园），记在 data/spot_name_ok.json。
_GENERIC_NAMES = {
    '博物馆', '温泉', '古城', '老街', '城墙', '草原', '公园', '古镇', '广场',
    '动物园', '植物园', '步行街', '湿地', '溶洞', '瀑布', '峡谷', '长城',
    '森林公园', '湿地公园', '地质公园', '水上乐园', '纪念馆', '美术馆', '海洋馆',
    '风景区', '景区', '度假区', '寺', '庙', '塔', '湖', '山', '岛', '街',
}


def _generic_name(name):
    """泛称裸词的判定。单独抽出来是为了能在下面做正反例自检。"""
    return name if name in _GENERIC_NAMES else ''


try:
    _gn_spots = json.load(io.open(os.path.join(ROOT, 'data', 'spots_uniq.json'),
                                  encoding='utf-8'))
    _gn_ok_src = os.path.join(ROOT, 'data', 'spot_name_ok.json')
    _gn_ok = json.load(io.open(_gn_ok_src, encoding='utf-8')) if os.path.exists(_gn_ok_src) else {}
    # 自检：闸门必须真的能抓到已知的坏名，又能放过带限定词的好名，
    # 否则改了正则/词表就会静默失效（这条检查本身变成摆设）。
    _gn_selftest = (_generic_name('城墙') == '城墙'
                    and not _generic_name('西安城墙')
                    and not _generic_name('咸宁温泉谷'))
    _gn_bad = []
    for _s in _gn_spots:
        _nm = _s.get('name', '')
        if _generic_name(_nm) and _nm not in _gn_ok:
            _gn_bad.append('%s|%s|%s' % (_s.get('prov', ''), _s.get('city', ''), _nm))
    if not _gn_selftest:
        problems.append('泛称景点名检查自检失败（正反例判定不对）—— 闸门已失效')
    if _gn_bad:
        problems.append('景点名是泛称裸词 %d 处（%s）—— 这种名字只能搜到词条概念，'
                        '简介/主图会挂别的对象；改成真名并按 data/spot_renames.json '
                        '的格式迁移旧资料（tools/rename_spots.py）'
                        % (len(_gn_bad), '、'.join(_gn_bad[:3])))
except Exception as e:
    problems.append('泛称景点名校验失败（%s）' % e)

# 30) 长介绍不许把简介再说一遍
#     详情页是「简介」在上、「历史沿革」在下。词条只有段首一段时，抓取管线把同一段
#     同时写进了两个库（简介取前 400 字、长介绍取去掉首句的正文），于是海昏侯的
#     历史沿革 360 字一个字不差地是简介的后 360 字，勾践灭吴那类页面读起来像重播。
#     判定只看**整句**重复（place_guard.intro_repeat），裁半句会把正文切瘸。
#     处理：python tools/trim_dup_long.py
try:
    from place_guard import intro_repeat                        # noqa: E402
    _lr = os.path.join(ROOT, 'data', 'long_db.json')
    _dr = os.path.join(ROOT, 'data', 'desc_db.json')
    _long_db = json.load(io.open(_lr, encoding='utf-8'))
    _desc_db = json.load(io.open(_dr, encoding='utf-8'))

    def _intro_of(v):
        return (v[0] if isinstance(v, list) else v) or ''

    # 自检：整段重复必须抓得住，只共用一句开头（简介是简称版）不能冤杀；
    # 短句重复（十来字的判断句）也要裁 —— 40 字门槛曾经把这一类全放过。
    _dup_selftest = (
        intro_repeat('甲。' * 40, '乙。' + '甲。' * 40)[0] == 'drop'
        and intro_repeat('丙丙丙丙。' + '丁。' * 40, '戊戊戊戊。') is None
        and intro_repeat('现为北京市著名商业街。' + '丁。' * 40,
                         '某某巷，是北京的一条胡同。现为北京市著名商业街。')[0] == 'trim'
        and intro_repeat('现为北京市著名商业街。' + '丁。' * 40,
                         '某某巷，是北京的一条胡同。') is None
        # 2026-12-23：只差句末句号的整条重复（沙湖：百科摘要 114 字无句号，长介绍 115 字带句号）
        and intro_repeat('沙湖' + '湖' * 60 + '，车费一元。',
                         '沙湖' + '湖' * 60 + '，车费一元')[0] == 'drop')
    if not _dup_selftest:
        problems.append('长介绍重复检查自检失败（正反例判定不对）—— 闸门已失效')

    _dup = []
    # 有 4 条裁不得：重复的那一段正是正文里唯一出现本市名的地方，裁完地域闸门会判红。
    # 内容本身没错，只是证据并进了重复段 —— 由 trim_dup_long.py 记账后原样留着。
    _keep_src = os.path.join(ROOT, 'data', 'long_dup_keep.json')
    _keep = json.load(io.open(_keep_src, encoding='utf-8')) if os.path.exists(_keep_src) else {}
    for _k, _v in _long_db.items():
        if _k in _keep:
            continue
        _hit = intro_repeat(_v, _intro_of(_desc_db.get(_k)))
        if _hit:
            _dup.append('%s（%s %d 字）' % (_k, _hit[0], _hit[1]))
    if _dup:
        problems.append('长介绍把简介又说了一遍 %d 条（如 %s）→ python tools/trim_dup_long.py'
                        % (len(_dup), '、'.join(_dup[:3])))
except Exception as e:
    problems.append('长介绍重复校验失败（%s）' % e)

# 31) 详情页缩略图：每张本地主图都要有 240px 版本
#     「同城别处」那 6 个格子只有 104×78（2x 屏 208×156），却去下 getSpotCover()
#     返回的 800px 原图：单张 32~118KB，一屏 404KB，占详情弹窗图片字节的六成。
#     2026-12-02 起改走 img/thumb/<子目录>/<名>@240.webp（tools/build_thumbs.py）。
#     这道检查守三件事：
#       · 新抓的景点没跑过 build_thumbs → 前端回退原图，404KB 的老毛病又回来了
#       · 缩略图路径规则前后端不一致（js/thumb.js 与 build_thumbs.py 必须同一条）
#       · 混进 720px 的原图当缩略图（体积露馅：240 宽正常 3~15KB，>40KB 必是放错）
try:
    _th_db = json.load(io.open(os.path.join(ROOT, 'data', 'img_db.json'), encoding='utf-8'))
    _th_srcs = sorted({_v['u'] for _v in _th_db.values()
                       if isinstance(_v, dict) and str(_v.get('u', '')).startswith('img/')})

    def _thumb_of(rel, width=240):
        """img/baike/abc.jpg → img/thumb/baike/abc@240.webp（与 js/thumb.js 同一条规则）。"""
        _r = rel[4:] if rel.startswith('img/') else rel
        _base = _r.rsplit('.', 1)[0]
        return 'img/thumb/%s@%d.webp' % (_base, width)

    # 自检：规则必须真的换目录、换后缀，否则下面的存在性判断会一直"通过"
    _th_selftest = (_thumb_of('img/baike/abc.jpg') == 'img/thumb/baike/abc@240.webp'
                    and not _thumb_of('img/x.png').endswith('.png'))
    if not _th_selftest:
        problems.append('缩略图路径检查自检失败（规则没生效）—— 闸门已失效')
    _th_missing, _th_fat = [], []
    for _rel in _th_srcs:
        _dst = os.path.join(ROOT, _thumb_of(_rel).replace('/', os.sep))
        if not os.path.exists(_dst):
            _th_missing.append(_rel)
            continue
        _sz = os.path.getsize(_dst)
        with open(_dst, 'rb') as _f:
            _hd = _f.read(12)
        if _hd[:4] != b'RIFF' or _hd[8:12] != b'WEBP':
            _th_fat.append('%s（不是 WebP）' % _rel)
        elif _sz > 40 * 1024:
            _th_fat.append('%s（%dKB，看着像原图）' % (_rel, _sz // 1024))
    if _th_missing:
        problems.append('详情页缩略图缺 %d 张（如 %s）→ python tools/build_thumbs.py'
                        % (len(_th_missing), '、'.join(_th_missing[:3])))
    if _th_fat:
        problems.append('缩略图不对劲 %d 张（%s）→ python tools/build_thumbs.py --force'
                        % (len(_th_fat), '、'.join(_th_fat[:3])))
except Exception as e:
    problems.append('缩略图校验失败（%s）' % e)

# 32) 景点类型要说得准（标签 + 3D 模板都取自它）
#     类型 t 直接印在卡片上（「公园」「山岳」），也决定进 3D 时的默认场景。
#     目录是手写的，早期没有「博物馆」这一类，于是博物馆/纪念馆随手写成 park ——
#     山西博物院、陕西历史博物馆、九一八博物馆等 35 处卡片上写着「公园」；
#     另有 5 处长城写成 mountain，卡片写「山岳」。这类错标不影响功能，
#     但一眼就能看出没人校过，而且新加景点会继续抄错。
#     这里只守**高置信**两类（名字里带场馆词就该是 museum，带长城就该是 ruin），
#     其余地形地貌的多解情况（洪崖洞算古镇还是山岳）不硬判，交给人。
try:
    # 类型表已搬到零依赖的 spot-types.js（china-data.js 只再导出），
    # 再读 china-data.js 会读到 `export { SPOT_TYPE }` 那行而不是表本身。
    _ty_src = io.open(os.path.join(JS, 'spot-types.js'), encoding='utf-8').read()
    _ty_at = _ty_src.index('SPOT_TYPE')
    _ty_block = _ty_src[_ty_at:_ty_src.index('};', _ty_at)]
    _ty_types = dict(re.findall(r'(\w+):\s*\{\s*label:\s*\'([^\']+)\'', _ty_block))
    _ty_spots = json.load(io.open(os.path.join(ROOT, 'data', 'spots_uniq.json'),
                                  encoding='utf-8'))

    def _want_type(name):
        """按名字给出高置信类型；拿不准就返回 None（不判）。"""
        if re.search(r'(博物馆|博物院|纪念馆|陈列馆|美术馆|展览馆|科技馆)$', name):
            return 'museum'
        if '长城' in name:
            return 'ruin'
        if '温泉' in name:
            return 'spring'
        # 「XX洞」多为溶洞；白鹿洞（书院）、圆觉洞（石窟）、千佛洞（石窟）、
        # 窑洞（民居）、羊楼洞（古镇街区）、洪崖洞（吊脚楼街区）是明确例外
        if '溶洞' in name or (name.endswith('洞') and not re.search(
                r'(?:白鹿洞|圆觉洞|千佛洞|窑洞|羊楼洞|洪崖洞)$', name)):
            return 'cave'
        return None

    # 自检：规则必须真能判定，否则改了正则就成了摆设
    _ty_selftest = (_want_type('山西博物院') == 'museum'
                    and _want_type('慕田峪长城') == 'ruin'
                    and _want_type('汤岗子温泉') == 'spring'
                    and _want_type('本溪水洞') == 'cave'
                    and _want_type('洪崖洞') is None
                    and _want_type('千佛洞') is None
                    and 'museum' in _ty_types and 'spring' in _ty_types and 'cave' in _ty_types)
    if not _ty_selftest:
        problems.append('景点类型检查自检失败（规则或类型表没生效）—— 闸门已失效')

    _ty_bad, _ty_unknown = [], []
    for _s in _ty_spots:
        _nm, _t = _s.get('name', ''), _s.get('t', '')
        _exp = _want_type(_nm)
        if _t not in _ty_types:
            _ty_unknown.append('%s(%s)' % (_nm, _t))
        elif _exp and _t != _exp:
            _ty_bad.append('%s|%s|%s→%s' % (_s.get('prov', ''), _s.get('city', ''), _nm, _t))
    if _ty_unknown:
        problems.append('景点类型不在 SPOT_TYPE 表里 %d 处（%s）—— 卡片会退成「公园」，'
                        '3D 也会走错模板' % (len(_ty_unknown), '、'.join(_ty_unknown[:3])))
    if _ty_bad:
        problems.append('景点类型标错 %d 处（%s）—— 卡片标签/3D 模板都跟着错，'
                        '在 js/data/*.js 里改成对应类型'
                        % (len(_ty_bad), '、'.join(_ty_bad[:4])))
except Exception as e:
    problems.append('景点类型校验失败（%s）' % e)

# 33) 主图挂在别处那一处的词条上
#     第 27 项读的是 img_db.t，可这条证据既漏又误：藏山的 t 至今留着一株植物
#     （Huodendron tibeticum）的文件名，图其实是景区那块「藏山 AAAA」石头；
#     唐城的 t 是个法文市政厅（L'Étang-la-Ville_Mairie），图却是无锡影视基地 ——
#     换图之后 t 不同步、旧文件名留着，两种方向都会骗人。
#     真正能定位「这张图是谁的」的，是抓它时用的那条百科词条（baike_api_db[名].title）。
#     2026-12-04 实测：25 条词条标题与本处城市冲突，其中已上线主图的 7 条**全部**
#     是别处（襄阳唐城←无锡、重庆湖广会馆←北京、佳木斯三江口←宁波、
#     五指山大峡谷←恩施、达州百里峡←保定、云浮大王山←潜山、乌兰察布火山←漳州）。
#     口径：只看**已导出**的主图。没导出的景点用户看不见，不占人工核验的预算；
#     真核过确认图没错的（「苏州太湖」词条配的是湖州月亮酒店）进 img_subject_ok.json。
try:
    from place_guard import title_conflict                     # noqa: E402
    _bk_all = json.load(io.open(os.path.join(ROOT, 'data', 'baike_api_db.json'),
                                encoding='utf-8'))
    _bk_spots = json.load(io.open(os.path.join(ROOT, 'data', 'spots_uniq.json'),
                                  encoding='utf-8'))
    _bk_places = {}
    for _s in _bk_spots:
        _bk_places.setdefault(_s['name'], []).append((_s.get('prov', ''), _s.get('city', '')))
    _bk_src = io.open(os.path.join(JS, 'spot-images-db.js'), encoding='utf-8').read()
    _bk_at = _bk_src.index('SPOT_IMAGES_DB')
    _bk_live = json.loads(_bk_src[_bk_src.index('{', _bk_at):_bk_src.rindex('}') + 1])
    _bk_ok_src = os.path.join(ROOT, 'data', 'img_subject_ok.json')
    _bk_ok = json.load(io.open(_bk_ok_src, encoding='utf-8')) if os.path.exists(_bk_ok_src) else {}
    # 自检：这条判据必须真能点到名字，否则改坏了也看不出来
    if (not title_conflict('无锡唐城', '唐城', '襄阳', '湖北')
            or title_conflict('襄阳唐城影视基地', '唐城', '襄阳', '湖北')):
        problems.append('词条标题校验自检失败（正反例判定不对）—— 闸门已失效')
    _bk_bad = []
    for _nm, _rec in _bk_all.items():
        if not isinstance(_rec, dict) or not _rec.get('ok'):
            continue
        _live = [k for k in _bk_live if k == _nm or k.endswith('|' + _nm)]
        if not _live:
            continue
        _title = (_rec.get('title') or '').strip()
        _places = _bk_places.get(_nm) or []
        if not _title or not _places:
            continue
        _hit = None
        for _pv, _ct in _places:          # 重名景点有一处对得上就放行
            _h = title_conflict(_title, _nm, _ct, _pv)
            if not _h:
                _hit = None
                break
            _hit = _h
        if _hit and _nm not in _bk_ok:
            _bk_bad.append('%s（词条抓到「%s」）' % (_nm, _title))
    if _bk_bad:
        problems.append('主图来自别处的词条 %d 处（%s）—— 抓图时用的是那条词条，'
                        '照片大概率也是别处那一张；换图见 data/img_subject_fix.json + '
                        'python tools/fix_bad_subject.py，确认没换错的写进 '
                        'data/img_subject_ok.json 并注明理由'
                        % (len(_bk_bad), '；'.join(_bk_bad[:3])))
except Exception as e:
    problems.append('词条标题校验失败（%s）' % e)

# 34) 长介绍里不许残留维基排版标记
#     「历史沿革」按纯文本渲染（textContent），正文却是从维基词条全文抽出来的：
#     小节标题「== 参考资料 ==」「=== 宝顶山摩崖造像 ===」、存档标签
#     「（页面存档，存于互联网档案馆）」、编辑链接「[编]」都会原样上屏。
#     2026-12-05 实测 154 条带小节标记（其中 55 条在前 6 行内就能看到）、
#     96 条末尾挂着存档标签、43 条后面跟着书目清单。
#     清洗规则在 common.clean_wiki_sections，抓取管线入库前跑同一份，
#     存量用 python tools/clean_wiki_markup.py 清（幂等，原文记在 data/long_markup.json）。
try:
    from common import clean_wiki_sections                     # noqa: E402
    _wm_db = json.load(io.open(os.path.join(ROOT, 'data', 'long_db.json'), encoding='utf-8'))
    # 自检：正例必须把三种垃圾都抹掉且保留正文，反例（正常正文）不许被改动
    _wm_case = ('宝顶山石刻开凿于南宋。\n== 参考资料 ==\n[编]《大足石刻研究》，1985年。'
                '（页面存档，存于互联网档案馆）')
    _wm_ok = clean_wiki_sections(_wm_case)
    _wm_plain = '天坛始建于明永乐十八年，是明清两代皇帝祭天祈谷的场所。'
    if ('=' in _wm_ok or '参考资料' in _wm_ok or '页面存档' in _wm_ok
            or '宝顶山石刻开凿于南宋' not in _wm_ok
            or clean_wiki_sections('甲。\n=== 洞厅 ===\n乙。') != '甲。【洞厅】乙。'
            or clean_wiki_sections(_wm_plain) != _wm_plain):
        problems.append('维基标记清洗自检失败（正反例判定不对）—— 闸门已失效')
    _wm_bad = []
    for _k, _v in _wm_db.items():
        if not isinstance(_v, str) or not _v:
            continue
        if re.search(r'={2,}|页面存档|參考資料|参考资料|\[编\]|维基共享资源', _v):
            _wm_bad.append(_k)
    if _wm_bad:
        problems.append('长介绍残留维基排版标记 %d 条（如 %s）→ python tools/clean_wiki_markup.py'
                        % (len(_wm_bad), '、'.join(_wm_bad[:3])))
except Exception as e:
    problems.append('维基标记清洗校验失败（%s）' % e)

# 35) 图组里不许有「不是这处景点实景」的图
#     图组补图只按标题过闸（标题含景点名、去图库站水印），没人看图片本身。
#     2026-12-05 用图像统计（独立颜色数 / 前十色占比）+ 逐张看图做了一次全量体检
#     （3570 条外链），3636 张里有 25 张根本不是那处景点：
#       · 空白占位图 5 张 —— 360 图床对已下架图返回的灰白图，500x500、1820 字节，
#         五处景点共用同一份（意式风情区 / 年保玉则 / 磬锤峰 / 李子坝 / 中俄边境）
#       · 品牌 Logo 与广告海报 5 张 —— 半月山度假区标志、泸溪河桃酥招牌×2、一汽红旗
#       · 行政/路线地图 9 张 —— 建阳、和顺、兴隆、赤水、珲春、北回归线、南梁、茶马古道、印象刘三姐
#       · 插画线描 4 张 —— 阴山岩画摹本、天津之眼白描、八宝纹样、互助卡通
#       · 论文图版 / 抠图商品照 2 张 —— 朱然墓漆器图版页、柳湾彩陶单件抠图
#     清单在 data/img_gallery_block.json（每条带理由），剔除用
#     python tools/drop_gallery_imgs.py。这条闸守两件事：
#       a) 数据层 extra 里不许再出现（抓取管线重跑会把它们塞回来）；
#       b) 导出层也不许有（剔了数据没重跑 export_db，前端照样看得见）。
try:
    _gb_raw = json.load(io.open(os.path.join(ROOT, 'data', 'img_gallery_block.json'),
                                encoding='utf-8'))
    _gb_items = _gb_raw.get('items') if isinstance(_gb_raw.get('items'), dict) else _gb_raw
    _gb_blocked = {u.rstrip('/') for u in (_gb_items or {})}

    def _gallery_hits(extras_by_key, blocked):
        """返回 [(key, url)]：extra 里命中了黑名单的图"""
        return [(k, u) for k, us in extras_by_key.items()
                for u in us if u.rstrip('/') in blocked]

    # 自检：正例必须抓到，反例（不在黑名单里的图）不许误报
    _gb_selftest = (_gallery_hits({'甲': ['https://x/1.jpg', 'https://x/2.jpg']},
                                  {'https://x/1.jpg'}) == [('甲', 'https://x/1.jpg')]
                    and _gallery_hits({'甲': ['https://x/1.jpg']}, {'https://x/9.jpg'}) == [])
    if not _gb_selftest or not _gb_blocked:
        problems.append('图组黑名单自检失败（判据或清单没生效）—— 闸门已失效')

    _gb_data = {}
    for _k, _v in json.load(io.open(os.path.join(ROOT, 'data', 'img_db.json'),
                                    encoding='utf-8')).items():
        _gb_data[_k] = _v.get('extra') or []
    _gb_hit_data = _gallery_hits(_gb_data, _gb_blocked)
    _gb_hit_js = _gallery_hits({_k: list(_v) for _k, _v in gal.items()}, _gb_blocked)
    if _gb_hit_data:
        problems.append('图组里还有 %d 张不是实景的图（如 %s）→ '
                        'python tools/drop_gallery_imgs.py && python tools/export_db.py'
                        % (len(_gb_hit_data),
                           '；'.join('%s ← %s' % (k, u.rsplit('/', 1)[-1])
                                     for k, u in _gb_hit_data[:3])))
    if _gb_hit_js:
        problems.append('图组黑名单里的图还有 %d 张在导出层（前端看得见，如 %s）→ '
                        'python tools/export_db.py'
                        % (len(_gb_hit_js),
                           '；'.join('%s ← %s' % (k, u.rsplit('/', 1)[-1])
                                     for k, u in _gb_hit_js[:3])))
except Exception as e:
    problems.append('图组实景校验失败（%s）' % e)

# 36) 同一张图不许挂在两处不同景点上
#     图组补图逐处判断（标题含景点名、标题无「地图/Logo」、非图库站水印）看着都对，
#     但一张图可以同时被两处的候选命中：360 图搜里「【新丝路旅行】川西 |
#     成都-丹巴-四姑娘山-稻城亚丁 深度八日游」这种线路拼图，标题里同时写着两个
#     景点名，四姑娘山与稻城亚丁各收一张；两张美国峡谷图（科罗拉多大峡谷、
#     羚羊谷式狭缝）被吉林锦江大峡谷与山西通天峡各收两张。逐处看都没问题，
#     只有跨景点记账才发现是同一张。
#     选图闸门已收敛到 common.img_title_reject（线路海报/非照片/图库站水印一份），
#     fill_gallery_extra 补图时用全局唯一账本占位，历史数据由
#     data/img_gallery_block.json 记账剔除（tools/drop_gallery_imgs.py）。
try:
    from common import base_of, img_title_reject, split_key       # noqa: E402

    # a) 标题闸门自检：正例必须拒（线路拼图 / 图库站水印 / 行政区划图），
    #    反例（正常实景标题，含「徽州」这种带「徽」字的地名）必须放行
    _tr_bad = ('【新丝路旅行】川西 | 成都-丹巴-四姑娘山-稻城亚丁 深度八日游',
               '汇图网 苏州园林 编号 12345', '建阳区行政区划图', '某某景区示意图')
    _tr_good = ('苏州拙政园荷塘实拍', '徽州古城牌坊群', '黄鹤楼夜景')
    _tr_ok = (all(img_title_reject(_t) for _t in _tr_bad)
              and not any(img_title_reject(_t) for _t in _tr_good))
    if not _tr_ok:
        problems.append('选图标题闸门自检失败（正反例判定不对）—— 闸门已失效')

    _sp_places = {}
    for _s in json.load(io.open(os.path.join(ROOT, 'data', 'spots_uniq.json'),
                                encoding='utf-8')):
        _sp_places.setdefault(_s['name'], set()).add((_s['prov'], _s['city']))

    def _ids(key):
        """键 → 它可能指向的景点集合（裸名对重名景点是「不知道是哪一处」）"""
        p, c, n = split_key(key)
        if p:
            return {(p, c)}
        return set(_sp_places.get(n) or {('', '')})

    def _shared_spots(extras):
        """[([keys], 文件名)]：同一张图被两处**互不相干**的景点共用"""
        owner = {}
        for k, us in extras.items():
            for u in us:
                if u:
                    owner.setdefault(base_of(u), []).append(k)
        out = []
        for b, keys in owner.items():
            if len(keys) < 2:
                continue
            ids = [_ids(k) for k in keys]
            clash = any(not (ids[i] & ids[j])
                        for i in range(len(keys)) for j in range(i + 1, len(keys)))
            if clash:
                out.append((keys, b))
        return out

    # b) 判定自检：同一张图挂两处不同景点要报，各挂各的不许误报
    _sp_selftest = (
        len(_shared_spots({'拙政园': ['https://x/a.jpg'],
                           '瘦西湖': ['https://x/a.jpg']})) == 1
        and not _shared_spots({'拙政园': ['https://x/b.jpg'],
                               '瘦西湖': ['https://x/c.jpg']}))
    if not _sp_selftest:
        problems.append('跨景点共用图判定自检失败（判据没生效）—— 闸门已失效')

    # c) 补图闸门的自检：别处已经用掉的图不许再被选中，本处自己的要放行
    #    （load_used/pick 是 fill_gallery_extra 的闸 6，只测巡检不测闸门等于没测）
    import fill_gallery_extra as _FG                              # noqa: E402
    _fg_spots = [{'prov': '甲省', 'city': '甲市', 'name': '甲景'},
                 {'prov': '乙省', 'city': '乙市', 'name': '乙景'}]
    _fg_db = {'甲景': {'u': 'img/baike/a.jpg', 'extra': ['https://x/used.jpg']},
              '乙景': {'u': 'img/baike/b.jpg'}}
    _fg_used = _FG.load_used(_fg_db, _fg_spots)
    _fg_bad = _FG.pick('乙景', '乙市', False, [('https://x/used.jpg', '乙景')],
                       set(), 2, used=_fg_used, own='乙省|乙市|乙景')
    _fg_own = _FG.pick('甲景', '甲市', False, [('https://x/used.jpg', '甲景')],
                       set(), 2, used=_fg_used, own='甲省|甲市|甲景')
    if _fg_bad or not _fg_own:
        problems.append('补图全局唯一闸门自检失败（别处用过的图还能被选中，或本处的被误挡）')

    _sp_data = {}
    for _k, _v in json.load(io.open(os.path.join(ROOT, 'data', 'img_db.json'),
                                    encoding='utf-8')).items():
        _sp_data[_k] = [x for x in [_v.get('u')] + (_v.get('extra') or []) if x]
    _sp_hit_data = _shared_spots(_sp_data)
    _sp_hit_js = _shared_spots({_k: list(_v) for _k, _v in gal.items()})
    if _sp_hit_data:
        problems.append('同一张图挂在两处不同景点 %d 张（如 %s）→ 记进 '
                        'data/img_gallery_block.json 后 python tools/drop_gallery_imgs.py'
                        % (len(_sp_hit_data),
                           '；'.join('%s ← %s' % ('/'.join(ks[:2]), b)
                                     for ks, b in _sp_hit_data[:3])))
    if _sp_hit_js:
        problems.append('导出层还有 %d 张图跨景点共用（前端看得见，如 %s）→ '
                        'python tools/drop_gallery_imgs.py && python tools/export_db.py'
                        % (len(_sp_hit_js),
                           '；'.join('%s ← %s' % ('/'.join(ks[:2]), b)
                                     for ks, b in _sp_hit_js[:3])))
except Exception as e:
    problems.append('跨景点共用图校验失败（%s）' % e)

# 37) 简介/长介绍开头在给行政区划下定义（「绵山镇，是…下辖的一个乡镇级行政单位」）
#     景点名常常同时是乡镇/街道/县的名字，维基对这些名字只有行政区词条，
#     按名字命中后卡面上就写成了志书条目。处理决定记在
#     data/admin_desc_ledger.json（kept = 同名同地、确无更好稿源；其余已换稿或撤稿）。
#     这条守两件事：
#       ① 判据本身别被改坏（正反例自检）；
#       ② 讲的是**另一个名字**的行政区（飞天山 ← 桥口镇）、或**层级对不上**
#          （山体景点 ← 街道/市辖区）的东西不许留在库里。
try:
    sys.path.insert(0, os.path.join(ROOT, 'tools'))
    from place_guard import admin_subject, strip_admin, village_list   # noqa: E402
    _adm_selftest = (
        admin_subject('绵山镇，是中华人民共和国山西省晋中市介休市下辖的一个乡镇级行政单位。') == '绵山镇'
        and admin_subject('鲅（bà）鱼圈区是中华人民共和国辽宁省营口市所辖的一个市辖区。') == '鲅鱼圈区'
        and admin_subject('千山区是辽宁省鞍山市下辖的一个市辖区，原名旧堡区。') == '千山区'
        and admin_subject('包拉温都蒙古族乡是中华人民共和国吉林省白城市通榆县下辖的一个民族乡。')
            == '包拉温都蒙古族乡'
        and admin_subject('大别山为中国鄂、豫、皖三省交界处的一座山脉。') is None
        and admin_subject('西安城墙，位于陕西省西安市中心区，始建于明洪武年间。') is None
        and strip_admin('包拉温都蒙古族乡') == '包拉温都')
    if not _adm_selftest:
        problems.append('行政区划简介判定自检失败（正反例判定不对）—— 闸门已失效')

    _adm_spots = json.load(io.open(os.path.join(ROOT, 'data', 'spots_uniq.json'),
                                  encoding='utf-8'))
    _adm_cnt = {}
    for _s in _adm_spots:
        _adm_cnt[_s['name']] = _adm_cnt.get(_s['name'], 0) + 1
    _adm_dup = {n for n, c in _adm_cnt.items() if c > 1}
    _adm_desc = json.load(io.open(os.path.join(ROOT, 'data', 'desc_db.json'), encoding='utf-8'))
    _adm_long = json.load(io.open(os.path.join(ROOT, 'data', 'long_db.json'), encoding='utf-8'))
    _adm_ledger_path = os.path.join(ROOT, 'data', 'admin_desc_ledger.json')
    _adm_ledger = (json.load(io.open(_adm_ledger_path, encoding='utf-8'))
                   if os.path.exists(_adm_ledger_path) else {})
    _adm_bad, _adm_todo, _adm_long_bad = [], [], []
    _adm_village_bad = []
    for _s in _adm_spots:
        _k = ('%s|%s|%s' % (_s['prov'], _s['city'], _s['name'])
              if _s['name'] in _adm_dup else _s['name'])
        _e = _adm_desc.get(_k)
        _t = _e[0] if isinstance(_e, list) else (_e or '')
        _sub = admin_subject(_t)
        if _sub:
            _base = strip_admin(_sub)
            _belongs = bool(_base) and (_base == _s['name'] or _base in _s['name']
                                        or _s['name'] in _base)
            _level_ok = (_s.get('t') == 'town'
                         or not re.search(r'(?:街道|市辖区|区|县|县级市|市)$', _sub))
            _verdict = (_adm_ledger.get(_k) or {}).get('action')
            if not (_belongs and _level_ok):
                (_adm_bad if _verdict else _adm_todo).append('%s ← %s' % (_k, _sub))
        if admin_subject(_adm_long.get(_k, '')):
            _adm_long_bad.append(_k)
        elif village_list(_adm_long.get(_k, '')):
            # 长介绍整段是「关村、壶口村、小罗村…」这种村级名录：
            # 历史沿革读出来是一串村名，游客零收益，工具会直接删。
            _adm_village_bad.append(_k)
    if _adm_todo:
        problems.append('简介是行政区划定义且没处理过 %d 处（如 %s）→ '
                        'python tools/fix_admin_desc.py'
                        % (len(_adm_todo), '；'.join(_adm_todo[:3])))
    if _adm_bad:
        problems.append('简介仍挂在别的行政区名下 %d 处（如 %s）→ '
                        'python tools/fix_admin_desc.py --force'
                        % (len(_adm_bad), '；'.join(_adm_bad[:3])))
    if _adm_long_bad:
        problems.append('长介绍开头即行政区划定义 %d 处（如 %s）→ '
                        'python tools/fix_admin_desc.py'
                        % (len(_adm_long_bad), '、'.join(_adm_long_bad[:3])))
    if _adm_village_bad:
        problems.append('长介绍是村级行政区划名录 %d 处（如 %s）→ '
                        'python tools/fix_admin_desc.py'
                        % (len(_adm_village_bad), '、'.join(_adm_village_bad[:3])))
except Exception as e:
    problems.append('行政区划简介校验失败（%s）' % e)

# 37) 景点名里不许残留编辑记号
#     「日月潭（部分）」是写稿时标注「这条只写一部分」的记号，被当成景点名
#     一直挂到线上：卡片、面包屑、3D 场景标题、aria-label 全印着「日月潭（部分）」。
#     这类记号只有几个固定写法，判据只认它们；括号里是地名/别名的（日月潭（南投））
#     属于合法限定，不能误伤。
#     实测来源：台湾嘉义那处的主图标题是《嘉義市區夜景鳥瞰》，本身就与日月潭无关，
#     名字和图同时对不上，等于一条记录两处错 —— 已按图正名为「嘉义市区夜景」。
_NAME_RESIDUE = re.compile(r'[（(](?:部分|待补|略|编辑|未完|待定|续)[)）]')


def _name_residue(name):
    """景点名里的编辑记号；None 表示干净。"""
    m = _NAME_RESIDUE.search(name or '')
    return m.group(0) if m else None


try:
    # 自检：规则要真能判，也要真不误伤（否则改坏了正则成了摆设）
    _nr_selftest = (_name_residue('日月潭（部分）') == '（部分）'
                    and _name_residue('日月潭（南投）') is None
                    and _name_residue('嘉义市区夜景') is None
                    and _name_residue('故宫(待补)') == '(待补)')
    if not _nr_selftest:
        problems.append('景点名编辑记号判据自检失败（正则或函数被改坏）')
    _nr_spots = json.load(io.open(os.path.join(ROOT, 'data', 'spots_uniq.json'),
                                  encoding='utf-8'))
    _nr_bad = ['%s/%s/%s' % (s.get('prov', ''), s.get('city', ''), s['name'])
               for s in _nr_spots if _name_residue(s['name'])]
    if _nr_bad:
        problems.append('景点名残留编辑记号 %d 处（如 %s）→ 用 tools/rename_spots.py 正名'
                        % (len(_nr_bad), '；'.join(_nr_bad[:3])))
except Exception as e:
    problems.append('景点名编辑记号校验失败（%s）' % e)

# 38) 坐标必须落在本职省级行政区界内
#     第 10 项只守"在国境之内"：坐标跑到内蒙古，对「江苏南通的狼山」来说照样在国境内，
#     巡检一声不响，用户点开小地图看到的是戈壁。2026-12-09 用省界外包框量了一遍，
#     817 条坐标里 34 条错位：30 条标在别的省（「天池」在朝鲜、「墨江」在蒙古、
#     「太平街」在南京），
#     另有 4 条查不到本省市同名地点，已删坐标改走"没有图"的降级路径。
try:
    _cb_src = io.open(os.path.join(JS, 'coords-db.js'), encoding='utf-8').read()
    _cb_head = _cb_src.index('export const COORD_DB')
    _cb_db = json.loads(_cb_src[_cb_src.index('{', _cb_head):_cb_src.rindex('}') + 1])
    _cb_spots = json.load(io.open(os.path.join(ROOT, 'data', 'spots_uniq.json'), encoding='utf-8'))
    _cb_bad, _cb_known = [], set()
    for s in _cb_spots:
        k3 = '%s|%s|%s' % (s['prov'], s['city'], s['name'])
        v = _cb_db.get(k3) or _cb_db.get(s['name'])
        if not v:
            continue
        _cb_known.add(s['prov'])
        if not geo_bounds.inside(s['prov'], v[0], v[1]):
            _cb_bad.append('%s/%s/%s(%.2f,%.2f)' % (s['prov'], s['city'], s['name'], v[0], v[1]))
    if _cb_bad:
        problems.append('坐标标在本省界外 %d 处（如 %s）→ python tools/audit_coords.py --fix'
                        % (len(_cb_bad), '、'.join(_cb_bad[:3])))
    _cb_nobox = sorted(_cb_known - set(geo_bounds.BOX))
    if _cb_nobox:
        problems.append('有坐标的省份没在 geo_bounds.BOX 里登记 %s（新省份要补外接矩形）'
                        % '、'.join(_cb_nobox[:5]))
except Exception as e:
    problems.append('坐标省界校验失败（%s）' % e)

# 39) 景点卡片图必须是 640 宽 WebP 变体，且变体齐全
#     卡片图只有 170px 高、宽 280~400 CSS px，却一直引用 800px 的 JPEG 原图
#     （中位 84KB）：南京一层 12 张卡 930KB，比整个省网格（617KB）还重。
#     改走 img/card/<stem>.webp 后同样的画面 -51%。前端映射只看路径
#     （img/baike/x.jpg → img/card/x.webp），**不随包下发清单** —— 所以
#     「变体是否齐全」只能在这里守：漏一张就是一次 404 + 退回原图（能看，但白回退）。
#     变体被误删、被别的脚本按原图覆写、或编码参数被改大，都要在这里报出来。
#     2026-12-11 起每张 640 变体还必须有 320 小档（1x 屏走 srcset 取它，
#     见 js/img-srcset.js）：少了它 1x 屏不是"多下点字节"，而是直接 404。
try:
    cw_imgs = js_obj(os.path.join(JS, 'spot-images-db.js'), 'SPOT_IMAGES_DB')
    cw_ledger_path = os.path.join(ROOT, 'data', 'card_webp.json')
    cw_ledger = json.load(io.open(cw_ledger_path, encoding='utf-8')) if os.path.exists(cw_ledger_path) else {}
    if not cw_ledger:
        problems.append('data/card_webp.json 读不到（跑 python tools/card_webp.py 生成）')
    cw_missing, cw_stale, cw_fat, cw_nowebp = [], [], [], []
    cw_small_missing, cw_small_bad = [], []
    cw_seen = set()
    for v in cw_imgs.values():
        u = v[0] if isinstance(v, list) else None
        if not (isinstance(u, str) and u.startswith('img/baike/') and u.endswith('.jpg')):
            continue
        rel = 'img/card/' + os.path.basename(u)[:-4] + '.webp'
        if rel in cw_seen:
            continue
        cw_seen.add(rel)
        abs_p = os.path.join(ROOT, rel.replace('/', os.sep))
        if not os.path.exists(abs_p):
            cw_missing.append(u)
            continue
        meta = cw_ledger.get(rel)
        if not meta or meta.get('src') != u:
            cw_stale.append(rel)
        w = _webp_w(abs_p)
        if w is None or w > 640:
            cw_nowebp.append('%s(%s)' % (rel, w))
        n = os.path.getsize(abs_p)
        # 90KB 是编码目标；少数满屏细节的照片（密林、石壁）到 q48 仍压不下去，
        # 2026-12-09 实测最大 120KB（1 张）。守 130KB 是"这不是按 640/q70 编出来的"。
        if n > 130 * 1024:
            cw_fat.append('%s %dKB' % (rel, n // 1024))
        # 320 小档：前端 srcset 会在 1x 屏上选它，缺一张就是一次 404。
        # 账本里 small.p 必须与路径推导一致 —— 前端不读账本，只按 "-320.webp" 拼。
        small_rel = rel[:-len('.webp')] + '-320.webp'
        small_abs = os.path.join(ROOT, small_rel.replace('/', os.sep))
        if not os.path.exists(small_abs):
            cw_small_missing.append(small_rel)
        elif (meta or {}).get('small', {}).get('p') != small_rel:
            cw_small_bad.append('%s(账本 %s)' % (small_rel, (meta or {}).get('small', {}).get('p')))
        else:
            sw = _webp_w(small_abs)
            if sw != 320:
                cw_small_bad.append('%s 宽 %s（应 320）' % (small_rel, sw))
    if cw_missing:
        problems.append('卡片图缺 WebP 变体 %d 张（如 %s）→ python tools/card_webp.py'
                        % (len(cw_missing), '、'.join(cw_missing[:3])))
    if cw_stale:
        problems.append('卡片变体在账本里对不上源图 %d 张（如 %s）→ python tools/card_webp.py --force'
                        % (len(cw_stale), '、'.join(cw_stale[:3])))
    if cw_nowebp:
        problems.append('卡片变体宽度超过 640 或不是 WebP %d 张（如 %s）'
                        % (len(cw_nowebp), '、'.join(cw_nowebp[:3])))
    if cw_fat:
        problems.append('卡片变体单张超过 130KB %d 张（如 %s）→ 检查 TARGET_W/QUALITY'
                        % (len(cw_fat), '、'.join(cw_fat[:3])))
    if cw_small_missing:
        problems.append('卡片图缺 320 小档 %d 张（如 %s）→ python tools/card_webp.py'
                        '（1x 屏的 srcset 会选它，缺了就是 404）'
                        % (len(cw_small_missing), '、'.join(cw_small_missing[:3])))
    if cw_small_bad:
        problems.append('卡片图 320 小档宽度/账本对不上 %d 张（如 %s）→ python tools/card_webp.py --force'
                        % (len(cw_small_bad), '、'.join(cw_small_bad[:3])))
except Exception as e:
    problems.append('卡片图变体校验失败（%s）' % e)

# 40) 长介绍讲的必须是本地这一处，不是境外的同名事物
#     维基按标题给正文，景点名与境外事物同名就串味：常德「诗墙」拿到荷兰莱顿的
#     诗墙、抚州「梦湖」拿到月球月海、烟台「长岛」拿到纽约长岛、河池「水晶宫」
#     拿到 1851 年伦敦的水晶宫、榆林「波浪谷」拿到美国犹他州的 The Wave。
#     首句闸门（mismatch，只看 80 字、只认「位于/是 + 国名」）对这类开篇全放行。
#     判定拆两层：place_guard.foreign_signal 出候选（会误报边境/涉外题材），
#     data/long_subject_judge.json 逐条裁定。这条守三件事：
#       ① 信号本身没被改坏（正例必须报、有本地证据的反例必须不报）；
#       ② 候选集里没有漏审的条目（新抓的条文进来就得有人裁定）；
#       ③ 已裁定的确实落地了（refetch 的换稿到位、drop 的撤掉了且记了拉黑理由）。
try:
    sys.path.insert(0, os.path.join(ROOT, 'tools'))
    from place_guard import foreign_signal                        # noqa: E402
    import audit_long_subject as _als                             # noqa: E402
    _fs_pos = (
        foreign_signal('1979年大峡谷被列入世界遗产。目前由美国大峡谷国家公园管理。',
                       [('海南', '五指山')])
        and foreign_signal('梦湖是位于月球正面东北部最大的月海，月面坐标38.0°N 29.9°E。',
                           [('江西', '抚州')])
        and foreign_signal('诗墙项目部分由莱顿市的基金会资助。', [('湖南', '常德')])
    )
    # 反例：正文里有本地证据，同一段提到日本也不算境外题材
    _fs_neg = foreign_signal('卢沟桥位于北京市丰台区，1937年日本在此发动全面侵华战争。',
                             [('北京', '北京')])
    if not (_fs_pos and not _fs_neg):
        problems.append('长介绍境外题材判定自检失败 —— 信号已失效')
    _lg_bad = _als.violations()
    if _lg_bad:
        problems.append('长介绍主体裁定与数据不一致 %d 处（%s）→ python tools/fix_long_subject.py，'
                        '或在 data/long_subject_judge.json 补裁定'
                        % (len(_lg_bad), '；'.join(_lg_bad[:3])))
except Exception as e:
    problems.append('长介绍境外题材校验失败（%s）' % e)

# 41) 别名表（data/spot_alias.json）：俗称换正式词条名的那张表
#     百科 openapi 是「词条卡片」接口，只认精确标题、不做模糊搜索，所以
#     「鸟巢水立方」「鸽子窝」「室韦」这类俗称永远返回空 —— 截至 2026-12-10
#     有 253 处景点因此一直没有简介，卡片上只能显示 lexicon.expandDesc 的套话。
#     别名只换检索词，**词条返回后照样要过城市/省份闸门**（否则「文山老君山」
#     会被精确命中到洛阳那座、「哈密鸣沙山」会命中敦煌）。
#     这条守的是「表本身没烂」：键必须对应真实景点、值不能空，
#     而且同一个词条名不许发给两座不同城市的景点（那至少有一处是错的）。
try:
    _al_raw = json.load(io.open(os.path.join(ROOT, 'data', 'spot_alias.json'),
                                encoding='utf-8'))
    _al = _al_raw.get('items')
    if not isinstance(_al, dict):
        problems.append('data/spot_alias.json 结构不对（缺 items 字典）')
    else:
        _al_spots = json.load(io.open(os.path.join(ROOT, 'data', 'spots_uniq.json'),
                                      encoding='utf-8'))
        # 景点清单里真实存在的键：唯一景点存裸名，重名景点存「省|市|名」
        _al_names = {}
        for _s in _al_spots:
            _al_names.setdefault(_s['name'], set()).add((_s.get('prov', ''), _s.get('city', '')))
        _al_dups = {n for n, k in _al_names.items() if len(k) > 1}

        def _alias_key_ok(k):
            p = k.split('|')
            if len(p) == 3:
                return (p[0], p[1]) in _al_names.get(p[2], set())
            return k in _al_names and k not in _al_dups

        _al_ghost = [k for k in _al if not _alias_key_ok(k)]
        _al_empty = [k for k, v in _al.items() if not (isinstance(v, str) and v.strip())]
        _al_owner = {}
        for _k, _v in _al.items():
            if isinstance(_v, str) and _v.strip():
                _al_owner.setdefault(_v.strip(), []).append(_k)
        _al_shared = ['%s ← %s' % (v, '、'.join(ks)) for v, ks in _al_owner.items()
                      if len(ks) > 1]
        # 自检：把一条别名改成不存在的地名，上面两条必须报出来（防空转）
        _al_selfcheck = (
            (not _alias_key_ok('不存在省|不存在市|不存在的景点'))
            and (_alias_key_ok(sorted(_al)[0]) if _al else True))
        if _al_ghost:
            problems.append('别名表挂着列表里没有的景点 %d 个（如 %s）→ 景点改名后残留'
                            % (len(_al_ghost), '、'.join(_al_ghost[:3])))
        if _al_empty:
            problems.append('别名表有空词条 %d 条（如 %s）'
                            % (len(_al_empty), '、'.join(_al_empty[:3])))
        if _al_shared:
            problems.append('别名表把同一个词条名发给多处景点 %d 条（%s）—— 至少有一处会讲错'
                            % (len(_al_shared), '；'.join(_al_shared[:2])))
        if not _al_selfcheck:
            problems.append('别名表自检失败 —— 键判定已失效，上面的检查是空转')
except Exception as e:
    problems.append('别名表校验失败（%s）' % e)

# 42) 导出的卡片/封面变体不许带左右纯白条
#     一批百科/图搜图是拼版或带白框的扫描件：主体居中、两侧留一圈纯白。
#     缩到 640 宽之后那圈白就变成卡片上的一条白条（可见，且与旁边的图并排
#     时格外突兀）。2026-12-10 实测 2271 张变体里有 9 张带 13~67px 的白边
#     （含南通城市封面右侧 67px）。
#     修法在生成端：tools/img_trim.py 先裁后缩，card_webp / cover_webp 都接
#     了同一套判据。这条守的是「导出层不再出现」，顺带跑一次判据自检 ——
#     判据被改松成「亮一点就算白边」时，自检的渐变天空反例会立刻报红。
try:
    try:
        from PIL import Image as _PILImage                        # noqa: F401
        sys.path.insert(0, os.path.join(ROOT, 'tools'))
        import img_trim as _trim                                   # noqa: E402
    except ImportError:
        _trim = None
    if _trim is not None:
        # 判据自检：合成正反例（渐变天空 / 纯黑粗边不能被当成白边）
        _bad_dirs = []
        _buf = bytearray()
        for _y in range(200):
            _v = 200 + int(55 * _y / 199)
            _buf += bytes((_v, _v, _v)) * 640
        _sky = _PILImage.frombytes('RGB', (640, 200), bytes(_buf))
        if any(_trim.trim_uniform_white(_sky)):
            problems.append('裁白边判据把「渐变天空」当成白边了（%s）—— 会砍掉照片的天'
                            % (_trim.trim_uniform_white(_sky),))
        for _dir in ('img/card', 'img/cover'):
            _abs_dir = os.path.join(ROOT, _dir.replace('/', os.sep))
            if not os.path.isdir(_abs_dir):
                continue
            for _f in sorted(os.listdir(_abs_dir)):
                if not _f.endswith('.webp'):
                    continue
                try:
                    _im = _PILImage.open(os.path.join(_abs_dir, _f))
                    _box = _trim.trim_uniform_white(_im)
                except Exception:
                    continue
                if _box[0] or _box[2]:
                    _bad_dirs.append('%s/%s(L%d R%d)' % (_dir, _f, _box[0], _box[2]))
        if _bad_dirs:
            problems.append('卡片/封面变体带左右纯白条 %d 张（如 %s）→ python tools/card_webp.py --force'
                            ' && python tools/cover_webp.py --force'
                            % (len(_bad_dirs), '、'.join(_bad_dirs[:3])))
except Exception as e:
    problems.append('卡片/封面白边校验失败（%s）' % e)

# 43) 主图主体：图题讲的是城市/车站/示意图的，必须逐条裁定
#     抓主图走 360 图搜的严格档，它只校验尺寸、不校验图讲的是谁，于是
#     「金丝峡←商洛市天际线」「五龙河←十堰火车站」「梅力更←包头市行政区图」
#     这类图带着 conf=3 落库。地名正好是本市的，第 27 项一条都报不出来 ——
#     只有把图题读进去才知道图里不是这处风景。
#     摆在 tools/audit_main_subject.py 的三条判据里（非照片 / 城市设施 / 城市全景），
#     图题里出现景点名本身的放行（「李子坝站轻轨穿楼」讲的就是李子坝）。
#     候选必须逐条裁定在 data/img_subject_judge.json：replaced 要能在库里对上，
#     dropped 要真的不在了 —— 否则裁定只是写在纸上。
try:
    sys.path.insert(0, os.path.join(ROOT, 'tools'))
    import audit_main_subject as _subj                          # noqa: E402
    if not _subj.selftest():
        problems.append('主图主体判据自检失败（正反例判定不对）—— 闸门已失效')
    _subj_open = [c[0] for c in _subj.candidates()]
    if _subj_open:
        problems.append('主图图题讲的是城市/车站/示意图、还没裁定 %d 处（如 %s）'
                        '→ python tools/audit_main_subject.py --sheet x.jpg 看一遍，'
                        '再 python tools/fix_main_subject.py（换图）或 --drop（撤图）'
                        % (len(_subj_open), '、'.join(_subj_open[:3])))
    _subj_judge = json.load(io.open(os.path.join(ROOT, 'data', 'img_subject_judge.json'),
                                    encoding='utf-8'))
    _subj_img = json.load(io.open(os.path.join(ROOT, 'data', 'img_db.json'), encoding='utf-8'))
    _subj_bad = []
    for _k, _r in _subj_judge.items():
        _act = _r.get('action')
        _e = _subj_img.get(_k)
        if _act == 'replaced':
            if not _e or _e.get('t') != _r.get('title') or _e.get('src') != 'baike-fix':
                _subj_bad.append('%s（裁定换了图，库里对不上）' % _k)
        elif _act == 'dropped':
            if _e:
                _subj_bad.append('%s（裁定撤图，库里还在）' % _k)
        else:
            _subj_bad.append('%s（未知裁定 %r）' % (_k, _act))
    if _subj_bad:
        problems.append('主图主体裁定没有落地 %d 条（%s）'
                        % (len(_subj_bad), '、'.join(_subj_bad[:3])))
except Exception as e:
    problems.append('主图主体校验失败（%s）' % e)

# 44) 资产闭合：img/ 下每个文件都得追到引用或账本
#     抓图/换图/改名会留下三类垃圾：旧主图、被撤景点的图、按旧主图文件名派生
#     出来的 card/thumb 变体。它们谁都不会再被请求，但会一直躺在仓库里 ——
#     2026-12-11 实测 289 个、10.5MB。更麻烦的是巡检与审计顺着 img_db 读到的
#     记录会比实际能上线的多，判断"这处有没有主图"时容易看走眼。
#     判据在 tools/gc_assets.py（运行时引用 + 在用的变体源图 + img_db 原图及其
#     缩略图 + 封面缓存，四条都认才算"有人要"）；这条守两件事：
#       · 现在没有孤儿（新引入的抓取/换图流程漏了清理会立刻报出来）
#       · manifest 里记着"已删"的文件不该又出现在磁盘上（从 git 恢复旧文件后
#         忘了重新判一遍，就属于这种漂移）
try:
    sys.path.insert(0, os.path.join(ROOT, 'tools'))
    import gc_assets as _gc                                        # noqa: E402
    if not _gc.selftest():
        problems.append('资产闭合判据自检失败（引用的图被判成孤儿了）—— 下面的检查是空转')
    _gc_cand, _gc_keep = _gc.audit()
    if _gc_cand:
        problems.append('img/ 下有没人引用的孤儿文件 %d 个、%.2f MB（如 %s）'
                        '→ python tools/gc_assets.py 看清单，确认后 --apply'
                        % (len(_gc_cand), sum(s for _, s in _gc_cand) / 1048576,
                           '、'.join(p for p, _ in _gc_cand[:3])))
    _gc_man = os.path.join(ROOT, 'data', 'img_gc.json')
    if os.path.exists(_gc_man):
        _gc_back = [d['p'] for d in json.load(io.open(_gc_man, encoding='utf-8'))['deleted']
                    if os.path.exists(os.path.join(ROOT, d['p'].replace('/', os.sep)))]
        if _gc_back:
            problems.append('manifest 记着已删、磁盘上又回来了 %d 个（如 %s）→ '
                            '要么重新跑 python tools/gc_assets.py --apply，要么把它们从账本里销账'
                            % (len(_gc_back), '、'.join(_gc_back[:3])))
except Exception as e:
    problems.append('资产闭合校验失败（%s）' % e)

# 45) 3D 屏必须有键盘入口
#     这一屏原来只有一个入口「点击画面」——一个不可聚焦的 div，而指针锁必须由
#     一次真实点击授权。纯键盘/读屏用户进来之后 Tab 只到页头三颗按钮、回车空格
#     全无反应，画布还是 aria-hidden 的，等于整屏对他们不存在（2026-12-12 实测）。
#     入口靠三处配合：index.html 里那颗可聚焦按钮、app.js 里拦 keydown 进键盘漫游、
#     roam.js 里 keyboardMode 放行移动。任何一处被删掉都会表现为"按钮点了没反应"，
#     而 DOM 还在、样式也对 —— 只读代码看不出来，所以在这里守死。
try:
    _idx = io.open(os.path.join(ROOT, 'index.html'), encoding='utf-8').read()
    _app = io.open(os.path.join(JS, 'app.js'), encoding='utf-8').read()
    _roam = io.open(os.path.join(JS, 'roam.js'), encoding='utf-8').read()
    _rb = re.search(r'<button[^>]*id="roam-start"[^>]*>(.*?)</button>', _idx, re.S)
    if not _rb:
        problems.append('3D 屏没有键盘入口（index.html 里找不到 #roam-start 按钮）'
                        '—— 键盘用户进到这一屏后无路可走')
    else:
        if 'aria-label' not in _rb.group(0):
            problems.append('#roam-start 没有可访问名（读屏只会念「按钮」）')
        # 锁屏层本身不可聚焦，按钮必须是它的子节点，否则显示时点不到
        if not re.search(r'id="lock-mask".*?id="roam-start"', _idx, re.S):
            problems.append('#roam-start 不在 #lock-mask 里（锁屏层显示时按钮会被挡住）')
    for _need, _body, _fname, _why in (
            ("roam-start", _app, 'app.js', '按钮没接线'),
            ("keyboardMode", _app, 'app.js', '没有键盘漫游这个态'),
            ("keyboardMode", _roam, 'roam.js', '移动/环视没放行键盘模式'),
            ("ArrowLeft", _roam, 'roam.js', '方向键不环视'),
    ):
        if _need not in _body:
            problems.append('键盘漫游链路断了：%s 里没有 %s（%s）' % (_fname, _need, _why))
    # 键盘模式下必须拦默认行为，否则方向键会把整屏顶上去、空格会"点"聚焦的按钮
    if not re.search(r'keyboardMode\s*&&\s*/[^\n]*Arrow[^\n]*\.test\(e\.code\)'
                     r'\)\s*\{[^}]*preventDefault\(\)', _app):
        problems.append('键盘漫游没有拦住方向键/空格的默认行为（页面会被顶上去）')
except Exception as e:
    problems.append('3D 键盘入口校验失败（%s）' % e)

# 46) 坐标补齐的两本账不能自相矛盾
#     缺口坐标由 tools/fill_missing_coords.py 按 1 条/秒 慢慢补，两个账本决定
#     下一轮还查不查：coords_tried.json（判定"这地方没有"）与
#     coords_nb_review.json（逐条否决理由）。它们和坐标库必须互斥 ——
#     同一个键既说"没有"又已在库里，下一轮会跳过重查、巡检也说不清谁对；
#     review 里少了理由则无人知道当初为什么否，等于把可疑数据一起冻住。
#     （2026-12-12 第一次批量补齐，223 条新坐标，来源记 osm-nb。）
try:
    _ld_spots = json.load(io.open(os.path.join(ROOT, 'data', 'spots_uniq.json'), encoding='utf-8'))
    _ld_dups = {n for n in {s['name'] for s in _ld_spots}
                if sum(1 for x in _ld_spots if x['name'] == n) > 1}
    _ld_keys = set()
    for _s in _ld_spots:
        _ld_keys.add('%s|%s|%s' % (_s['prov'], _s['city'], _s['name'])
                     if _s['name'] in _ld_dups else _s['name'])
    _ld_src = io.open(os.path.join(JS, 'coords-db.js'), encoding='utf-8').read()
    _ld_h = _ld_src.index('export const COORD_DB')
    _ld_coord = json.loads(_ld_src[_ld_src.index('{', _ld_h):_ld_src.rindex('}') + 1])
    _ld_tried = json.load(io.open(os.path.join(ROOT, 'data', 'coords_tried.json'), encoding='utf-8'))
    _ld_review = {}
    _ld_review_path = os.path.join(ROOT, 'data', 'coords_nb_review.json')
    if os.path.exists(_ld_review_path):
        _ld_review = json.load(io.open(_ld_review_path, encoding='utf-8'))
    _ld_both = sorted(set(_ld_tried) & set(_ld_coord))
    if _ld_both:
        problems.append('坐标账本自相矛盾：%d 个键既记着"没查到"又已有坐标（如 %s）'
                        '→ 从数据/coords_tried.json 里删掉这些键'
                        % (len(_ld_both), '、'.join(_ld_both[:3])))
    _ld_ghost = sorted(k for k in _ld_tried if k not in _ld_keys)
    if _ld_ghost:
        problems.append('data/coords_tried.json 里有 %d 个键对不上景点表（改名/删景点后的残键，'
                        '如 %s）→ 停用这些键，否则景点改名后会被永久跳过'
                        % (len(_ld_ghost), '、'.join(_ld_ghost[:3])))
    _ld_noreason = sorted(k for k, v in _ld_review.items()
                          if not (isinstance(v, dict) and v.get('d') and v.get('why')))
    if _ld_noreason:
        problems.append('坐标否决记录缺"什么时候/为什么" %d 条（如 %s）'
                        % (len(_ld_noreason), '、'.join(_ld_noreason[:3])))
    # 理由必须是一个能看懂的理由码。旧实现只在"有个候选得分 > 0"时才记理由，
    # 于是全体被否时一律写 no-hit —— 878 条账本全是 no-hit，等于没记账。
    _ld_okwhy = {'bbox', 'prov', 'type', 'far', 'other-city', 'city', 'name', 'no-hit'}
    # 只验否决记录：采用记录的 why 是来历串（结果名|省/县|距离|OSM 类别），不是理由码
    _ld_badwhy = sorted(k for k, v in _ld_review.items()
                        if isinstance(v, dict) and v.get('why') and not v.get('ok')
                        and v['why'].split(':')[0].split('?')[0] not in _ld_okwhy)
    if _ld_badwhy:
        problems.append('坐标否决记录里有看不懂的理由码 %d 条（如 %s=%s）'
                        % (len(_ld_badwhy), _ld_badwhy[0], _ld_review[_ld_badwhy[0]].get('why')))
    # 每条补齐坐标都要能追到"哪天、哪个候选、凭什么进来"。没有采用记录就等于来历不明，
    # 事后复核只能把这批请求重打一遍（192 条约 4 分钟一次）。
    _ld_nbrec = {k: v for k, v in _ld_review.items() if isinstance(v, dict) and v.get('ok')}
    _ld_nocoord = sorted(k for k, v in _ld_coord.items()
                         if len(v) > 2 and v[2] == 'osm-nb' and not _ld_nbrec.get(k))
    if _ld_nocoord:
        problems.append('补齐坐标缺采用记录 %d 条（如 %s）→ 跑 fill_missing_coords.py --recheck '
                        '补账，或把这些坐标撤掉' % (len(_ld_nocoord), '、'.join(_ld_nocoord[:3])))
    _ld_okghost = sorted(k for k in _ld_nbrec if k not in _ld_coord)
    if _ld_okghost:
        problems.append('采用记录指向的坐标不在库里 %d 条（如 %s）→ 坐标被撤了而账本没跟着改'
                        % (len(_ld_okghost), '、'.join(_ld_okghost[:3])))
    # 闸门自检：理由码表在这个文件里抄了一份，新增一个码却忘了同步，账本会悄悄
    # 回到"全是 no-hit"的老样子。这里用工具里的表反查一遍，并验 pick_reason 的取舍。
    from fill_missing_coords import REASON_RANK, pick_reason, reason_rank   # noqa: E402
    _ld_only_tool = sorted(set(REASON_RANK) - _ld_okwhy)
    if _ld_only_tool:
        problems.append('fill_missing_coords 新增了理由码 %s，本文件的 _ld_okwhy 没跟着加'
                        % '、'.join(_ld_only_tool))
    for _a, _b, _want, _desc in (
            ('name:外滩', 'bbox', 'bbox', '出了省界比"没同名结果"更说明问题'),
            ('bbox', 'name:外滩', 'bbox', '先到的强理由不能被后来的弱理由盖掉'),
            (None, 'far:40km', 'far:40km', '没有旧理由时直接采用'),
            ('prov:山东省', '', 'prov:山东省', '空理由不能把已有理由清掉'),
    ):
        if pick_reason(_a, _b) != _want:
            problems.append('理由取舍不对（%s）：pick_reason(%r, %r)=%r，应为 %r'
                            % (_desc, _a, _b, pick_reason(_a, _b), _want))
    if reason_rank('city?xx') != 5 or reason_rank('no-hit') <= 5:
        problems.append('理由序位不对：city? 应排在 name 之前，no-hit 应排在全部理由之后')
except Exception as e:
    problems.append('坐标账本校验失败（%s）' % e)

# 47) 同一处地方被数两遍：去重账本必须落地，同城不许有两段一字不差的简介
#     景点列表是手写的，同一处景观换个叫法就多一条 ——「大竹海」与「安吉竹海」
#     都是安吉的中国大竹海，湖州列表里并排两张卡；「天池」与「天山天池」都是
#     博格达峰下那座湖，还分属两座城市。这类重复不报错、页面也正常，只是
#     同一处风景被数了两次、点进去各有各的资料。三道具：
#       a) 账本里 drop 的名字不许再出现在景点列表里（也不许留着内容键）；
#       b) move 的景点只能挂在目标城市；
#       c) 同一城市两处不同景点不许共用同一段简介正文（≥30 字，机器判据）。
try:
    _dd_man = json.load(io.open(os.path.join(ROOT, 'data', 'spot_dedupe.json'),
                                encoding='utf-8'))
    _dd_items = [x for x in _dd_man.get('items', []) if isinstance(x, dict)]
    _dd_spots = json.load(io.open(os.path.join(ROOT, 'data', 'spots_uniq.json'),
                                  encoding='utf-8'))
    _dd_where = {}
    for _s in _dd_spots:
        _dd_where.setdefault(_s['name'], set()).add('%s|%s' % (_s['prov'], _s['city']))
    _dd_desc = json.load(io.open(os.path.join(ROOT, 'data', 'desc_db.json'), encoding='utf-8'))
    _dd_long = json.load(io.open(os.path.join(ROOT, 'data', 'long_db.json'), encoding='utf-8'))
    _dd_img = json.load(io.open(os.path.join(ROOT, 'data', 'img_db.json'), encoding='utf-8'))

    _dd_back, _dd_wrong, _dd_left = {}, [], []
    # 被「顶替」掉的那条与 drop 同等对待：列表和内容键都不该留下
    _dd_gone = set()
    for _x in _dd_items:
        if _x.get('action') == 'drop' and _x.get('name'):
            _dd_gone.add(_x['name'])
        if _x.get('replace'):
            _dd_gone.add(_x['replace'])
    for _x in _dd_items:
        _n = _x.get('name')
        if not _n:
            continue
        if _x.get('action') == 'drop':
            if _n in _dd_where:
                _dd_back[_n] = '%s（仍挂在 %s）' % (_n, '、'.join(sorted(_dd_where[_n])))
        elif _x.get('action') == 'move':
            _want = {_x['to']}
            _have = _dd_where.get(_n, set())
            if _have != _want:
                _dd_wrong.append('%s（应在 %s，实际 %s）'
                                 % (_n, _x['to'], '、'.join(sorted(_have)) or '不在列表里'))
    for _n in sorted(_dd_gone):
        if _n in _dd_where:
            _dd_back[_n] = '%s（仍挂在 %s）' % (_n, '、'.join(sorted(_dd_where[_n])))
        if _n in _dd_desc or _n in _dd_long or _n in _dd_img:
            _dd_left.append('%s（简介/长介绍/主图还留着）' % _n)
    if _dd_back:
        problems.append('去重账本里删掉的景点又回到列表 %d 个（%s）→ 同一处地方会被数两遍'
                        % (len(_dd_back), '；'.join(list(_dd_back.values())[:3])))
    if _dd_left:
        problems.append('删掉的景点还留着内容键 %d 个（%s）→ python tools/dedupe_spots.py'
                        % (len(_dd_left), '、'.join(_dd_left[:3])))
    if _dd_wrong:
        problems.append('去重账本里挪过城市的景点没挪到位 %d 个（%s）→ python tools/dedupe_spots.py'
                        % (len(_dd_wrong), '；'.join(_dd_wrong[:3])))

    # c) 同城两处不同景点共用同一段简介（>30 字）：机器能判的「同一处地方换个叫法」
    #    裸名键先按景点索引落到唯一的城市；重名景点走分城键，第一段就是省|市。
    _dd_city = {n: next(iter(v)) for n, v in _dd_where.items() if len(v) == 1}
    _dd_text = {}
    for _k, _v in _dd_desc.items():
        _t = (_v[0] if isinstance(_v, (list, tuple)) else _v) or ''
        _t = _t.strip()
        if len(_t) < 30:
            continue
        _p = _k.split('|')
        if len(_p) == 3:
            _ck, _nm = _p[0] + '|' + _p[1], _p[2]
        else:
            _ck, _nm = _dd_city.get(_k), _k
        if not _ck:
            continue
        _dd_text.setdefault((_ck, _t), set()).add(_nm)
    _dd_dup = []
    for (_ck, _t), _names in _dd_text.items():
        if len(_names) < 2:
            continue
        _dd_dup.append('%s：%s' % (_ck, '、'.join(sorted(_names))))
    if _dd_dup:
        problems.append('同一城市里两处景点共用同一段简介 %d 组（%s）—— 多半是同一处地方'
                        '换了个叫法，收进 data/spot_dedupe.json'
                        % (len(_dd_dup), '；'.join(_dd_dup[:3])))

    # d) 闸门自检：比较句里的本地地名不算本地证据（place_guard.comparison_only）
    #    「远远超过新疆的天山天池」曾让整篇长白山正文通过闸门；收紧后要保证
    #    真的定位句（「位于河南省卫辉市」「是甘南地区的政教中心」）不受影响。
    from place_guard import comparison_only, own_region       # noqa: E402
    for _t, _tok, _want, _d in (
            ('水面高度及面积都要远远超过新疆的天山天池。', '新疆', True,
             '比较句里的省份不算本地证据'),
            ('拉卜楞寺是甘南地区的政教中心，僧侣众多。', '甘南', False,
             '定位句不能被当成比较句'),
            ('比干庙位于中国河南省卫辉市西北。', '河南', False,
             '「比」开头的专名不能被当成比较词'),
            ('莫干山素有清凉世界之美誉，比北戴河更幽静。', '北戴河', True,
             '「比…更」仍是比较句'),
    ):
        if comparison_only(_t, _tok) is not _want:
            problems.append('比较句判定不对（%s）：comparison_only(%s) 应为 %s'
                            % (_d, _tok, _want))
    if own_region('天池是长白山的火山口湖，水面远远超过新疆的天山天池。', '昌吉', '新疆'):
        problems.append('闸门自检：只被拿来比较的省份仍被当成本地证据 → '
                        'tools/place_guard.py 的 comparison_only 没接进 own_region')
except Exception as e:
    problems.append('景点去重账本校验失败（%s）' % e)

# 48) 详情页附带库（坐标 / 全景）按省分片：派生一致、映射对得上、别再整库下
#     以前打开任意景点都要先整库下 coords-db.js 64KB + panorama-db.js 26KB，
#     而眼前这一处只用得到本省那几十条（tools/shard_detail_db.py，一省一片）。
#     三道与第 21/24 项相同：分片与源逐字节一致 / 一条不少 / 映射表与片内键对得上；
#     外加单片体积上限与「前端不得再整库 import」。
try:
    import shard_detail_db                                 # noqa: E402
    _sd_plans = shard_detail_db.plan()
    _sd_spots = json.load(io.open(os.path.join(ROOT, 'data', 'spots_uniq.json'),
                                  encoding='utf-8'))
    _sd_cnt = {}
    for _s in _sd_spots:
        _sd_cnt[_s['name']] = _sd_cnt.get(_s['name'], 0) + 1
    _sd_prov_by_name = {_s['name']: _s['prov'] for _s in _sd_spots if _sd_cnt[_s['name']] == 1}
    _sd_known_prov = {_s['prov'] for _s in _sd_spots}
    _sd_app = io.open(os.path.join(JS, 'app.js'), encoding='utf-8').read()
    for _key, _r in _sd_plans.items():
        _spec = _r['spec']
        _label = _spec['label']
        _files, _buckets, _provs, _total = _r['files'], _r['buckets'], _r['provs'], _r['total']
        _drift = []
        for _p, _text in _files.items():
            _cur = io.open(_p, encoding='utf-8').read() if os.path.exists(_p) else ''
            if _cur != _text:
                _drift.append(os.path.basename(_p))
        if _drift:
            problems.append('%s分片与源库不一致 %d 个（%s）→ python tools/shard_detail_db.py'
                            % (_label, len(_drift), '、'.join(_drift[:3])))
        if _total != sum(len(b) for b in _buckets):
            problems.append('%s分片丢了 %d 条（源库 %d 条，分片合计 %d 条）→ python tools/shard_detail_db.py'
                            % (_label, _total - sum(len(b) for b in _buckets), _total,
                               sum(len(b) for b in _buckets)))
        # 映射表必须与实际片内键逐条对得上（指错片 = 这一省永远没有坐标 / 全景）
        _map_src = io.open(_spec['map_file'], encoding='utf-8').read()
        _at = _map_src.index(_spec['map_var'])
        _disk = json.loads(_map_src[_map_src.index('{', _at):_map_src.rindex('}') + 1])
        _wrong = []
        for _i, _b in enumerate(_buckets):
            for _k in _b:
                _pk = _k.split('|')[0] if '|' in _k else _sd_prov_by_name.get(_k)
                if _disk.get(_pk) != _i:
                    _wrong.append('%s（%s→片%s，实际在片%d）' % (_k, _pk, _disk.get(_pk), _i))
        if _wrong:
            problems.append('%s分片与映射表对不上 %d 条（如 %s）→ python tools/shard_detail_db.py'
                            % (_label, len(_wrong), '；'.join(_wrong[:2])))
        _bad_key = [k for k in _disk if k not in _sd_known_prov]
        if _bad_key:
            problems.append('%s分片映射表里有 %d 个不认识的省名（如 %s）→ python tools/shard_detail_db.py'
                            % (_label, len(_bad_key), '、'.join(_bad_key[:2])))
        if len(_disk) != len(_buckets):
            problems.append('%s分片映射表里的省份数（%d）与实际片数（%d）对不上'
                            % (_label, len(_disk), len(_buckets)))
        _big = []
        for _i in range(len(_buckets)):
            _p = shard_detail_db.shard_path(_spec, _i)
            if os.path.exists(_p) and os.path.getsize(_p) > _spec['max_kb'] * 1024:
                _big.append('%s %dKB' % (_provs[_i], os.path.getsize(_p) // 1024))
        if _big:
            problems.append('%s单片超过 %dKB（%s）—— 分片规则又合并回去了'
                            % (_label, _spec['max_kb'], '、'.join(_big[:3])))
    # 前端不得再整库 import（改回去时详情页又白下 90KB，而且页面看不出来）
    for _db in ('coords-db.js', 'panorama-db.js'):
        if re.search(r"import\(\s*['\"]\./" + re.escape(_db) + r"['\"]\s*\)", _sd_app):
            problems.append('app.js 又在整库加载 %s —— 详情页只该下本省分片（js/spot-shards.js）' % _db)
except Exception as e:
    problems.append('详情页附带库分片校验失败（%s）' % e)

# 49) 简介 / 长介绍不许带维基残留上屏
#     两类肉眼可见的脏字，既不报错也不触发地域闸门：
#       · HTML 数字实体：卡片上印「素有&#34;燕京门户&#34;」（4 条简介、5 条长介绍）；
#       · 行首经纬度：extracts 把信息框坐标塞进首段，「28°22′N 121°04′E雁荡山…」
#         （8 条简介）。
#     清洗入口 common.clean_text_residue 已接进 clean_text / clean_wiki_sections，
#     存量走 tools/clean_text_residue.py。这里守导出层的简介库与长介绍源库，
#     并自检清洗函数与「分句版清单页」判据本身没被改坏。
try:
    from common import HTML_ENTITY, LEAD_COORD, clean_text_residue, is_list_page  # noqa: E402
    if (clean_text_residue('28°22′N 121°04′E雁荡山，是山峰。') != '雁荡山，是山峰。'
            or clean_text_residue('素有&#34;燕京门户&#34;之称') != '素有"燕京门户"之称'
            or clean_text_residue('故宫，旧称紫禁城。') != '故宫，旧称紫禁城。'):
        problems.append('文本残留清洗自检失败（common.clean_text_residue 已失效）')
    _list_pos = is_list_page(
        '西安碑林，位于陕西西安市三学街文庙旧址。孔庙碑林，位于山东曲阜。'
        '邯郸碑林，位于河北省邯郸市丛台区丛台公园。桂海碑林，位于广西桂林市小东江畔。'
        '杭州碑林，位于浙江杭州孔庙内。明州碑林，位于浙江宁波天一阁博物馆内。', '碑林')
    _list_neg = is_list_page(
        '南阳武侯祠，又名“诸葛亮庵”，位于河南南阳市卧龙区卧龙岗，'
        '是为纪念三国时期著名的思想家、军事家诸葛亮而建的祠庙。', '武侯祠')
    _list_old = is_list_page(
        '万佛山 (东安)，位于湖南…万佛山 (舒城)，位于安徽…万佛山 (凤冈)…', '万佛山')
    if not (_list_pos and not _list_neg and _list_old):
        problems.append('清单页判定自检失败（common.is_list_page 的分句版规则已失效）')
    _d_src = io.open(os.path.join(JS, 'spot-desc-db.js'), encoding='utf-8').read()
    _d_at = _d_src.index('export const SPOT_DESC_DB')
    _d_db = json.loads(_d_src[_d_src.index('{', _d_at):_d_src.rindex('}') + 1])
    _l_db = json.load(io.open(os.path.join(ROOT, 'data', 'long_db.json'), encoding='utf-8'))
    _residue = []
    for _label, _lib in (('简介', _d_db), ('长介绍', _l_db)):
        for _k, _v in _lib.items():
            if HTML_ENTITY.search(_v):
                _residue.append('%s %s（HTML 实体）' % (_label, _k))
            elif LEAD_COORD.match(_v):
                _residue.append('%s %s（行首经纬度）' % (_label, _k))
    if _residue:
        problems.append('简介/长介绍残留 %d 条（如 %s）→ python tools/clean_text_residue.py'
                        % (len(_residue), '；'.join(_residue[:3])))
except Exception as e:
    problems.append('文本残留校验失败（%s）' % e)

# 50) 数据管线网络出口只有一份
#     2026-12-17：十几个抓取/修复工具各自 `urllib.request.urlopen()`，后果不是风格问题：
#       · `PROXY=...` 只作用在 common._opener 上，直连的那些工具照旧走系统代理/直连，
#         局域网只能走本地代理时，百科、图搜、下载、底图探测一半通一半不通；
#       · 重试/退避/超时各写一份：build_covers 抓图零重试、download_baike_img 零重试、
#         audit_gallery_images 自己循环 3 次 —— 一次抖动就失败或各睡各的。
#     统一到 common.http_get / http_json / open_url；这里守住「不许再私自开出口」。
#     push_via_api / sync_local_git 是 GitHub API 客户端（不是数据管线），显式豁免。
try:
    import common as _cm
    if not (callable(getattr(_cm, 'http_get', None)) and callable(getattr(_cm, 'http_json', None))):
        problems.append('common.py 缺少 http_get / http_json 统一出口')
    _net_pat = re.compile(r'(?:urllib\.request|(?<![\w.])request)\.(?:urlopen|build_opener)\s*\(')
    if not _net_pat.search("urllib.request.urlopen(req)") or not _net_pat.search("request.build_opener()"):
        problems.append('网络出口静态判据自检失败（正则已失效，下面的检查是空转）')
    _net_skip = {'common.py', 'check_integrity.py',
                 'push_via_api.py', 'sync_local_git.py'}
    _net_bad = []
    for _f in sorted(os.listdir(os.path.join(ROOT, 'tools'))):
        if not _f.endswith('.py') or _f in _net_skip:
            continue
        _p = os.path.join(ROOT, 'tools', _f)
        _s = io.open(_p, encoding='utf-8').read()
        _m = _net_pat.search(_s)
        if _m:
            _ln = _s.count('\n', 0, _m.start()) + 1
            _net_bad.append('%s:%d' % (_f, _ln))
    if _net_bad:
        problems.append('工具绕过 common 网络出口直连 %d 处（%s）→ 改用 common.http_get / '
                        'http_json / open_url（PROXY 与重试才只有一份）'
                        % (len(_net_bad), '、'.join(_net_bad[:4])))
except Exception as e:
    problems.append('网络出口统一性校验失败（%s）' % e)

# 51) 维基补充坐标（来源 wiki-nb）的采用账本闭环
#     2026-12-17：维基接口恢复后，按「简介词条标题 / 景点名」精确查 prop=coordinates，
#     无坐标再顺带查 Wikidata P625，给 108 处从未有过坐标的景点补上小地图坐标。
#     这批坐标必须逐条可追溯（data/coords_wiki_review.json：哪天、哪个词条、距离本城
#     中位多远），且和坐标库互斥 —— 不能有坐标没账、也不能有账没坐标/账说否决却
#     挂着 wiki-nb。人工跳过表（coords_wiki_skip.json）也不能指向不存在的景点键。
try:
    from place_guard import title_conflict as _wc_title_conflict  # noqa: E402
    _wc_src = io.open(os.path.join(JS, 'coords-db.js'), encoding='utf-8').read()
    _wc_h = _wc_src.index('export const COORD_DB')
    _wc_db = json.loads(_wc_src[_wc_src.index('{', _wc_h):_wc_src.rindex('}') + 1])
    _wc_spots = json.load(io.open(os.path.join(ROOT, 'data', 'spots_uniq.json'), encoding='utf-8'))
    _wc_dups = {n for n in {s['name'] for s in _wc_spots}
                if sum(1 for x in _wc_spots if x['name'] == n) > 1}
    _wc_keys = {}
    for _s in _wc_spots:
        _k = ('%s|%s|%s' % (_s['prov'], _s['city'], _s['name'])
              if _s['name'] in _wc_dups else _s['name'])
        _wc_keys[_k] = _s
    _wc_review = {}
    _wc_rp = os.path.join(ROOT, 'data', 'coords_wiki_review.json')
    if os.path.exists(_wc_rp):
        _wc_review = json.load(io.open(_wc_rp, encoding='utf-8'))
    _wc_nb = {k for k, v in _wc_db.items()
              if isinstance(v, list) and len(v) > 2 and v[2] == 'wiki-nb'}
    _wc_ok = {k: v for k, v in _wc_review.items()
              if isinstance(v, dict) and v.get('ok')}
    _wc_bad_rec = sorted(k for k, v in _wc_ok.items()
                         if not (v.get('d') and v.get('why') in ('wiki', 'wikidata')
                                 and v.get('t') and v.get('src') in ('wiki', 'wikidata')))
    if _wc_bad_rec:
        problems.append('wiki-nb 采用记录缺字段 %d 条（如 %s）→ 见 data/coords_wiki_review.json'
                        % (len(_wc_bad_rec), '、'.join(_wc_bad_rec[:3])))
    _wc_norec = sorted(_wc_nb - set(_wc_ok))
    if _wc_norec:
        problems.append('wiki-nb 坐标缺采用记录 %d 条（如 %s）→ python tools/fill_wiki_coords.py'
                        % (len(_wc_norec), '、'.join(_wc_norec[:3])))
    _wc_ghost = sorted(set(_wc_ok) - _wc_nb)
    if _wc_ghost:
        problems.append('wiki-nb 采用记录指向不存在的坐标 %d 条（如 %s）'
                        % (len(_wc_ghost), '、'.join(_wc_ghost[:3])))
    _wc_contradict = sorted(k for k, v in _wc_review.items()
                            if isinstance(v, dict) and not v.get('ok') and k in _wc_nb)
    if _wc_contradict:
        problems.append('wiki-nb 账本自相矛盾：%d 个键被记为否决却挂着坐标（如 %s）'
                        % (len(_wc_contradict), '、'.join(_wc_contradict[:3])))
    _wc_ghostkey = sorted(set(_wc_review) - set(_wc_keys))
    if _wc_ghostkey:
        problems.append('data/coords_wiki_review.json 有 %d 个键对不上景点表（如 %s）'
                        % (len(_wc_ghostkey), '、'.join(_wc_ghostkey[:3])))
    _wc_conf = []
    for _k, _v in _wc_ok.items():
        _s = _wc_keys.get(_k)
        if _s and _wc_title_conflict(_v.get('t') or '', _s['name'],
                                     _s.get('city', ''), _s.get('prov', '')):
            _wc_conf.append(_k)
    if _wc_conf:
        problems.append('wiki-nb 采用记录的词条标题夹带异地地名 %d 条（如 %s）'
                        % (len(_wc_conf), '、'.join(_wc_conf[:3])))
    _wc_skip = {}
    _wc_sp = os.path.join(ROOT, 'data', 'coords_wiki_skip.json')
    if os.path.exists(_wc_sp):
        _wc_skip = json.load(io.open(_wc_sp, encoding='utf-8'))
    _wc_skipbad = sorted(set(_wc_skip) - set(_wc_keys))
    if _wc_skipbad:
        problems.append('coords_wiki_skip.json 有 %d 个键对不上景点表（如 %s）'
                        % (len(_wc_skipbad), '、'.join(_wc_skipbad[:3])))
    # 判据自检：省界闸门与标题冲突闸门都必须还真能拦住（防规则被改坏后检查空转）
    if geo_bounds.inside('山西', -112.6, 36.3):
        problems.append('省界闸门自检失败：科罗拉多坐标被判在山西界内')
    if not _wc_title_conflict('南京夫子庙', '文庙', '武威', '甘肃'):
        problems.append('标题冲突闸门自检失败：南京夫子庙标题未被武威文庙拦下')
except Exception as e:
    problems.append('wiki-nb 坐标账本校验失败（%s）' % e)

# 52) 景点主图库按省分片：派生一致、映射对得上、前端不许再整库 import
#     2026-12-17：主图库 123KB（gzip 36KB）一直是整库懒加载 —— 进某省的城市网格
#     就先把全国 1865 处景点的主图索引下完，而下一屏只用得到本省那几十条。
#     现在一省一片（tools/shard_spot_images.py），派生自 js/spot-images-db.js。
#     三道与第 21/24 项相同：分片与源一致 / 一条不少 / 映射表与片内键对得上；
#     另加两道：单片体积上限、前端 js 里不许再出现静态/动态整库 import。
try:
    import shard_spot_images                          # noqa: E402
    _si_files, _si_buckets, _si_map, _si_provs, _si_total = shard_spot_images.plan()
    _si_drift = []
    for _p, _text in _si_files.items():
        _cur = io.open(_p, encoding='utf-8').read() if os.path.exists(_p) else ''
        if _cur != _text:
            _si_drift.append(os.path.basename(_p))
    if _si_drift:
        problems.append('主图分片与源库不一致 %d 个（%s）→ python tools/shard_spot_images.py'
                        % (len(_si_drift), '、'.join(_si_drift[:3])))
    if _si_total != sum(len(b) for b in _si_buckets):
        problems.append('主图分片丢了 %d 处（源库 %d 处，分片合计 %d 处）'
                        % (_si_total - sum(len(b) for b in _si_buckets), _si_total,
                           sum(len(b) for b in _si_buckets)))
    _si_map_src = io.open(os.path.join(JS, 'spot-img-shard-map.js'), encoding='utf-8').read()
    _si_at = _si_map_src.index('SPOT_IMG_SHARD_OF')
    _si_disk = json.loads(_si_map_src[_si_map_src.index('{', _si_at):_si_map_src.rindex('}') + 1])
    _si_spots = json.load(io.open(os.path.join(ROOT, 'data', 'spots_uniq.json'),
                                  encoding='utf-8'))
    _si_cnt = {}
    for _s in _si_spots:
        _si_cnt[_s['name']] = _si_cnt.get(_s['name'], 0) + 1
    _si_prov_by_name = {_s['name']: _s['prov'] for _s in _si_spots if _si_cnt[_s['name']] == 1}
    _si_wrong = []
    for _i, _b in enumerate(_si_buckets):
        for _k in _b:
            _prov = _k.split('|')[0] if '|' in _k else _si_prov_by_name.get(_k)
            if _si_disk.get(_prov) != _i:
                _si_wrong.append('%s（%s→片%s，实际在片%d）'
                                 % (_k, _prov, _si_disk.get(_prov), _i))
    if _si_wrong:
        problems.append('主图分片与映射表对不上 %d 条（如 %s）→ python tools/shard_spot_images.py'
                        % (len(_si_wrong), '；'.join(_si_wrong[:2])))
    if len(_si_disk) != len(_si_buckets):
        problems.append('spot-img-shard-map.js 里的省份数（%d）与实际片数（%d）对不上'
                        '→ python tools/shard_spot_images.py' % (len(_si_disk), len(_si_buckets)))
    _si_big = []
    for _i in range(len(_si_buckets)):
        _sz = os.path.getsize(shard_spot_images.shard_path(_i))
        if _sz > 16 * 1024:
            _si_big.append('%d（%dKB）' % (_i, _sz // 1024))
    if _si_big:
        problems.append('主图分片单片超过 16KB：%s' % '、'.join(_si_big[:3]))
    # 前端不许再整库 import（改了分片却留着旧 import 就会双份下载，且页面看不出来）
    _si_fulluse = []
    for _fn in os.listdir(JS):
        if not _fn.endswith('.js') or _fn == 'spot-images-db.js':
            continue
        _src = io.open(os.path.join(JS, _fn), encoding='utf-8').read()
        if re.search(r"""(?:from\s+|import\s*\(\s*)[\'"]\./spot-images-db\.js[\'"]""", _src):
            _si_fulluse.append(_fn)
    if _si_fulluse:
        problems.append('前端仍在整库引用 spot-images-db.js（%s）→ 改走 spot-img-shard.js'
                        % '、'.join(_si_fulluse[:3]))
except Exception as e:
    problems.append('主图分片校验失败（%s）' % e)

# 53) 景点文案不许配到同名派生实体（机场/公司/餐馆）
#     2026-12-18：冠豸山/阆中古城/江布拉克 挂的是同名机场词条，曾厝垵挂的是旧飞机场，
#     渭河源是兰州一家同名小吃店，洋河酒厂/华侨城是公司工商信息。判据在
#     place_guard.derived_subject；修复账本 data/subject_fix.json（tools/fix_wrong_subject.py）。
try:
    from place_guard import derived_subject as _der   # noqa: E402
    _dselftest = (
        bool(_der('连城冠豸山机场（IATA代码：LCX），位于…', '冠豸山'))
        and bool(_der('渭河源特产(盘旋路店)是兰州城关区一家小吃餐馆', '渭河源'))
        and bool(_der('华侨城集团有限公司是一家中央企业', '华侨城'))
        # 2026-12-22：同名工程/机构/酒店（大桥、林场、度假村…）也要拦
        and bool(_der('进贤门大桥是位于广东省揭阳市的一座拱桥', '进贤门'))
        and bool(_der('太子山林场是中华人民共和国湖北省荆门市京山市下辖的一个类似乡级单位', '太子山'))
        and bool(_der('漳州漳浦火山岛度假村是位于福建省漳州市漳浦县前亭镇的一个三星级度假村', '火山岛'))
        and not _der('冠豸山，位于福建省龙岩市连城县东郊', '冠豸山')
        and not _der('我的家乡有一条河，名为青云河。', '青云河')
        # 正文里顺带提到同名公司不算（只认开头第一次出现）
        and not _der('泸州老窖是由泸州老窖股份有限公司所生产的通称。', '泸州老窖')
        # 句中的同名设施不是主语，讲的是景点本身（「湖北面建有金鸡湖大桥」讲的是湖）
        and not _der('湖北面建有金鸡湖大桥，南面规划有金鸡湖隧道。', '金鸡湖')
    )
    if not _dselftest:
        problems.append('派生实体判据自检失败（正反例判定不对）—— 闸门已失效')
    _d_desc = json.load(io.open(os.path.join(ROOT, 'data', 'desc_db.json'), encoding='utf-8'))
    _d_long = json.load(io.open(os.path.join(ROOT, 'data', 'long_db.json'), encoding='utf-8'))
    _d_bad = []
    for _label, _lib in (('简介', _d_desc), ('长介绍', _d_long)):
        for _k, _v in _lib.items():
            _t = _v[0] if isinstance(_v, list) else str(_v)
            _hit = _der(_t, split_key(_k)[2])
            if _hit:
                _d_bad.append('%s %s（%s）' % (_label, _k, _hit))
    if _d_bad:
        problems.append('景点文案配到同名派生实体 %d 条（如 %s）→ 见 data/subject_fix.json'
                        % (len(_d_bad), '；'.join(_d_bad[:2])))
    _d_fix_path = os.path.join(ROOT, 'data', 'subject_fix.json')
    _d_fix = json.load(io.open(_d_fix_path, encoding='utf-8')).get('items') or {}
    _d_spot_names = {_s['name'] for _s in json.load(io.open(
        os.path.join(ROOT, 'data', 'spots_uniq.json'), encoding='utf-8'))}
    _d_drift = []
    for _k, _f in _d_fix.items():
        _nm = split_key(_k)[2]
        if _nm not in _d_spot_names:
            _d_drift.append(_k + ' 不在景点表')
            continue
        if not (_f.get('why') or '').strip():
            _d_drift.append(_k + ' 缺理由')
        if 'desc' in _f and _d_desc.get(_k) != _f['desc']:
            _d_drift.append(_k + ' 简介未落地')
        if _f.get('drop_long') and _k in _d_long:
            _d_drift.append(_k + ' 长介绍应已撤稿')
        if _f.get('long') and _d_long.get(_k) != _f['long']:
            _d_drift.append(_k + ' 长介绍未落地')
    if _d_drift:
        problems.append('subject_fix 账本与库不一致 %d 处（如 %s）→ python tools/fix_wrong_subject.py'
                        % (len(_d_drift), '；'.join(_d_drift[:2])))
except Exception as e:
    problems.append('派生实体文案校验失败（%s）' % e)

# 54) 百科缓存回填账本（tools/fill_baike_cache.py）闭环
#     2026-12-18：补 13 条缺失短简介 + 13 条挂错对象的短简介（石梅湾垃圾场/龙宫镇/绵山镇…）
#     + 26 条缺失长介绍，全部从 data/baike_api_db.json 缓存里取；逐条裁定在
#     data/baike_backfill.json。这里守：账本落地、闸门未放宽、候选无遗漏。
try:
    import fill_baike_cache as _bf                                   # noqa: E402
    from fetch_descriptions import desc_ok as _bf_desc_ok           # noqa: E402
    from place_guard import long_reject as _bf_long_reject          # noqa: E402
    from trim_trunc_tail import normalized as _bf_tail_norm         # noqa: E402
    _bf_ledger = json.load(io.open(os.path.join(ROOT, 'data', 'baike_backfill.json'), encoding='utf-8'))
    _bf_spots = json.load(io.open(os.path.join(ROOT, 'data', 'spots_uniq.json'), encoding='utf-8'))
    _bf_desc = json.load(io.open(os.path.join(ROOT, 'data', 'desc_db.json'), encoding='utf-8'))
    _bf_long = json.load(io.open(os.path.join(ROOT, 'data', 'long_db.json'), encoding='utf-8'))
    _bf_baike = json.load(io.open(os.path.join(ROOT, 'data', 'baike_api_db.json'), encoding='utf-8'))
    _bf_block = json.load(io.open(os.path.join(ROOT, 'data', 'desc_block.json'), encoding='utf-8'))
    _bf_rej = json.load(io.open(os.path.join(ROOT, 'data', 'desc_reject.json'), encoding='utf-8'))
    _bf_drop = json.load(io.open(os.path.join(ROOT, 'data', 'long_dropped.json'), encoding='utf-8'))
    _bf_lblock = json.load(io.open(os.path.join(ROOT, 'data', 'long_block.json'), encoding='utf-8'))
    _bf_by_key, _bf_dup = _bf.spot_index(_bf_spots)

    _bf_bad = []
    _bf_acc_desc = _bf_ledger.get('desc') or {}
    _bf_acc_long = _bf_ledger.get('long') or {}
    _bf_rj_desc = (_bf_ledger.get('reject') or {}).get('desc') or {}
    _bf_rj_long = (_bf_ledger.get('reject') or {}).get('long') or {}
    if len(_bf_acc_desc) < 10 or len(_bf_acc_long) < 10:
        _bf_bad.append('账本条目过少（%d/%d）' % (len(_bf_acc_desc), len(_bf_acc_long)))

    for _k in _bf_acc_desc:
        _s = _bf_by_key.get(_k)
        if not _s:
            _bf_bad.append('desc 账本键不在景点表：%s' % _k)
            continue
        _a = _bf.abs_of(_bf_baike, _s['name'])
        _v = _bf_desc.get(_k)
        if not isinstance(_v, list) or _v[0] not in (_a, _bf_tail_norm(_a)):
            _bf_bad.append('desc %s 与缓存摘要不一致（未回填？）' % _k)
        elif not _bf_desc_ok(_a, _s['name'], _s.get('city', ''), _s.get('prov', '')):
            _bf_bad.append('desc %s 过不了地域闸门' % _k)
    for _k in _bf_acc_long:
        _s = _bf_by_key.get(_k)
        if not _s:
            _bf_bad.append('long 账本键不在景点表：%s' % _k)
            continue
        _a = _bf.normalize_long(_bf.abs_of(_bf_baike, _s['name']))
        _st = _bf.desc_text(_bf_desc.get(_k))
        if len(_a) < _bf.LONG_MIN or _bf_long.get(_k) not in (_a, _bf_tail_norm(_a)):
            _bf_bad.append('long %s 与缓存摘要不一致（未回填？）' % _k)
        elif not _bf_desc_ok(_a[:400], _s['name'], _s.get('city', ''), _s.get('prov', '')):
            _bf_bad.append('long %s 过不了简介闸门' % _k)
        elif _bf_long_reject(_a, [(_s.get('prov', ''), _s.get('city', ''))], name=_s['name']):
            _bf_bad.append('long %s 过不了长介绍闸门' % _k)
        elif _s.get('city', '') not in _a:
            _bf_bad.append('long %s 正文未提本市' % _k)
        elif not _st:
            _bf_bad.append('long %s 缺短简介' % _k)
        elif _bf.intro_repeat(_a, _st):
            _bf_bad.append('long %s 与短简介重复' % _k)
    _bf_dup_keys = set(_bf_acc_desc) & set(_bf_acc_long)
    if _bf_dup_keys:
        _bf_bad.append('同一键既回填简介又回填长介绍：%s' % '、'.join(sorted(_bf_dup_keys)[:2]))
    _bf_conflict = (set(_bf_acc_desc) & set(_bf_rj_desc)) | (set(_bf_acc_long) & set(_bf_rj_long))
    if _bf_conflict:
        _bf_bad.append('账本接受与拒绝冲突：%s' % '、'.join(sorted(_bf_conflict)[:2]))

    # 候选闭环：现在仍缺且过闸门的候选，必须且只能正好是 reject 里那些
    _bf_dc = {k for _s, k, _a, _b in _bf.desc_candidates(
        _bf_spots, _bf_desc, _bf_baike, _bf_dup, _bf_block, _bf_rej)}
    _bf_lc = {k for _s, k, _a, _b in _bf.long_candidates(
        _bf_spots, _bf_long, _bf_baike, _bf_dup, _bf_drop, _bf_lblock)}
    if _bf_dc != set(_bf_rj_desc):
        _bf_bad.append('简介候选与拒绝账本不一致（候选 %d / 账本 %d，遗漏 %s）'
                       % (len(_bf_dc), len(_bf_rj_desc),
                          '、'.join(sorted(_bf_dc - set(_bf_rj_desc))[:2]) or '无'))
    if _bf_lc != set(_bf_rj_long):
        _bf_bad.append('长介绍候选与拒绝账本不一致（候选 %d / 账本 %d，遗漏 %s）'
                       % (len(_bf_lc), len(_bf_rj_long),
                          '、'.join(sorted(_bf_lc - set(_bf_rj_long))[:2]) or '无'))
    if _bf_bad:
        problems.append('百科缓存回填账本未闭环：%s → python tools/fill_baike_cache.py'
                        % '；'.join(_bf_bad[:3]))
except Exception as e:
    problems.append('百科缓存回填账本校验失败（%s）' % e)

# 55) 派生工具骨架各只有一份：分片（shard_common.py）与 WebP 变体（webp_core.py）
#     2026-12-19：5 个 shard_*.py 各抄一份「归桶 → 定片号 → 写盘清理」、2 个 *_webp.py
#     各抄一份「裁白边 → 缩放 → 逐级降质 → 320 小档」，抄到漂移：shard_desc 放行段数不足
#     的幽灵键、card/cover 的 SMALL_W 各写一份。这里守住骨架只在公共模块里，派生工具
#     只 import 不重定义；并自检判据不是空转（负向注入时把旧函数定义放回工具就会报红）。
try:
    import shard_common as _sc                                       # noqa: E402
    import webp_core as _wc                                          # noqa: E402
    _sc_api = ('read_export_db', 'unique_prov_by_name', 'unique_city_by_name', 'prov_of',
               'city_of', 'index_by_province', 'index_by_city', 'mapping_json',
               'drifted', 'write_files')
    _wc_api = ('prepare', 'encode', 'small_rel_of', 'small_up_to_date', 'load_json',
               'save_json', 'write_bytes', 'SMALL_W', 'SMALL_Q', 'SMALL_MAX_BYTES', 'METHOD')
    _sc_missing = [a for a in _sc_api if not hasattr(_sc, a)]
    _wc_missing = [a for a in _wc_api if not hasattr(_wc, a)]
    if _sc_missing:
        problems.append('tools/shard_common.py 缺少公共接口：%s' % '、'.join(_sc_missing))
    if _wc_missing:
        problems.append('tools/webp_core.py 缺少公共接口：%s' % '、'.join(_wc_missing))

    _shard_tools = ['shard_desc.py', 'shard_long.py', 'shard_gallery.py',
                    'shard_spot_images.py', 'shard_detail_db.py']
    _webp_tools = ['card_webp.py', 'cover_webp.py', 'detail_webp.py']
    # 各工具自己的 read_src/read_source_db 只是套一层 read_export_db 并带各自报错文案，
    # 允许存在；禁止的是再写一份归桶/定片号/清理（下面这些）。
    _shard_pat = re.compile(r'^def (?:entry_prov|entry_city|province_index|city_index'
                            r'|build)\s*\(', re.M)
    _webp_pat = re.compile(r'^(?:def (?:_encode|_prepare|_small_up_to_date|small_rel_of'
                           r'|load_json|save_json)\s*\(|(?:SMALL_W|SMALL_Q|SMALL_MAX_BYTES'
                           r'|METHOD|SMALL_SCHEME)\s*=)', re.M)
    # 判据自检：拿旧代码里的行确认正则仍能命中，避免改写法后守门空转
    if not (_shard_pat.search('def entry_prov(key, prov_by_name):\n')
            and _shard_pat.search('def build(db, prov_by_name):\n')):
        problems.append('分片骨架判据自检失败（正则已失效）')
    if not (_webp_pat.search('def _encode(im0, width, quality, max_bytes):\n')
            and _webp_pat.search('SMALL_W = 320\n')):
        problems.append('WebP 骨架判据自检失败（正则已失效）')

    _tools_dir = os.path.join(ROOT, 'tools')
    _dup_bad = []
    for _f in _shard_tools:
        _s = io.open(os.path.join(_tools_dir, _f), encoding='utf-8').read()
        if 'from shard_common import' not in _s:
            _dup_bad.append('%s 未 import shard_common' % _f)
        _m = _shard_pat.search(_s)
        if _m:
            _dup_bad.append('%s:%d 又抄了骨架函数' % (_f, _s.count('\n', 0, _m.start()) + 1))
    for _f in _webp_tools:
        _s = io.open(os.path.join(_tools_dir, _f), encoding='utf-8').read()
        if 'from webp_core import' not in _s:
            _dup_bad.append('%s 未 import webp_core' % _f)
        _m = _webp_pat.search(_s)
        if _m:
            _dup_bad.append('%s:%d 又抄了编码骨架/常量' % (_f, _s.count('\n', 0, _m.start()) + 1))
    if _dup_bad:
        problems.append('派生工具骨架又分叉了：%s → 公共部分放回 tools/shard_common.py '
                        '/ tools/webp_core.py' % '；'.join(_dup_bad[:4]))
except Exception as e:
    problems.append('工具骨架收敛校验失败（%s）' % e)

# 56) 详情页封面宽幅 WebP 变体（tools/detail_webp.py）：齐全、对得上源图、比例正确
#     弹窗封面 .intro-cover 是 min(720px,94vw)×240px、object-fit:cover 居中裁切，
#     桌面宽度下原图上下约 55% 的像素从不上屏却整张下载（中位 76KB）。宽幅变体
#     img/detail/<stem>.webp 只保留 3:1 中带（q75，全量 146MB → 58MB，-60%）。
#     前端映射只看路径（img/baike/x.jpg → img/detail/x.webp），不随包下发清单，
#     所以这里守：① 每个导出主图都有变体；② 账本 src 对得上；③ 宽高比 3:1（±1px，
#     等价于 CSS 的裁切线）、宽高与账本一致；④ 不是 WebP / 比源图还重 / 超 130KB 都报。
try:
    dw_imgs = js_obj(os.path.join(JS, 'spot-images-db.js'), 'SPOT_IMAGES_DB')
    dw_ledger_path = os.path.join(ROOT, 'data', 'detail_webp.json')
    dw_ledger = json.load(io.open(dw_ledger_path, encoding='utf-8')) if os.path.exists(dw_ledger_path) else {}
    if not dw_ledger:
        problems.append('data/detail_webp.json 读不到（跑 python tools/detail_webp.py 生成）')
    dw_missing, dw_stale, dw_bad, dw_fat, dw_heavy, dw_seen = [], [], [], [], [], set()
    for v in dw_imgs.values():
        u = v[0] if isinstance(v, list) else None
        if not (isinstance(u, str) and u.startswith('img/baike/') and u.endswith('.jpg')):
            continue
        rel = 'img/detail/' + os.path.basename(u)[:-4] + '.webp'
        if rel in dw_seen:
            continue
        dw_seen.add(rel)
        abs_p = os.path.join(ROOT, rel.replace('/', os.sep))
        if not os.path.exists(abs_p):
            dw_missing.append(u)
            continue
        meta = dw_ledger.get(rel)
        if not meta or meta.get('src') != u:
            dw_stale.append(rel)
        w, h = _webp_wh(abs_p)
        if w is None or h is None:
            dw_bad.append('%s(不是 WebP)' % rel)
        else:
            # 3:1 中带；极少数源图比特窄裁的更窄时才允许 h < w/3（那是不裁）
            if abs(h - round(w / 3.0)) > 1 and h < w / 3.0 - 1:
                dw_bad.append('%s(%dx%d 不是 3:1)' % (rel, w, h))
            if meta and (meta.get('w') != w or meta.get('h') != h):
                dw_bad.append('%s(账本 %sx%s ≠ 实测 %dx%d)' % (rel, meta.get('w'), meta.get('h'), w, h))
        n = os.path.getsize(abs_p)
        if n > 130 * 1024:
            dw_fat.append('%s %dKB' % (rel, n // 1024))
        src_abs = os.path.join(ROOT, u.replace('/', os.sep))
        if os.path.exists(src_abs) and n > os.path.getsize(src_abs):
            dw_heavy.append('%s(%dKB>原图%dKB)' % (rel, n // 1024, os.path.getsize(src_abs) // 1024))
    dw_ghost = [k for k in dw_ledger if k not in dw_seen]
    if dw_missing:
        problems.append('详情封面缺宽幅 WebP 变体 %d 张（如 %s）→ python tools/detail_webp.py'
                        % (len(dw_missing), '、'.join(dw_missing[:3])))
    if dw_stale:
        problems.append('详情封面变体在账本里对不上源图 %d 张（如 %s）→ python tools/detail_webp.py --force'
                        % (len(dw_stale), '、'.join(dw_stale[:3])))
    if dw_ghost:
        problems.append('详情封面账本有 %d 条幽灵记录（如 %s）→ python tools/detail_webp.py --force'
                        % (len(dw_ghost), '、'.join(dw_ghost[:3])))
    if dw_bad:
        problems.append('详情封面变体尺寸/比例不对 %d 张（如 %s）→ python tools/detail_webp.py --force'
                        % (len(dw_bad), '、'.join(dw_bad[:3])))
    if dw_fat:
        problems.append('详情封面变体单张超过 130KB %d 张（如 %s）→ 检查 QUALITY/MAX_BYTES'
                        % (len(dw_fat), '、'.join(dw_fat[:3])))
    if dw_heavy:
        problems.append('详情封面变体比源图还大 %d 张（如 %s）→ 检查裁切是否生效'
                        % (len(dw_heavy), '、'.join(dw_heavy[:3])))
except Exception as e:
    problems.append('详情封面变体校验失败（%s）' % e)

# 57) 主图覆盖：每处景点都必须有一张已导出的主图
#     2026-12-21 之前有 23 处景点没有主图（卡片只显渐变占位）：4 处是重名景点的裸名键
#     被导出层丢弃（太白楼/象鼻山/白马寺/塔克拉玛干），其余是历轮体检按「图不对」
#     撤图后没有合规替代。这一轮改用百科词条摘要图 / 图搜实景照补齐（逐张人工核过），
#     补齐后 1888/1888 全覆盖。没有「缺图白名单」——景点表新增一处就必须配一张图，
#     抽空会在这里直接报红。取图口径与前端一致：重名景点只认「省|市|名」分城键，
#     不许回落到裸名（回落就会串成别处那一张）。
try:
    from common import spot_key as _m57_key, pick_keyed as _m57_pick  # noqa: E402
    _m57_imgs = js_obj(os.path.join(JS, 'spot-images-db.js'), 'SPOT_IMAGES_DB')
    _m57_spots = json.load(io.open(os.path.join(ROOT, 'data', 'spots_uniq.json'),
                                   encoding='utf-8'))
    _m57_cnt = {}
    for _s in _m57_spots:
        _m57_cnt[_s['name']] = _m57_cnt.get(_s['name'], 0) + 1
    _m57_dup = {n for n, c in _m57_cnt.items() if c > 1}
    _m57_miss = [_m57_key(_s, _m57_dup) for _s in _m57_spots
                 if not _m57_pick(_m57_imgs, _s, _m57_dup)]
    if _m57_miss:
        problems.append('没有主图的景点 %d 处（如 %s）→ 补图追加到 '
                        'data/img_subject_fix.json 再跑 tools/fix_bad_subject.py + '
                        'tools/export_db.py' % (len(_m57_miss), '、'.join(_m57_miss[:4])))
except Exception as e:
    problems.append('主图覆盖校验失败（%s）' % e)

# 58) 图组：不许再有 .bmp 外链；站内 img/gallery/*.webp 必须齐全、对得上账本、够小
#     360 图床不对 BMP 重编码（/dr/ 端点原样返回）：400×266 的图 720 档 303~421KB、
#     连 240 档也还有 99~152KB，而同样内容转 WebP(q80) 只要 11~21KB（2026-12-22 实测
#     3 处：中华恐龙园 / 大梅沙 / 达勒特古城）。tools/localize_gallery_imgs.py 把它们
#     转成站内 img/gallery/<md5>.webp，来源记在 data/gallery_local.json。这条守两件事：
#       · 数据层与导出层 extra 里都不许再有 .bmp 外链（抓取/合并重跑塞回来立刻报）；
#       · 导出层里每个站内图组文件存在、是 WebP、宽 320~640、≤60KB，账本里有源 URL
#         且宽高对得上；账本不许有幽灵条目。
try:
    def _g58_bmp(u):
        return isinstance(u, str) and u.lower().split('?', 1)[0].endswith('.bmp')
    if not (_g58_bmp('https://p0.ssl.qhimgs1.com/dr/720_720_/t01.bmp')
            and _g58_bmp('https://x/t01.BMP?x=1')
            and not _g58_bmp('https://x/t01.jpg')
            and not _g58_bmp('img/gallery/a.webp')):
        problems.append('图组 BMP 判据自检失败（判据已失效，下面的检查是空转）')
    _g58_db = json.load(io.open(os.path.join(ROOT, 'data', 'img_db.json'), encoding='utf-8'))
    _g58_data_bmp = ['%s→%s' % (k, u.split('/')[-1]) for k, v in _g58_db.items()
                     for u in (v.get('extra') or []) if _g58_bmp(u)]
    _g58_js_bmp = ['%s→%s' % (k, u.split('/')[-1]) for k, us in gal.items()
                   for u in (us or []) if _g58_bmp(u)]
    if _g58_data_bmp:
        problems.append('数据层图组还有 .bmp 外链 %d 条（如 %s）→ '
                        'python tools/localize_gallery_imgs.py'
                        % (len(_g58_data_bmp), _g58_data_bmp[0]))
    if _g58_js_bmp:
        problems.append('导出层图组还有 .bmp 外链 %d 条（如 %s）→ '
                        'python tools/localize_gallery_imgs.py && python tools/export_db.py'
                        % (len(_g58_js_bmp), _g58_js_bmp[0]))
    _g58_led_path = os.path.join(ROOT, 'data', 'gallery_local.json')
    _g58_ledger = (json.load(io.open(_g58_led_path, encoding='utf-8'))
                   if os.path.exists(_g58_led_path) else {})
    _g58_locals = sorted({u for us in gal.values() for u in (us or [])
                          if isinstance(u, str) and u.startswith('img/gallery/')})
    _g58_miss, _g58_bad, _g58_fat = [], [], []
    for rel in _g58_locals:
        ap = os.path.join(ROOT, rel.replace('/', os.sep))
        if not os.path.exists(ap):
            _g58_miss.append(rel)
            continue
        meta = _g58_ledger.get(rel)
        if not meta or not meta.get('src') or not _g58_bmp(meta.get('src')):
            _g58_bad.append('%s(账本缺失/源不对)' % rel)
        w, h = _webp_wh(ap)
        if w is None or h is None:
            _g58_bad.append('%s(不是 WebP)' % rel)
        else:
            if not 320 <= w <= 640:
                _g58_bad.append('%s(宽 %d)' % (rel, w))
            if meta and (meta.get('w') != w or meta.get('h') != h):
                _g58_bad.append('%s(账本 %sx%s ≠ 实测 %dx%d)'
                                % (rel, meta.get('w'), meta.get('h'), w, h))
        n = os.path.getsize(ap)
        if n > 60 * 1024:
            _g58_fat.append('%s %dKB' % (rel, n // 1024))
    _g58_ghost = sorted(r for r in _g58_ledger if r not in _g58_locals)
    if _g58_miss:
        problems.append('站内图组文件缺失 %d 张（如 %s）→ python tools/localize_gallery_imgs.py'
                        % (len(_g58_miss), '、'.join(_g58_miss[:3])))
    if _g58_bad:
        problems.append('站内图组文件/账本对不上 %d 张（如 %s）→ python tools/localize_gallery_imgs.py'
                        % (len(_g58_bad), '、'.join(_g58_bad[:3])))
    if _g58_fat:
        problems.append('站内图组单张超过 60KB %d 张（如 %s）→ 检查 QUALITY/MAX_BYTES'
                        % (len(_g58_fat), '、'.join(_g58_fat[:3])))
    if _g58_ghost:
        problems.append('图组站内账本有 %d 条幽灵记录（如 %s）→ '
                        'python tools/localize_gallery_imgs.py 或清理账本'
                        % (len(_g58_ghost), '、'.join(_g58_ghost[:3])))
except Exception as e:
    problems.append('图组站内图校验失败（%s）' % e)

# 59) 地区数据不许再进首屏模块图（欢迎页只问一句称呼，183KB 一个字节都用不到）
#     2026-12 前：app.js 静态 import china-data.js，后者开头又静态 import 9 个
#     js/data/*.js（183KB raw / 46KB gzip）—— 欢迎页的输入框要等它们下完、解析完才可用。
#     现在浏览器走 china-data-lite.js（SPOT_TYPE 零依赖、PROVINCES 先空数组、
#     loadProvinces() 动态 import 9 个文件），Node 工具仍走 china-data.js 同步完整版。
#     守四件事：① 首屏链路（app/lexicon/search-core/lite）不得静态引 data/ 或完整版；
#     ② lite 必须把 js/data 下的每个文件都动态 import 到；③ 完整版仍静态导出 PROVINCES；
#     ④ SPOT_TYPE 表只定义一份。
try:
    _fd59 = {}
    for _n in ('app.js', 'china-data-lite.js', 'china-data.js', 'lexicon.js',
               'search-core.js', 'spot-types.js'):
        _fd59[_n] = io.open(os.path.join(JS, _n), encoding='utf-8').read()

    def _static_specs59(src):
        """取出静态 import 的模块路径；import() 动态调用不算。"""
        out = []
        for m in re.finditer(r'^\s*import\s+(?:[^;\'"]*?\s+from\s+)?[\'"]([^\'"]+)[\'"]', src, re.M):
            out.append(m.group(1))
        return out

    def _data_leak59(src):
        return [s for s in _static_specs59(src)
                if s.startswith('./data/') or s in ('./china-data.js', './spot-index.js')]

    _st59 = (_data_leak59("import { A } from './data/zhixia.js';") == ['./data/zhixia.js']
             and _data_leak59("import { P } from './china-data.js';") == ['./china-data.js']
             and _data_leak59("import { SPOT_TYPE } from './spot-types.js';") == []
             and _data_leak59("await import('./data/zhixia.js');") == []
             and _data_leak59("await import('./spot-index.js');") == [])
    if not _st59:
        problems.append('首屏数据闸门自检失败（静态 import 判据没生效）—— 闸门已失效')
    _leak59 = []
    for _n in ('app.js', 'china-data-lite.js', 'lexicon.js', 'search-core.js'):
        for _s in _data_leak59(_fd59[_n]):
            _leak59.append('%s → %s' % (_n, _s))
    if _leak59:
        problems.append('首屏又静态拉进地区数据（%s）—— 欢迎页白下，'
                        '请走 china-data-lite.js 的 loadProvinces()' % '、'.join(_leak59))
    _dyn59 = set(re.findall(r"import\(['\"]\./data/([a-z]+)\.js['\"]\)",
                             _fd59['china-data-lite.js']))
    _all59 = {f[:-3] for f in os.listdir(os.path.join(JS, 'data')) if f.endswith('.js')}
    if _dyn59 != _all59:
        problems.append('china-data-lite.js 漏了/多了地区数据文件（漏 %s，多 %s）'
                        % (sorted(_all59 - _dyn59), sorted(_dyn59 - _all59)))
    if not re.search(r'export\s+const\s+PROVINCES\s*=\s*\[', _fd59['china-data.js']):
        problems.append('china-data.js 丢失同步 PROVINCES 导出（Node 工具/单测依赖）')
    _tydef59 = [f for f in os.listdir(JS) if f.endswith('.js')
                and 'export const SPOT_TYPE' in io.open(os.path.join(JS, f), encoding='utf-8').read()]
    if _tydef59 != ['spot-types.js']:
        problems.append('SPOT_TYPE 表应只在 spot-types.js 定义一份，实际：%s'
                        % ('、'.join(sorted(_tydef59)) or '无'))
except Exception as e:
    problems.append('首屏数据闸门校验失败（%s）' % e)

# 60) merge_baike 写库闸门（2026-12-25）
#     旧版合并脚本按裸名直写 desc_db / long_db / img_db：不过 place_guard、不读
#     拉黑账本、重名景点串城、主图不看词条标题、图组整库重刷。当天另一条数据
#     维护自动化重跑它，dry-run 就能复现 70 条简介 + 290 条长介绍 + 63 张主图 +
#     1538 处图组被改回旧值。现在它只通过 plan() 的闸门写库：这里 ① 跑构造样本
#     自检（每道闸门各有一个反例）；② 拿当前真实数据再算一遍，任何拟写入都必须
#     通过同样的闸门且不碰已有内容 / 重名裸键 / 拉黑账本。
try:
    sys.path.insert(0, os.path.join(ROOT, 'tools'))
    import merge_baike as _mb60                               # noqa: E402
    for _x in _mb60.selftest():
        problems.append('merge_baike 闸门自检失败：%s' % _x)
    _sp60 = json.load(io.open(os.path.join(ROOT, 'data', 'spots_uniq.json'), encoding='utf-8'))
    _dup60 = _mb60.dup_names(_sp60)
    _key60 = {_mb60.spot_key(s, _dup60) for s in _sp60}
    _byk60 = {_mb60.spot_key(s, _dup60): s for s in _sp60}
    _led60 = _mb60.load_ledgers()

    def _j60(fn):
        return json.load(io.open(os.path.join(ROOT, 'data', fn), encoding='utf-8'))

    _img60 = _j60('img_db.json')
    _w60, _ = _mb60.plan(_sp60, _j60('baike_api_db.json'), _j60('baike_db.json'),
                         _j60('baike_img_local.json'), _img60, _j60('desc_db.json'),
                         _j60('long_db.json'), _led60)
    for _k, _v in _w60['desc'].items():
        _s = _byk60.get(_k)
        if not _s:
            problems.append('merge_baike 拟写入幽灵简介键 %s' % _k)
        elif _s['name'] in _dup60 and _k == _s['name']:
            problems.append('merge_baike 拟写入重名裸名简介键 %s' % _k)
        elif _mb60.in_ledger(_s['name'], _k, _led60['desc_block']) or \
                _mb60.in_ledger(_s['name'], _k, _led60['desc_dropped']) or \
                _mb60.in_ledger(_s['name'], _k, _led60['bb_desc_reject']):
            problems.append('merge_baike 拟写入拉黑景点简介 %s' % _k)
        elif not _mb60.desc_ok(_v[0], _s['name'], _s.get('city', ''), _s.get('prov', '')):
            problems.append('merge_baike 拟写入未过闸门简介 %s' % _k)
    for _k, _v in _w60['long'].items():
        _s = _byk60.get(_k)
        if not _s:
            problems.append('merge_baike 拟写入幽灵长介绍键 %s' % _k)
        elif _mb60.long_reject(_v, [(_s.get('prov', ''), _s.get('city', ''))],
                               ok=(_s['name'] in _led60['long_ok']), name=_s['name']):
            problems.append('merge_baike 拟写入未过长闸门长介绍 %s' % _k)
        elif _s.get('city', '') not in _v:
            problems.append('merge_baike 拟写入未提本市的长介绍 %s' % _k)
    for _k, _v in _w60['img'].items():
        _s = _byk60.get(_k)
        if not _s:
            problems.append('merge_baike 拟写入幽灵主图键 %s' % _k)
        elif _s['name'] in _dup60 and _k == _s['name']:
            problems.append('merge_baike 拟写入重名裸名主图键 %s' % _k)
        else:
            _cur = _img60.get(_k) or {}
            if _cur and (_cur.get('src') in _mb60.MANUAL_IMG_SRC
                         or _cur.get('u') == _v.get('u')):
                problems.append('merge_baike 拟覆盖已有/人工核过主图 %s' % _k)
except Exception as e:
    problems.append('merge_baike 闸门校验失败（%s）' % e)

# 61) 省/市目录 js/spot-index.js（2026-12-28）
#     省网格 / 城市网格只需要省、市两级的卡片字段与每市景点数，不需要 1888 处
#     景点本身（183KB raw / 46KB gzip）。目录由 tools/build-spot-index.mjs 从
#     js/data/*.js 生成，浏览器进站先只下它（43KB raw / 9KB gzip），点进某市或
#     搜索时才 loadSpots() 下完整景点表。这里守五件事：
#     ① 目录必须是合法 JSON、结构只到「市 + 景点数」（spots 是整数而不是数组）；
#     ② 省/市/景点数量与 data/spots_uniq.json 对得上；
#     ③ `node tools/build-spot-index.mjs --check` 通过（改了 js/data 没重跑就报）；
#     ④ 浏览器入口必须动态 import 它（不能静态进首屏），且 9 个 js/data 只在
#        loadSpots() 里 dynamic import，loadProvinces() 里不许出现；
#     ⑤ 判据自检：spots 写成数组 / 数量对不上时必须报错（防空转）。
try:
    _idx_path = os.path.join(JS, 'spot-index.js')
    _idx_src = io.open(_idx_path, encoding='utf-8').read()
    _m61 = re.search(r'export\s+const\s+REGION_INDEX\s*=\s*(\[[\s\S]*\]);', _idx_src)
    _idx = json.loads(_m61.group(1)) if _m61 else None

    def _idx_issues61(idx, spots_json):
        """目录结构 + 和 spots_uniq 的数量核对。返回问题列表（空 = 合格）。"""
        out = []
        if not isinstance(idx, list) or len(idx) != 34:
            out.append('省份数不是 34')
            return out
        want = {}
        for s in spots_json:
            want[(s['prov'], s['city'])] = want.get((s['prov'], s['city']), 0) + 1
        got = {}
        for p in idx:
            for k in ('n', 'c', 'cap', 'cover', 'desc'):
                if not isinstance(p.get(k), str) or not p[k]:
                    out.append('%s 缺字段 %s' % (p.get('n'), k))
            for c in p.get('cities', []):
                n = c.get('spots')
                if not isinstance(n, int) or isinstance(n, bool) or n <= 0:
                    out.append('%s/%s 的 spots 不是正整数（目录不该带景点对象）' % (p.get('n'), c.get('n')))
                    continue
                for k in ('cover', 'desc'):
                    if not isinstance(c.get(k), str) or not c[k]:
                        out.append('%s/%s 缺字段 %s' % (p.get('n'), c.get('n'), k))
                got[(p['n'], c['n'])] = n
        if got != want:
            miss = sorted(set(want) - set(got))
            extra = sorted(set(got) - set(want))
            diff = sorted(k for k in set(got) & set(want) if got[k] != want[k])
            out.append('与 spots_uniq 对不上：缺市 %d、多市 %d、数量不符 %d'
                       % (len(miss), len(extra), len(diff)))
        return out

    _sp61 = json.load(io.open(os.path.join(ROOT, 'data', 'spots_uniq.json'), encoding='utf-8'))
    # ⑤ 判据自检：把目录里某市的 spots 换成数组（=把景点塞回目录）必须能被抓出
    _bad61 = json.loads(json.dumps(_idx)) if _idx else [{}]
    try:
        _bad61[0]['cities'][0]['spots'] = ['故宫']
    except Exception:
        pass
    _st61 = (bool(_bad61) and bool(_idx_issues61(_bad61, _sp61)))
    if not _st61:
        problems.append('省/市目录闸门自检失败（spots 写成数组也判合格）—— 闸门已失效')
    if _idx is None:
        problems.append('js/spot-index.js 解析失败（缺 export const REGION_INDEX = [...]）')
    else:
        for _x in _idx_issues61(_idx, _sp61):
            problems.append('js/spot-index.js: %s' % _x)
    if os.path.getsize(_idx_path) > 64 * 1024:
        problems.append('js/spot-index.js 超过 64KB（%dB）—— 目录里混进了景点表？'
                        % os.path.getsize(_idx_path))
    # ③ 与 js/data/*.js 同步（由生成脚本自己核对，避免两处解析口径）
    try:
        import subprocess
        _r61 = subprocess.run(['node', os.path.join(ROOT, 'tools', 'build-spot-index.mjs'), '--check'],
                              cwd=ROOT, capture_output=True, text=True, timeout=30)
        if _r61.returncode != 0:
            problems.append('js/spot-index.js 与 js/data/*.js 不一致（%s）→ '
                            'node tools/build-spot-index.mjs' % (_r61.stderr or _r61.stdout).strip()[:80])
    except Exception as e:
        problems.append('js/spot-index.js 同步检查失败（%s）' % e)
    # ④ 加载分层：目录必须走动态 import；9 个 js/data 只在 loadSpots() 里引
    _lite61 = io.open(os.path.join(JS, 'china-data-lite.js'), encoding='utf-8').read()
    if not re.search(r"import\(\s*['\"]\./spot-index\.js['\"]\s*\)", _lite61):
        problems.append('china-data-lite.js 没有动态 import ./spot-index.js')
    if not re.search(r'export\s+function\s+loadSpots\s*\(', _lite61) or \
            not re.search(r'export\s+function\s+loadProvinces\s*\(', _lite61):
        problems.append('china-data-lite.js 缺 loadProvinces() / loadSpots() 两级入口')
    _lp61 = _lite61.split('export function loadProvinces')[1].split('export function loadSpots')[0] \
        if 'export function loadProvinces' in _lite61 and 'export function loadSpots' in _lite61 else ''
    if './data/' in _lp61:
        problems.append('loadProvinces() 里又去 import js/data 了 —— 省/市层会白下 183KB 景点表')
    _ls61 = _lite61.split('export function loadSpots')[1] if 'export function loadSpots' in _lite61 else ''
    if './data/' not in _ls61:
        problems.append('loadSpots() 没有加载 js/data/*.js')
    if not re.search(r'\bensureSpots\b', io.open(os.path.join(JS, 'app.js'), encoding='utf-8').read()):
        problems.append('app.js 缺 ensureSpots()（景点层/搜索没有按需加载景点表）')
except Exception as e:
    problems.append('省/市目录校验失败（%s）' % e)

# 62) 景点卡片兜底简介：没有词条简介的景点，js/data 里的手写 d 就是用户在卡片和
#     详情页看到的全部说明。早期 d 多为 2~6 字关键词（「乡村。」「瀑布。」「5A。」），
#     一旦该景点没有本地词条（52 处），页面上就只剩这几个字 —— 读起来像残缺数据。
#     规则：凡是没有词条简介的景点，d 必须是一句完整的话（去掉句号 ≥10 字）；
#     有词条简介的景点 d 只是降级兜底，不在此限。
try:
    def _parse_spots62():
        out = {}
        data_dir = os.path.join(JS, 'data')
        for fn in sorted(os.listdir(data_dir)):
            if not fn.endswith('.js'):
                continue
            prov = city = ''
            for ln in io.open(os.path.join(data_dir, fn), encoding='utf-8'):
                mp = re.search(r"\{ n: '([^']+)', c: '[^']+'", ln)
                if mp and ', cap:' in ln:
                    prov = mp.group(1)
                    city = ''
                    continue
                mc = re.search(r"\{ n: '([^']+)', desc: '", ln)
                if mc:
                    city = mc.group(1)
                    continue
                for m in re.finditer(r"\{ n: '([^']+)', t: '([^']+)', d: '([^']*)' \}", ln):
                    out[(prov, city, m.group(1))] = m.group(3)
        return out

    def _thin_desc62(spots, dmap, desc_db):
        """无词条简介的景点里，兜底 d 不足 10 字（去掉句号）的清单。"""
        cnt = {}
        for s in spots:
            cnt[s['name']] = cnt.get(s['name'], 0) + 1
        dup = {n for n, c in cnt.items() if c > 1}
        thin = []
        for s in spots:
            k = '%s|%s|%s' % (s.get('prov', ''), s.get('city', ''), s['name']) \
                if s['name'] in dup else s['name']
            if desc_db.get(k) or (s['name'] not in dup and desc_db.get(s['name'])):
                continue
            d = dmap.get((s.get('prov', ''), s.get('city', ''), s['name']))
            if d is None or len(d.rstrip('。')) < 10:
                thin.append((s['name'], d))
        return thin

    _d62_map = _parse_spots62()
    _sp62 = json.load(io.open(os.path.join(ROOT, 'data', 'spots_uniq.json'), encoding='utf-8'))
    if len(_d62_map) != len(_sp62):
        problems.append('js/data 景点解析数 %d ≠ spots_uniq %d（兜底简介校验口径失效）'
                        % (len(_d62_map), len(_sp62)))
    _desc62 = js_obj(os.path.join(JS, 'spot-desc-db.js'), 'SPOT_DESC_DB')
    _thin62 = _thin_desc62(_sp62, _d62_map, _desc62)
    if _thin62:
        problems.append('无词条景点的兜底简介不足 10 字 %d 处（如 %s）→ '
                        '在 js/data/*.js 把 d 写成一句完整说明'
                        % (len(_thin62), '、'.join('%s「%s」' % (n, d or '') for n, d in _thin62[:3])))
    # 判据自检：合成一处无词条景点的短碎片 d，必须被判出来（防止规则静默失效）
    _st62 = _thin_desc62([{'prov': '测', 'city': '试', 'name': '样例景点'}],
                         {('测', '试', '样例景点'): '公园。'}, {})
    if [x[0] for x in _st62] != ['样例景点']:
        problems.append('兜底简介闸门自检失败（短碎片 d 未被判出）—— 闸门已失效')
except Exception as e:
    problems.append('兜底简介校验失败（%s）' % e)

# 63) 历史沿革末尾不得粘着「外部链接 / 参考资料」栏残渣
#     维基全文的「外部链接 / 参考」小节被抽成纯文本后会直接粘在正文最后，详情页
#     「展开全文」就能看到链接文字、书目 ISBN、图注、参见（2026-12-31 清理 98 条）。
#     规则：① 通用规则：末尾不得再出现《钦定古今图书集成》整栏（common.GJT_TAIL）；
#           ② 账本 data/long_ref_trim.json 每条都已裁干净（不以 cut 结尾、字数/结尾对得上）；
#           ③ 账本键必须都在库里（无幽灵）；④ 尾部常见外链/书目特征 0 命中；
#           ⑤ 自检：残渣样例必须判出来、干净正文不误报，clean_wiki_sections 真的裁得掉。
try:
    from common import GJT_TAIL as _GJT63, clean_wiki_sections as _cws63

    _REF_TAIL63 = (
        ('《钦定古今图书集成》外链栏', _GJT63),
        ('网址', re.compile(r'https?://\S*$|www\.\S*$', re.I)),
        ('ISBN 书目', re.compile(r'ISBN[^。]{0,60}。?$', re.I)),
        ('官方网站/主页', re.compile(r'官方(?:网站|网址|主页|网页|微博|微信公众号)[。.]?$')),
        ('参见', re.compile(r'（参见[^）]{0,30}）[。]?$')),
        ('参考栏标题', re.compile(r'【(?:参考|参考资料|外部链接|参见)】')),
        ('存档标签', re.compile(r'(?:页面存档|原始内容|已失效)')),
    )

    def _ref_residue63(body):
        """长介绍末尾像不像「外部链接 / 参考资料」栏残渣；命中返回类别名，否则 None。"""
        for _nm, _rx in _REF_TAIL63:
            if _rx.search(body):
                return _nm
        return None

    _trim63 = json.load(io.open(os.path.join(ROOT, 'data', 'long_ref_trim.json'), encoding='utf-8'))
    _long63 = json.load(io.open(os.path.join(ROOT, 'data', 'long_db.json'), encoding='utf-8'))
    if len(_trim63) < 50:
        problems.append('data/long_ref_trim.json 只有 %d 条（应 ≥50 条）—— 账本被清空会让下面的校验空转'
                        % len(_trim63))
    _bad63 = []
    for _k, _ent in _trim63.items():
        _b = _long63.get(_k)
        if not isinstance(_b, str):
            _bad63.append('%s（库里没有这条）' % _k)
            continue
        if not _ent.get('cut') or not _ent.get('why') or not _ent.get('tail'):
            _bad63.append('%s（账本缺 cut/why/tail）' % _k)
            continue
        if _b.endswith(_ent['cut']):
            _bad63.append('%s（残渣还在）' % _k)
            continue
        if len(_b) != _ent['after'] or not _b.endswith(_ent['tail']):
            _bad63.append('%s（%d 字/结尾与账本 %d 字对不上）' % (_k, len(_b), _ent['after']))
    if _bad63:
        problems.append('已裁的长介绍又长出外链/参考残渣，或与账本对不上 %d 条（如 %s）→ '
                        'python tools/clean_wiki_refs.py'
                        % (len(_bad63), '、'.join(_bad63[:3])))
    _res63 = []
    for _k, _v in _long63.items():
        _why = _ref_residue63(_v)
        if _why:
            _res63.append((_k, _why))
    if _res63:
        problems.append('长介绍末尾残留外部链接/参考栏 %d 条（如 %s）→ python tools/clean_wiki_refs.py'
                        % (len(_res63), '、'.join('%s「%s」' % x for x in _res63[:3])))
    # 判据自检：合成的残渣必须判出来、干净正文不能误报、通用规则确实接进了清洗
    _gjt63 = '《钦定古今图书集成·方舆汇编·山川典·恒山部》，出自陈梦雷《古今图书集成》。'
    if _ref_residue63('恒山主峰海拔2016.1米。' + _gjt63) is None:
        problems.append('外链残渣闸门自检失败：尾部《钦定古今图书集成》未被判出')
    if _ref_residue63('山势雄伟。景区官方网站。') is None:
        problems.append('外链残渣闸门自检失败：尾部「官方网站。」未被判出')
    if _ref_residue63('主峰海拔2016.1米。景区位于山西省大同市。') is not None:
        problems.append('外链残渣闸门自检失败：干净正文被误判')
    if '钦定古今图书集成' in _cws63('恒山主峰海拔2016.1米。' + _gjt63):
        problems.append('common.clean_wiki_sections 没有接入 GJT_TAIL（新抓的数据还会带尾巴）')
    if '钦定古今图书集成' not in _cws63('馆内藏有《钦定古今图书集成》一部，为镇馆之宝。此后又扩建东院。'):
        problems.append('common.clean_wiki_sections 误删了正文中间提到的《钦定古今图书集成》')
except Exception as e:
    problems.append('外链残渣校验失败（%s）' % e)

# 64) 简介 / 长介绍不得以「...」截断的半句收尾
#     百科摘要接口在约 400 字处硬截断并补上「...」，抓进 desc_db / long_db 后
#     详情页「展开全文」读到的最后一句就断在半截（2026-12 全量扫出简介 122 条、
#     长介绍 16 条，均恰为 403 字）。tools/trim_trunc_tail.py 按末句 。！？
#     裁掉残尾，账本 data/text_tail_trim.json 逐条留痕。本项守三头：
#       ① 简介库（导出的 SPOT_DESC_DB）与长介绍库（data/long_db.json）都不许
#          再出现以「...」/「…」结尾的文本；
#       ② 账本每条都已落地（当前文本字数/结尾与 after/tail 对得上，且不是截断样）；
#       ③ 自检：截断样例判得出、正常句号结尾不误报、trim_tail 真能把半句残尾裁干净。
try:
    from trim_trunc_tail import ends_truncated as _tr64, trim_tail as _tt64

    _desc64 = js_obj(os.path.join(JS, 'spot-desc-db.js'), 'SPOT_DESC_DB') or {}
    _long64 = json.load(io.open(os.path.join(ROOT, 'data', 'long_db.json'), encoding='utf-8'))
    _book64 = json.load(io.open(os.path.join(ROOT, 'data', 'text_tail_trim.json'), encoding='utf-8'))

    # ① 两个库都不许再有省略号收尾
    _hits64 = []
    for _k, _v in _desc64.items():
        if _tr64(_v if isinstance(_v, str) else (_v[0] if isinstance(_v, list) and _v else '')):
            _hits64.append('简介:' + _k)
    for _k, _v in _long64.items():
        if isinstance(_v, str) and _tr64(_v):
            _hits64.append('长介绍:' + _k)
    if _hits64:
        problems.append('简介/长介绍以「...」截断的半句收尾 %d 条（如 %s）→ python tools/trim_trunc_tail.py'
                        % (len(_hits64), '、'.join(_hits64[:3])))

    # ② 账本必须落地（逐条核对 after/tail，防止清洗后又被别的工具改回去）
    if not isinstance(_book64, dict):
        problems.append('data/text_tail_trim.json 结构不对（应为 {desc:{…}, long:{…}}）')
    else:
        _d64 = _book64.get('desc') if isinstance(_book64.get('desc'), dict) else {}
        _l64 = _book64.get('long') if isinstance(_book64.get('long'), dict) else {}
        _ldup64 = json.load(io.open(os.path.join(ROOT, 'data', 'long_dup.json'), encoding='utf-8'))
        if len(_d64) < 100 or len(_l64) < 10:
            problems.append('data/text_tail_trim.json 只有 简介 %d / 长介绍 %d 条（应 ≥100 / ≥10）'
                            '—— 账本被清空会让下面的校验空转' % (len(_d64), len(_l64)))
        _b64 = []
        for _sec, _led, _get in (
                ('简介', _d64, lambda k: (_desc64.get(k) if isinstance(_desc64.get(k), str)
                                        else ((_desc64.get(k) or [None])[0]
                                              if isinstance(_desc64.get(k), list) else None))),
                ('长介绍', _l64, lambda k: _long64.get(k))):
            for _k, _ent in _led.items():
                _t = _get(_k)
                if not isinstance(_t, str):
                    # 裁掉残尾后整条长介绍可能只剩「复述简介」，trim_dup_long 会把它删掉；
                    # 账本带 dropped=dup 且 long_dup 里有 drop 记录时放行（简介账本仍留着原文）
                    if (_sec == '长介绍' and _ent.get('dropped') == 'dup'
                            and (_ldup64.get(_k) or {}).get('action') == 'drop'):
                        continue
                    _b64.append('%s:%s（库里没有这条）' % (_sec, _k))
                elif not _ent.get('cut') or not _ent.get('why') or not _ent.get('tail'):
                    _b64.append('%s:%s（账本缺 cut/why/tail）' % (_sec, _k))
                elif _tr64(_t):
                    _b64.append('%s:%s（仍是省略号结尾）' % (_sec, _k))
                elif len(_t) != _ent.get('after') or not _t.endswith(_ent.get('tail') or '\0'):
                    _b64.append('%s:%s（%d 字/结尾与账本 %d 字对不上）'
                                % (_sec, _k, len(_t), _ent.get('after', -1)))
        if _b64:
            problems.append('省略号截断账本与库对不上 %d 条（如 %s）→ 重跑 python tools/trim_trunc_tail.py'
                            % (len(_b64), '、'.join(_b64[:3])))

    # ③ 判据自检：截断样例必须判出来、干净结尾不误报、裁完必须落在完整句号上
    if not _tr64('尾句断在半截...') or not _tr64('尾句断在半截…') or _tr64('以句号收尾。'):
        problems.append('省略号截断闸门自检失败：判据认不出 ... / … 或误判正常结尾')
    _keep64, _cut64 = _tt64('甲' * 50 + '乙' * 20 + '。' + '丙' * 10 + '丁' * 20 + '半截残句...')
    if (not _keep64 or not _keep64.endswith('。') or _tr64(_keep64)
            or '半截残句' in _keep64 or not _cut64.endswith('...')):
        problems.append('省略号截断闸门自检失败：trim_tail 没有把半句残尾裁干净')
    if _tt64('甲' * 80 + '。')[0] is not None:
        problems.append('省略号截断闸门自检失败：正常句号结尾被 trim_tail 改动')
except Exception as e:
    problems.append('省略号截断残尾校验失败（%s）' % e)

# 65) Photon 来源坐标必须真的在本市（同省异市的同名点不许写进来）
#     2027-01-02：fetch_coords.feature_ok 旧判据是「任一行政区字段命中本市**或**本省」，
#     省字段一票就放行 —— 同省异市的同名点被写成坐标。实测 3 条 osm 坐标跑到了
#     200~350km 外的另一座城（廊坊龙泉寺→邢台、奉节龙桥河→涪陵一条 primary 道路、
#     唐山南湖公园→省外方向），其中前两条已删除、唐山南湖改用维基词条坐标。
#     本项守两头：① 全库不再有偏离本城（除自身外中位中心 >160km）的 osm 坐标；
#     ② 闸门自检：同省异市 / 同名道路 / 外省同市名必须拦下，同城 / 县级市同名 /
#        本城中位 60km 内必须放行（防止判据被改回旧写法后检查空转）。
try:
    from fetch_coords import feature_ok as _ph_ok, haversine_km as _ph_km
    _ph_db = js_obj(os.path.join(JS, 'coords-db.js'), 'COORD_DB') or {}
    _ph_spots = json.load(io.open(os.path.join(ROOT, 'data', 'spots_uniq.json'), encoding='utf-8'))
    _ph_cnt = {}
    for _s in _ph_spots:
        _ph_cnt[_s['name']] = _ph_cnt.get(_s['name'], 0) + 1

    def _ph_key(_s):
        return ('%s|%s|%s' % (_s['prov'], _s['city'], _s['name'])
                if _ph_cnt.get(_s['name'], 0) > 1 else _s['name'])

    _ph_pts = {}
    for _s in _ph_spots:
        _v = _ph_db.get(_ph_key(_s))
        if (isinstance(_v, list) and len(_v) >= 2
                and isinstance(_v[0], (int, float)) and isinstance(_v[1], (int, float))):
            _ph_pts.setdefault((_s['prov'], _s['city']), []).append((_ph_key(_s), _v[0], _v[1]))
    _ph_far = []
    for _s in _ph_spots:
        _k = _ph_key(_s)
        _v = _ph_db.get(_k)
        if not (isinstance(_v, list) and len(_v) > 2 and _v[2] == 'osm'):
            continue
        _others = [(lo, la) for kk, lo, la in _ph_pts.get((_s['prov'], _s['city']), []) if kk != _k]
        if len(_others) < 2:
            continue
        _lons = sorted(x[0] for x in _others)
        _lats = sorted(x[1] for x in _others)
        _d = _ph_km((_v[0], _v[1]), (_lons[len(_lons) // 2], _lats[len(_lats) // 2]))
        if _d > 160:
            _ph_far.append('%s·%s %s（离本城 %.0fkm）' % (_s['prov'], _s['city'], _s['name'], _d))
    if _ph_far:
        problems.append('Photon（osm）坐标落在本城之外 %d 条（如 %s）→ 删掉错点或按同市重查'
                        % (len(_ph_far), '、'.join(_ph_far[:3])))

    def _ph_feat(_name, _coord, _val, **kw):
        _prop = {'name': _name, 'osm_value': _val, 'country': '中国'}
        _prop.update(kw)
        return {'properties': _prop, 'geometry': {'coordinates': list(_coord)}}

    _ph_bad = []
    if _ph_ok(_ph_feat('西塘', (118.787, 28.825), 'hamlet', city='衢州市', state='浙江省'),
              '西塘', '嘉兴', '浙江'):
        _ph_bad.append('放行了同省异市（西塘→衢州）')
    if _ph_ok(_ph_feat('龙桥河', (107.311, 29.695), 'primary', city='涪陵区', state='重庆市'),
              '龙桥河', '奉节', '重庆'):
        _ph_bad.append('放行了同名道路（龙桥河→涪陵 primary）')
    if _ph_ok(_ph_feat('龙泉寺', (114.165, 37.078), 'hamlet', city='邢台市', state='河北省'),
              '龙泉寺', '廊坊', '河北', (116.7, 39.5, 2)):
        _ph_bad.append('放行了同省异市（龙泉寺→邢台）')
    if _ph_ok(_ph_feat('西塘', (120.92, 30.95), 'town', city='嘉兴市', state='浙江省'),
              '西塘', '嘉兴', '江苏'):
        _ph_bad.append('放行了外省（省份不符）')
    if not _ph_ok(_ph_feat('西塘', (120.92, 30.95), 'town', city='嘉兴市', county='嘉善县', state='浙江省'),
                  '西塘', '嘉兴', '浙江'):
        _ph_bad.append('误拦同城市名匹配')
    if not _ph_ok(_ph_feat('龙泉', (119.13, 28.07), 'town', county='龙泉市', state='浙江省'),
                  '龙泉', '丽水', '浙江'):
        _ph_bad.append('误拦县级市同名（龙泉市）')
    if not _ph_ok(_ph_feat('沈园', (120.585, 30.0), 'tourism', state='浙江省'),
                  '沈园', '绍兴', '浙江', (120.58, 30.0, 3)):
        _ph_bad.append('误拦本城中位 60km 内')
    if _ph_bad:
        problems.append('Photon 本市闸门自检失败：' + '；'.join(_ph_bad))
except Exception as e:
    problems.append('Photon 坐标本市闸门校验失败（%s）' % e)

print('检查完成：%d 个问题' % len(problems))
for p in problems:
    print('  ✗', p)
sys.exit(1 if problems else 0)
