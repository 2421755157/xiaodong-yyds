#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""夜游神 · 数据管线公共模块
仅依赖标准库。网络默认直连；需要本地代理时用 PROXY 指定
（如 PROXY=http://127.0.0.1:7890），设 PROXY= 或不设都是直连。

早先这里写死 PROXY=http://127.0.0.1:7890，代理一关，所有抓取脚本都静默失败：
urllib 报 WinError 10061（目标计算机积极拒绝），而 get_json 把异常吞掉返回 None，
表现成"维基接口不可达""这条景点查不到"——数据不更新，日志里却看不出原因。
"""
import html, json, os, re, time, urllib.parse, urllib.request

# ── 路径 ──
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
JS = os.path.join(ROOT, 'js')
DATA = os.path.join(ROOT, 'data')
os.makedirs(DATA, exist_ok=True)

PROXY = os.environ.get('PROXY', '').strip()
# 空字符串 = 不走代理（ProxyHandler({}) 会清掉系统注册表里的代理设置）
_opener = urllib.request.build_opener(
    urllib.request.ProxyHandler({'http': PROXY, 'https': PROXY} if PROXY else {}))


def open_url(req, timeout=25):
    """统一出口：所有抓取脚本走同一个 opener，代理设置只有一处"""
    return _opener.open(req, timeout=timeout)


def http_get(url, headers=None, timeout=25, retries=1, backoff=0.6,
             data=None, method=None):
    """GET/POST 统一出口：走 open_url、带重试；失败抛最后一次异常。

    headers 缺省只带 UA（UA 若已给则保留）。retries 是总尝试次数（1 = 不重试）。
    以前有十几个工具各自 `urllib.request.urlopen()`：既绕过 PROXY 设置，
    重试/超时也各写一份（有的零重试），坏一次就整批失败或整轮空转。
    """
    last = None
    for i in range(max(1, retries)):
        try:
            h = dict(headers or {})
            h.setdefault('User-Agent', UA)
            req = urllib.request.Request(url, data=data, headers=h, method=method)
            with open_url(req, timeout=timeout) as r:
                return r.read()
        except Exception as e:                      # noqa: BLE001 - 网络层异常统一重试
            last = e
            if i < retries - 1:
                time.sleep(backoff * (i + 1))
    raise last


def http_text(url, headers=None, timeout=25, retries=1, backoff=0.6):
    return http_get(url, headers=headers, timeout=timeout,
                    retries=retries, backoff=backoff).decode('utf-8', 'replace')


def http_json(url, headers=None, timeout=25, retries=2, backoff=0.6):
    """GET 并解析 JSON；失败/非对象返回 None（不抛异常）"""
    try:
        t = http_text(url, headers=headers, timeout=timeout, retries=retries, backoff=backoff)
    except Exception:                               # noqa: BLE001
        return None
    if not t or not t.lstrip().startswith('{'):
        return None
    try:
        d = json.loads(t)
    except Exception:                               # noqa: BLE001
        return None
    return d if isinstance(d, dict) else None

UA = 'NightRoamer/1.0 (https://github.com/2421755157/xiaodong-yyds)'
# 端点用 https：Wikimedia 现会把 http 请求 301 到 https，走 https 可少一跳、更稳
ZHW = 'https://zh.wikipedia.org/w/api.php?'
CMW = 'https://commons.wikimedia.org/w/api.php?'
WD = 'https://www.wikidata.org/w/api.php?'

# ── 文本清洗 ──
NOISE_PAREN = re.compile(r'（[^）]{0,80}?(满语|蒙古语|穆麟德|转写|拼音|注音|拉丁|英语|藏语|维吾尔|闽南)[^）]{0,80}?）')
PINYIN_PAREN = re.compile(r'（[a-zA-Zāáǎàēéěèīíǐìōóǒòūúǔùüńňǹ\s]{1,12}）')
CJK = re.compile(r'[\u4e00-\u9fff]')

# ── 维基正文里会原样上屏的残留 ──
# 1) HTML 数字实体：词条正文来源里带 &#34; / &#39;，页面对简介用 textContent，
#    于是卡片上直接印出「素有&#34;燕京门户&#34;」这种字面量（4 条简介、5 条长介绍）。
# 2) 行首经纬度：extracts 偶尔把信息框的坐标塞进首段开头，
#    「28°22′N 121°04′E雁荡山，是…」——8 条简介把坐标当成了第一句话。
HTML_ENTITY = re.compile(r'&(?:#\d+|#x[0-9a-fA-F]{1,6}|[a-zA-Z][a-zA-Z0-9]{1,10});')
LEAD_COORD = re.compile(
    r'^\s*\d{1,3}°[0-9′″\'’。.\s]{0,20}[NS][,，]?\s*'
    r'\d{1,3}°[0-9′″\'’。.\s]{0,20}[EW]\s*')


def clean_text_residue(text):
    """抹掉维基文本里不该上屏的残留（HTML 实体、行首经纬度）。幂等。

    抓取清洗（clean_text / clean_wiki_sections）与存量清洗工具
    tools/clean_text_residue.py 共用这一份。
    """
    if not text:
        return ''
    t = HTML_ENTITY.sub(lambda m: html.unescape(m.group(0)), text)
    return LEAD_COORD.sub('', t)


def get_json(url, retries=5, timeout=25):
    """带重试的 JSON 请求；失败返回 None（不抛异常）"""
    return http_json(url, retries=retries, timeout=timeout, backoff=0.5)


def clean_text(text, name=''):
    """清洗维基词条首段：去注音/转换注、压空白、截取 2~3 句"""
    if not text:
        return ''
    t = text.replace('\n', '').replace('\r', '').strip()
    t = clean_text_residue(t)
    t = NOISE_PAREN.sub('', t)
    t = PINYIN_PAREN.sub('', t)
    t = re.sub(r'\s{2,}', '', t)
    parts = re.split(r'(?<=。)', t)
    out = ''
    for p in parts:
        if not p:
            continue
        if len(out) + len(p) > 170:
            break
        out += p
        if len(out) >= 60:
            break
    out = out.strip()
    if len(CJK.findall(out)) < 12:
        return ''
    if name and out.startswith(name) and len(out) <= len(name) + 4:
        return ''
    return out


# ═══ 维基正文里的排版标记 ═══
# 词条正文走 action=query&prop=extracts&explaintext 取回，小节标题仍是
# 「== 名称 ==」这种维基写法。详情页的「历史沿革」用 textContent 输出纯文本，
# 于是 154 处景点的这一节把「== 参考资料 ==」「=== 宝顶山摩崖造像 ===」原样印在了页面上，
# 末尾还跟着一段书目清单（「[编] 《钦定古今图书集成…》」）。
# 统一在这里抹掉：附录小节（参考资料/延伸阅读/外部链接…）连它后面的一切整段截掉，
# 正文里的小节标题改成「【名称】」，读者能看出分段，但不再看到维基语法。
_META_SECTIONS = (
    '参考资料', '參考資料', '参考文献', '參考文獻', '参考文献列表', '外部链接', '外部連結',
    '参见', '參見', '注释', '註釋', '注解', '脚注', '腳註', '延伸阅读', '延伸閱讀',
    '扩展阅读', '擴展閱讀', '相关条目', '相關條目', '延伸項目', '目录', '目錄',
    '图集', '圖集', '画廊', '畫廊', '图片', '圖片', '参考文献表',
    'bibliography', 'references', 'external links', 'see also',
    'further reading', 'notes', 'sources', 'gallery', 'references cited',
)
_META_SET = {s.lower() for s in _META_SECTIONS}
# 带 = 包装的附录标题。可能独占一行，也可能和前一段挤在同一行（大足石刻的
# 「=== 宝顶山摩崖造像 ===」就紧跟在上一句句号后面），两种都要拦。
INLINE_META_HEAD = re.compile(
    r'={2,6}\s*(?:%s)\s*={2,6}' % '|'.join(re.escape(s) for s in _META_SECTIONS), re.I)
WIKI_HEAD = re.compile(r'={2,6}\s*([^=\n]{1,60}?)\s*={2,6}')
EDIT_LINK = re.compile(r'\[\s*(?:编|編輯|编辑)\s*\]')
# 外链残渣：维基的「（页面存档，存于互联网档案馆）」是给超链接挂的存档标签，
# 抽成纯文本后只剩一个空括号标签，96 处正文末尾挂着它。
ARCHIVE_LABEL = re.compile(r'[（(]\s*(?:页面存档|頁面存檔|原始内容存档)[^）)]{0,30}[）)]')
DEAD_LABEL = re.compile(r'[（(]\s*已失效\s*[）)]')
# 「维基共享资源上的相关多媒体资源：XXX」是侧栏链接的说明文字，8 处夹在正文里
COMMONS_LINE = re.compile(r'维基共享资源[^。！？]{0,60}[。！？]?')
# 「外部链接 / 参考」栏里的《钦定古今图书集成》条目：小节标题被清洗掉之后，
# 整栏书目会直接粘在正文末尾（2026-12-31 实测 27 处，全是山岳词条，读起来就是
# 「《钦定古今图书集成·方舆汇编·山川典·恒山部》，出自陈梦雷《古今图书集成》。），
# 后面往往还跟着同一栏的「官方网站 / 景区网」等链接文字。
# 必须一路匹配到文本结尾才算 —— 正文中间提到这套书（如张氏帅府藏书那一段）
# 后面还有正文，不会命中，避免误删。
_GJT_ENTRY = r'《钦定古今图书集成[^》]{0,40}》(?:，?出自陈梦雷《古今图书集成》)?'
GJT_TAIL = re.compile(r'(?:%s)+[^。《》\n]{0,30}。?$' % _GJT_ENTRY)
_CJK_CHAR = r'\u4e00-\u9fff\u3000-\u303f\uff00-\uffef'


def clean_wiki_sections(text):
    """抹掉维基正文里的排版标记：附录小节截掉、小节标题改成「【名称】」。

    幂等：对已经清洗过的文本再跑一次结果不变（clean_wiki_sections(x) == x）。
    """
    if not text:
        return ''
    t = clean_text_residue(text.replace('\u200b', '').replace('\r', ''))
    # 1) 附录小节及其后的一切（书目、外链、编辑链接）全部不要
    m = INLINE_META_HEAD.search(t)
    if m:
        t = t[:m.start()]
    kept = []
    for ln in t.split('\n'):
        bare = ln.strip().strip('=').strip()
        if bare.lower() in _META_SET:       # 没有 = 包装的旧数据
            break
        kept.append(ln)
    t = '\n'.join(kept)
    # 1b) 没有小节标题的「外部链接」栏：整条《钦定古今图书集成》书目粘在正文末尾
    #     （只删贴到结尾的那一段，正文中间提到这套书的段落不受影响）
    t = GJT_TAIL.sub('', t).rstrip()
    # 2) 正文里的小节标题：「=== 宝顶山摩崖造像 ===」→「【宝顶山摩崖造像】」
    t = WIKI_HEAD.sub(lambda mm: '【%s】' % mm.group(1).strip(), t)
    # 抓回来的正文里还有「标题===正文」这种只有半边等号的残缺标题（提取时把
    # 上一节的收尾等号吞掉了），剩下的等号一律当断句处理，别让它上屏
    t = re.sub(r'={2,}', '。', t)
    # 3) 残留标记与链接残渣：[编]、空括号、存档标签、共享资源侧栏说明
    t = EDIT_LINK.sub('', t)
    t = re.sub(r'\[\s*\]', '', t)
    t = ARCHIVE_LABEL.sub('', t)
    t = DEAD_LABEL.sub('', t)
    t = COMMONS_LINE.sub('', t)
    # 4) 空白：详情页按纯文本渲染，换行只会变成空格，压掉还能省分片字节；
    #    但英文词之间的空格要留（"World Heritage Site" 不能粘成一片）
    t = re.sub(r'\s+', ' ', t)
    t = re.sub(r'(?<=[%s])\s+|\s+(?=[%s])' % (_CJK_CHAR, _CJK_CHAR), '', t)
    t = re.sub(r'([。！？])\1+', r'\1', t)
    # 5) 末尾的空小节标题（「…被称为无终山。【盘山风景】」—— 这一节本来就没内容）
    t = re.sub(r'(?:【[^【】]{1,60}】)+$', '', t)
    t = t.strip().lstrip('，；、： ')
    t = t.rstrip('，；、： ')
    if t and t[-1] not in '。！？）」』”"':
        t += '。'
    return t


# ── 图片相关 ──
BAD_EXT = ('.svg', '.gif', '.pdf', '.tif', '.djvu', '.ogv', '.webm', '.ogg')
BAD_RE = re.compile(
    r'(?:^|[_/\-.])(map|maps|locator|location|logo|banner|collage|diagram|'
    r'coat_of_arms|emblem|flag|seal|symbol|chart|graph|blank|'
    r'satellite|aerial|landsat|nasa|sentinel|modis|cadal|djvu|siku|'
    r'cover|title|index|station|metro|railway|subway|platform|plan)(?:[_/\-.]|$)', re.I)
BAD_ZH = re.compile(r'(位置|地图|示意|平面|区位|交通图|行政区划|卫星|遥感|古籍|站$|车站|地铁|铁路|消歧义|列表|索引|旧地图)')

# 政治敏感词：面向国内用户的站点，涉独/分裂类图像一律剔除
BLOCK = ['台独', '台獨', '台湾独立', '台灣獨立', '独立旗帜', '獨立旗幟', '港独', '港獨',
         '藏独', '藏獨', '疆独', '疆獨', '反分裂', '分裂国家', '分裂國家', '一中一台']


def fname_of(t):
    t = re.sub(r'^(File|文件|Image|圖片):', '', t or '')
    return re.sub(r'\.[a-zA-Z]{2,5}$', '', t)


def lcs_len(a, b):
    if not a or not b:
        return 0
    prev = [0] * (len(b) + 1)
    best = 0
    for i in range(1, len(a) + 1):
        cur = [0] * (len(b) + 1)
        for j in range(1, len(b) + 1):
            if a[i - 1] == b[j - 1]:
                cur[j] = prev[j - 1] + 1
                if cur[j] > best:
                    best = cur[j]
        prev = cur
    return best


def relevance(query, title):
    """标题/文件名与查询词的相关度：完全包含 100+，最长公共子串 ×4"""
    f = fname_of(urllib.parse.unquote(title))
    if not query:
        return 0
    if query in f:
        return 100 + len(query)
    L = lcs_len(query, f)
    return L * 4 if L >= 2 else 0


def is_good(u, title=''):
    """过滤非照片类（地图/标志/车站等）与黑名单命中"""
    if not u:
        return False
    pure = urllib.parse.unquote(u.split('?')[0])
    if pure.lower().endswith(BAD_EXT) or BAD_RE.search(pure):
        return False
    if BAD_ZH.search(urllib.parse.unquote(title or '') + ' ' + pure):
        return False
    return True


def is_blocked(u):
    """政治敏感内容过滤"""
    try:
        f = urllib.parse.unquote(u or '')
    except Exception:
        return True
    return any(b in f for b in BLOCK)


def base_of(u):
    """URL → 规范化文件名（用于同一文件的缩略图变体去重）"""
    b = urllib.parse.unquote((u or '').rstrip('/').split('/')[-1])
    return re.sub(r'^\d+px-', '', b).lower()


# ── 外链图源治理 ──
# 死链域名（2026-11 实测）：
#   *.wikimedia.org  国内网络不可达（thumb/upload 都返回空）
#   *.bcebos.com     百度 CDN 有防盗链，跨站 <img> 403
DEAD_IMG_HOSTS = ('wikimedia.org', 'bcebos.com')
# 360 图搜镜像：支持 /dr/W_H_/ 缩放端点，原图常 1.2MB，缩放后 70KB
SHRINK_HOSTS = ('qhimgs1.com', 'qhimgs2.com', 'qhimgs3.com',
                'qhimgs4.com', 'qhimgs5.com', 'qhimgs6.com')


def img_host(u):
    try:
        return (urllib.parse.urlparse(u).hostname or '').lower()
    except Exception:
        return ''


def is_dead_img(u):
    h = img_host(u)
    return any(h == d or h.endswith('.' + d) for d in DEAD_IMG_HOSTS)


def shrink_img(u, w=720):
    """360 CDN 原图 → 缩放地址；其它域名原样返回

    详情页图集单格在桌面端 ≤340 CSS px，720 足够 2x 屏，
    再大的原图（1280×960，1.2MB）纯属浪费流量。
    """
    h = img_host(u)
    if not any(h.endswith(s) for s in SHRINK_HOSTS):
        return u
    p = urllib.parse.urlparse(u)
    if '/dr/' in p.path:
        return u
    return urllib.parse.urlunparse(
        (p.scheme, p.netloc, '/dr/%d_%d_%s' % (w, w, p.path),
         p.params, p.query, ''))


# ── 图片标题闸门：全项目只有这一份 ──
# 抓图时唯一免费的证据就是 360 图搜返回的图片标题。这套判据以前抄了三份
# （fetch_baike_api.IMG_BAD_HARD / fix_dup_images.BAD_TITLE+PROMO_TITLE /
# fill_gallery_extra.STOCK_SITE），谁都没抄全：
#   · fill_gallery_extra 没有「旅游线路海报」这一档，于是
#     「【新丝路旅行】川西 | 成都-丹巴-四姑娘山-稻城亚丁 深度八日游」这种
#     一张图里塞四个景点、还带旅行社水印的拼图，因为标题里同时含两个景点名，
#     被四姑娘山和稻城亚丁**各收了一张**（同一张图挂两处，2026-12-07 实测）。
#   · fix_dup_images 没有「图库站水印」那一档，各管一段。
# 现在收敛成一份，新增抓图脚本从这里取，不要再抄。
IMG_TITLE_NONPHOTO = re.compile(
    r'地图|位置图|路线图|交通图|线路图|示意图|平面图|政区|行政区|区位图|'
    r'logo|标志|標誌|徽标|徽章|印章|旗帜|国旗|卫星|遥感|二维码|头像|表情|'
    r'壁纸下载|图表|行程单|sign_no_name|\bmap\b|locator|coat of arms|\bseal\b|\bflag\b|\.svg', re.I)
# 旅游线路海报/多图拼贴：一张图里好几个城市或好几个景点，铺到图集里既不是
# 这处景点的实景，也会造成「同一张图挂两处」
IMG_TITLE_PROMO = re.compile(
    r'双飞|跟团|纯玩|二选一|自由行|行程安排|报价|定制游|旅游攻略|门票预订|'
    r'旅行社|旅游网|酒店预订|机票|自驾游|拼图|合集|'
    r'\d+\s*日游|[一二三四五六七八九十]+\s*日游', re.I)
# 图库站的图多半压着一整条水印（「汇图网 www.huitu.com 编号…」）
IMG_TITLE_STOCK = re.compile(
    r'汇图|昵图|千图|摄图|图库网|素材网|全景网|视觉中国|'
    r'dreamstime|shutterstock|istock|depositphotos', re.I)


def img_title_reject(ttl):
    """图片标题 → 拒收原因（空串 = 可用）。只看标题，不判图本身。"""
    t = ttl or ''
    if not t:
        return '没有标题'
    if IMG_TITLE_NONPHOTO.search(t):
        return '非照片（地图/徽标/图表）'
    if IMG_TITLE_PROMO.search(t):
        return '旅游线路海报/拼图'
    if IMG_TITLE_STOCK.search(t):
        return '图库站水印图'
    return ''



# ── 景点键规则：全项目只有这一份 ──
# 同名不同地的景点（西湖在杭州和惠州、白马寺在洛阳和海东、世界之窗在深圳和长沙）
# 是两处不同的地方，维基词条、坐标、全景也各是各的。四套内容库（简介 / 长介绍 /
# 坐标 / 全景）统一按「省|市|名」分键，前端的 pickSpotDesc / pickCoord 也按同一规则查。
#
# 这套规则以前在每个抓取脚本里各抄一份（fetch_descriptions 一份、fetch_long_desc 一份、
# fill_missing_desc 一份…），抄漏的代价很实在：panorama 与 poiid 两份停留在更早的
# 裸名版本、之后再没跟上，于是「惠州西湖」详情页放的是杭州地铁站厅那张全景图。
# 新增内容库从这里取，不要再抄。
def dup_names(spots):
    """{重名的景点名}"""
    c = {}
    for s in spots:
        c[s['name']] = c.get(s['name'], 0) + 1
    return {n for n, k in c.items() if k > 1}


def spot_key(s, dup):
    """景点 → 内容库键：重名用「省|市|名」，唯一用裸名"""
    n = s['name']
    if n in dup:
        return '%s|%s|%s' % (s.get('prov', ''), s.get('city', ''), n)
    return n


def split_key(key):
    """『省|市|名』→ (prov, city, name)；裸名 → ('', '', 名)"""
    p = key.split('|')
    return (p[0], p[1], p[2]) if len(p) == 3 else ('', '', key)


def pick_keyed(db, s, dup):
    """从分键内容库取值：先分城键，**重名景点不许退到裸名**

    裸名键对重名的两处景点必然有一处是错的（历史上就是这么串起来的）。
    所以只有「这个名字全站只有一处」时，退到裸名才安全。
    """
    v = db.get(spot_key(s, dup))
    if v:
        return v
    if s['name'] in dup:
        return None
    return db.get(s['name'])


def save_json(path, obj):
    json.dump(obj, open(path, 'w', encoding='utf-8'), ensure_ascii=False)


def load_json(path, default=None):
    try:
        return json.load(open(path, encoding='utf-8'))
    except Exception:
        return default if default is not None else {}


def search_title(name, city='', prov=''):
    """搜索定位「景点名」对应的维基词条标题。

    为什么需要：冷门景点的中文名常常不是维基词条名
    （「清名桥古运河」的词条叫「清名桥」，「淹城春秋」叫「淹城」），
    直接按原名查词条会 43/60 落空，必须先搜出真实标题。

    判定：标题里必须包含景点名，且长度差 ≤4（避免「XX山」匹配到
    完全不相干的词条）。依次尝试「城市+名」「名+城市」「省+名」「名」。

    返回词条标题，找不到返回 None。
    """
    for q in (city + name, name + city, prov + name, name):
        if not q:
            continue
        u = urllib.parse.urlencode({
            'action': 'query', 'format': 'json', 'generator': 'search',
            'gsrsearch': q, 'gsrlimit': '6', 'gsrnamespace': '0'})
        d = get_json(ZHW + u, retries=2, timeout=15)
        if not d or 'query' not in d:
            continue
        pages = sorted(d['query'].get('pages', {}).values(),
                        key=lambda p: p.get('index', 99))
        for p in pages:
            t = p.get('title', '')
            if t == name or (name in t and len(t) - len(name) <= 4):
                return t
    return None


def is_disambig(text):
    """判断词条正文是否为消歧义页

    消歧义页不能当简介用（曾有 106 条中招），
    需要走 resolve_disambig.py 选正确条目。

    坑：原实现只查开头 40 字里的「可以指」，
    但「南湖公园，可能是指：…」这种带逗号的写法会漏过 →
    消歧义内容直接混进了长介绍。改成全正则匹配。
    """
    if not text:
        return False
    return bool(DISAMBIG_RE.search(text[:60]))


# 消歧义页的多种写法：「可以指」「可能指」「指下列」「消歧义」「是指：」…
# 「可能是：」是同一类（杏花村），但只认带冒号的写法，避免误伤正常叙述。
# 「溪口指的是下列地名：」是漏网的一种：有「指」有「下列」，但中间夹了「的是」，
# 原正则的「指下列」匹配不上，消歧义页就当成简介挂到了宁波溪口头上。
# 「可指：」是短版（云门寺：「云门寺可指：云门山大觉禅寺…」），只认带冒号的写法。
DISAMBIG_RE = re.compile(r'可以指|可指[:：]|可能指|可能是指|可能是[:：]|指下列|指的是下列|消歧义|是指以下|是指[:：]|或指')


# ═══ 同名异地清单页（消歧义的另一种排版）═══
# 「万佛山 (东安)，位于湖南…万佛山 (舒城)，位于安徽…万佛山 (凤冈)…」——
# 整段就是一张同名景点表，正文里没有一个「可以指」，is_disambig 抓不到，
# 于是遂宁灵泉寺的历史沿革变成了鄂州/汕头/柳州五座寺庙的清单，
# 无锡南禅寺的变成了山西五台、福州、西宁七座寺庙的清单。
#
# 判据用结构而不是关键词：同一个名字后面紧跟 ≥2 个**不同**的括号内容。
# 同一处景点用自己的别名括注（「郎木寺（赛赤寺）」重复两次）只有一个取值，不算。
# 括号里是海拔/面积/年份这类带数字的量（「寒葱顶（海拔620米）」）也不算地名，
# 否则一篇正常文章只要反复用括号报高度就会被判成清单页。
_QUAL_UNIT = re.compile(r'[0-9０-９]|海拔|面积|公里|千米|公顷|平方|人口|门票|米|年|月|日|级')


def name_qualifiers(text, name, limit=240):
    """正文前 limit 字里「名字（括注）」的括注集合（去重，剔除数字/量纲类括注）"""
    if not text or not name:
        return set()
    out = set()
    pat = re.compile(re.escape(name) + r'\s*[（(]([^）)]{1,14})[）)]')
    for m in pat.finditer(text[:limit]):
        q = m.group(1).strip()
        if q and not _QUAL_UNIT.search(q):
            out.add(q)
    return out


def is_list_page(text, name):
    """这段正文是不是「同名异地清单页」（各地同名景点的罗列）

    两种排版：
      ① 括号版：「万佛山 (东安)，位于湖南…万佛山 (舒城)…」——同一名字后面跟 ≥2 个
         不同的括号地名（判据见 name_qualifiers）；
      ② 分句版：「西安碑林，位于陕西西安市…。孔庙碑林，位于山东曲阜。…
         武侯祠，位于四川省成都市…」——没有括号，靠反复用「名字，位于<省市县>」
         点名全国各地的同名景点。西安碑林、南阳/成都武侯祠的长介绍都是这一种，
         开头甚至从「其中勉县武侯祠…」断起。判据：名字在正文里出现 ≥4 次、
         跨 ≥4 个省份、带 ≥3 处「位于…省/市/县/区」，三条同时成立才判
         （单提名字多或单提省份多都不够，实测全库只命中这三条清单页，无误伤）。
    """
    if not text or not name:
        return False
    if len(name_qualifiers(text, name)) >= 2:
        return True
    if text.count(name) >= 4:
        provs = {p for p in _PROVINCES if p in text}
        if len(provs) >= 4 and len(_LOC_CLAUSE.findall(text)) >= 3:
            return True
    return False


_PROVINCES = (
    '北京', '天津', '上海', '重庆', '河北', '山西', '辽宁', '吉林', '黑龙江',
    '江苏', '浙江', '安徽', '福建', '江西', '山东', '河南', '湖北', '湖南',
    '广东', '海南', '四川', '贵州', '云南', '陕西', '甘肃', '青海', '内蒙古',
    '广西', '西藏', '宁夏', '新疆', '香港', '澳门', '台湾',
)
_LOC_CLAUSE = re.compile(r'位于[^。；]{1,40}(?:省|市|县|区|自治区)')



def js_export(obj, header):
    return header + json.dumps(obj, ensure_ascii=False, indent=1) + ';\n'
