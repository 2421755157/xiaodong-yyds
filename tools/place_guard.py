#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""景点简介「张冠李戴」检测：这段话讲的真是本市这一处吗？

背景：维基是按标题给首段的，而景点名经常是更大范围里的一个泛名。
「长岛」在山东烟台是渤海海峡的列岛，词条却是纽约的长岛；
「铁塔」在开封是开宝寺塔，词条却是济宁的崇觉寺铁塔；
「天河山」在邢台是太行山里的景区，词条却成了加拿大一位政治人物。
这种错位在页面上表现为「河北邢台的景点，简介在讲加拿大政客」，
比没有简介更糟——宁可回退手写的一句话，也不要把外地那段挂上来。

判定顺序（每条都朝「宁可漏判，不可误判」写，因为误杀会白丢一条好简介）：
  1) 全文出现本市名或本省简称 → 直接放行。
     边境景点写「与俄罗斯隔江相望」、澳门景点写「葡萄牙语」都属正常表述，
     不能因为看见国名就判错。
  2) 首句（前 80 字）出现「别的省 + 省/市/自治区」或直辖市名 → 判错位。
     「别的省」必须带行政区划后缀才算，否则「什刹海南岸」会被当成海南。
  3) 首句出现境外国名，且它处在「定位」语境里（前面有位于/隶属/是…，
     或者紧跟州/省/市/建筑/法人/政治人物这类名词）→ 判错位。
     只写「尼泊尔称萨加玛塔峰」「在朝鲜半岛称白头山」这类命名说明不算，
     否则珠峰、长白山这些正经词条会被误杀。

用法：
    from place_guard import mismatch
    mismatch(text, city, prov)   # 返回原因字符串；None 表示通过
"""
import os
import re

from common import DATA, load_json, is_disambig, is_list_page   # 消歧义/清单页判定只此一份，别在两处各写一套正则

# 省级名（去掉「省/市/自治区/特别行政区」后缀后的写法）
PROV_SUFFIX = re.compile(r'(省|市|自治区|特别行政区|壮族|回族|维吾尔|自治州)+$')

PROVINCE_NAMES = (
    '河北', '山西', '辽宁', '吉林', '黑龙江', '江苏', '浙江', '安徽', '福建',
    '江西', '山东', '河南', '湖北', '湖南', '广东', '海南', '四川', '贵州',
    '云南', '陕西', '甘肃', '青海', '台湾', '内蒙古', '广西', '西藏', '宁夏',
    '新疆',
)
# 直辖市/特别行政区：本身是省级，出现时通常不带「市」字（「北京紫禁城」）
MUNICIPALITIES = ('北京', '天津', '上海', '重庆', '香港', '澳门')

# 「别的省」必须带上行政区划后缀才算，否则「什刹海南岸」会被当成海南、
# 「长白山北坡」会被当成山北。
# 自治区全称中间还夹着民族名：「广西壮族自治区」「宁夏回族自治区」
# 「新疆维吾尔自治区」。漏了这一段，整条规则对三个自治区完全失效 ——
# 上饶的「灵山」就因为正文写「广西壮族自治区钦州市辖县」而混进了简介库。
_RIVAL_PROV = re.compile(
    '(' + '|'.join(PROVINCE_NAMES) + r')(?:壮族|回族|维吾尔|藏族|蒙古|傣族|彝族|'
    r'苗族|侗族|布依族|哈尼族|土家族|白族)*(?:省|市|自治区|特别行政区)')
_RIVAL_MUNI = re.compile('|'.join(MUNICIPALITIES))
# 台湾地区的直辖市名与「中华民国 / 日治时期」：只在「全文找不到本地证据」时判。
_RIVAL_TW = re.compile(
    r'中华民国|台北市|新北市|桃园市|台中市|台南市|高雄市|基隆市|新竹市|嘉义市|日治时期')

# 境外国名。后面紧跟「族/人/语/半岛/海/江/河/湖/山/边界」时是民族、语言、
# 地理接壤表述，不算讲境外。
# 早先这里还排除了「军」，于是「19xx 年间在加拿大军队服预备役」被判成正常表述，
# 邢台「天河山」的正文就这么挂上了一个加拿大政治人物（全篇讲高盛、卡尼、
# 曼尼托巴大学，一个字没提太行山）。军队是机构、不是地理接壤，不能排除。
FOREIGN_WORDS = (
    '美国', '加拿大', '墨西哥', '巴西', '阿根廷', '智利', '英国', '法国',
    '德国', '意大利', '西班牙', '葡萄牙', '荷兰', '比利时', '瑞士', '奥地利',
    '希腊', '波兰', '瑞典', '挪威', '芬兰', '丹麦', '爱尔兰', '俄罗斯',
    '乌克兰', '白俄罗斯', '日本', '韩国', '朝鲜', '泰国', '越南', '柬埔寨',
    '老挝', '缅甸', '马来西亚', '新加坡', '印度尼西亚', '菲律宾', '印度',
    '巴基斯坦', '尼泊尔', '斯里兰卡', '伊朗', '伊拉克', '土耳其', '以色列',
    '埃及', '南非', '肯尼亚', '澳大利亚', '新西兰', '南极洲', '格陵兰',
    '哈萨克斯坦', '乌兹别克斯坦', '蒙古国',
)
_FOREIGN = re.compile(
    '(' + '|'.join(FOREIGN_WORDS) + ')'
    r'(?!族|人|语|半岛|海|江|河|湖|山|边界|边境|使馆|联邦|籍)')

# 「定位」语境：国名前面这几个词说明它是在交代地理位置，
# 而不是在讲命名来源（「尼泊尔称萨加玛塔峰」）。
_LOCATOR = re.compile(r'(位于|地处|隶属|属于|坐落|座落|是|在|来自)[^，。；]{0,12}$')
# 国名后面直接跟这些词，同样说明是地点/机构，不是命名说明。
_FOREIGN_NOUN = re.compile(
    r'^(州|省|市|国|岛|地区|东部|西部|南部|北部|中部|建筑|法人|公司|集团|'
    r'政治人物|城市|大学|政府|球队|电影|作品|军队|政府)')

HEAD_LEN = 80

# 「拿本地做对照」的语境：新疆昌吉的「天池」那条长介绍整篇在讲长白山的
# 火山口湖，唯一的「新疆」出现在「水面高度及面积都要远远超过新疆的天山天池」
# —— 本地只是被拿来比大小。旧判据把任意一次出现都当本地证据，于是这条
# 正文满分通过闸门，用户点开天池看到的却是长白山。含比较词的这 16 个字
# 之内出现的本地地名不算证据；只要有一处不在比较句里，就仍算真证据。
_CMP_BEFORE = re.compile(
    r'(超过|仅次于|次于|大于|小于|多于|少于|远胜|优于|不亚于|堪比|'
    r'相比|相较|不同于|区别于|远远|'
    # 「比…更大」：必须真的带比较形容词，否则「比干庙」「比利时」这类专名
    # 里的「比」会把整句误判成比较句
    r'比[^，。；]{0,12}(更|还|要|大|小|高|低|多|少|长|短|宽|窄|深|浅|远|近|强|弱)'
    # 「比北戴河更幽静」：地名紧跟在「比」后面，比较词在其后
    r'|比$)')


def prov_base(prov):
    """『山西省』→『山西』；『内蒙古自治区』→『内蒙古』"""
    return PROV_SUFFIX.sub('', (prov or '').strip())


# 省名被更大的非本地地名「吃掉」：「爱琴海南部」里的「海南」是爱琴海 + 南部，
# 不是海南省。希腊圣托里尼火山口的正文就靠这两个字冒充海口火山口的本地证据，
# 让整篇境外词条在 own_region 处直接放行。命中 token 时先看它前面的两字。
_FOREIGN_TOKEN_OVERLAP = {'海南': ('爱琴',)}


def _token_spans(text, token):
    """token 在正文里的真实出现（排除被「爱琴海南部」这种跨词切开来的假命中）"""
    for m in re.finditer(re.escape(token), text or ''):
        before = (text or '')[max(0, m.start() - 2):m.start()]
        if before in _FOREIGN_TOKEN_OVERLAP.get(token, ()):
            continue
        yield m


def comparison_only(text, token):
    """token 的每一次出现都在比较句里 → 它不是本地证据

    只看**同一小句**内、紧挨着的 14 个字：比较词必须和地名在同一个分句里，
    中间不能隔标点。否则「远大于此数），是甘南地区的政教中心」这种也会被
    当成「把甘南拿来比大小」。
    """
    if not token:
        return False
    seen = False
    for m in _token_spans(text, token):
        seen = True
        clause = re.split(r'[，。；、）」』】\n]', text[max(0, m.start() - 14):m.start()])[-1]
        if not _CMP_BEFORE.search(clause):
            return False
    return seen


def _own_region(text, city, prov):
    """全文里能不能找到本地证据（本市名或本省简称，且不是只被拿来比较）"""
    if city and any(True for _ in _token_spans(text, city)) and not comparison_only(text, city):
        return True
    pb = prov_base(prov)
    return bool(pb and any(True for _ in _token_spans(text, pb)) and not comparison_only(text, pb))


def own_region(text, city, prov):
    """同上，公开名字：抓取管线、清洗工具、巡检三处都要用它判「本地证据」"""
    return _own_region(text, city, prov)


def mismatch(text, city, prov):
    """返回错位原因；None 表示这段话没有明显地域冲突。"""
    if not text:
        return None
    if _own_region(text, city, prov):
        return None

    head = text[:HEAD_LEN]
    pb = prov_base(prov)

    for m in _RIVAL_PROV.finditer(head):
        if m.group(1) != pb:
            return '首句讲的是%s的事，全文未提%s' % (m.group(1), city or prov)

    for m in _RIVAL_MUNI.finditer(head):
        if m.group(0) not in (pb, city):
            return '首句讲的是%s的事，全文未提%s' % (m.group(0), city or prov)

    # 台湾地区的「中华民国 / 日治时期 / 台北市…」：和国名同一档，只在全文找不到
    # 本地证据时才判。永州「阳明山」配到台北的阳明山国家公园 —— 正文写
    # 「阳明山国家公园是中华民国设置的国家公园」「位于台北都会区近郊」，
    # 一个字没提湖南/永州；老规则只认「台湾省」这种带后缀的写法，整段照单全收。
    m = _RIVAL_TW.search(head)
    if m:
        return '首句讲的是台湾的事（%s），全文未提%s' % (m.group(0), city or prov)

    for m in _FOREIGN.finditer(head):
        word, start, end = m.group(1), m.start(), m.end()
        # 开头就是国名（「朝鲜民主主义人民共和国的自然公园，…」）
        if start == 0:
            return '首句讲的是境外（%s），全文未提%s' % (word, city or prov)
        if _FOREIGN_NOUN.match(head[end:]):
            return '首句讲的是境外（%s），全文未提%s' % (word, city or prov)
        if _LOCATOR.search(head[:start]):
            return '首句讲的是境外（%s），全文未提%s' % (word, city or prov)
    return None


# ═══ 同名车站 / 轨道线路 ═══
# 景点名常被地铁站、火车站顺手借用：「长影世纪城站」「野象谷站」「牛背梁站」
# 「中华巴洛克街区站」「北山公园站」「大王山（云巴）」。这类词条正文里
# 省市名一个不缺，地域闸门据此放行，于是景区详情页的「历史沿革」成了
# 站台规模、到发线数量、换乘线路走向 —— 比没有正文更糟，因为它看上去很像真的。
# 判据只看正文开头，避免误杀「景区距高铁站 5 公里」这种正经写法：
#   1) 开头 16 字内以「……站」+ 是/位于/， 起句；
#   2) 开头 48 字内同时出现轨道类词（地铁/港铁/轨道交通…）与线路类词（车站/线路/号线）。
_STATION_HEAD = re.compile(
    r'^(?:本站|该站|车站|线路)|^[^。！？]{0,16}?(?<!电)站(?:是|位于|，|,|、|（|\()')
_RAIL_HINT = re.compile(r'(港铁|地铁|轨道交通|城际铁路|铁路线路|捷运|轻轨|\d+号线)')
_RAIL_LINE = re.compile(r'(车站|站台|站房|线路)')
_RAIL_HEAD_LEN = 48


def rail_subject(text):
    """正文讲的是车站或轨道线路吗？返回原因；None 表示不像。"""
    if not text:
        return None
    if _STATION_HEAD.match(text[:60]):
        return '车站词条（讲的是同名的地铁/火车站）'
    head = text[:_RAIL_HEAD_LEN]
    if _RAIL_HINT.search(head) and _RAIL_LINE.search(head):
        return '轨道线路词条（讲的是同名的地铁/铁路线）'
    return None


# ═══ 全文讲的其实是境外的同名事物（人工复核信号）═══
# mismatch() 只看首句 80 字，判据是「位于/是 + 国名」这类定位句式。长介绍偏偏
# 不这么写：纽约长岛的开篇是「从地质学的角度看，长岛是两条冰川堆积物」，
# 美国大峡谷的开篇是「1979 年大峡谷被列入世界遗产」，抚州「梦湖」直接配上了
# 月球上的月海（Lacus Somniorum），常德「诗墙」配的是荷兰莱顿的诗墙，
# 西藏「鲁朗」配的是法国杜省的同名市镇（Roulans）。这些正文一个字都不提本地，
# 却也一个字不落地绕过了首句闸门 —— 详情页于是挂上一段异国史。
#
# 为什么不直接当闸门判死：合法的边境/涉外写法满地都是，而它们同样不提省名
# （「图们江：上游是中华人民共和国与朝鲜的界河」「赤嵌楼前身为荷兰殖民时期
# 兴建的普罗民遮城」「瑞穗牧场引入荷兰种乳牛」）。按「不提本省市 + 出现国名」
# 一刀切，1428 条里要误杀 25 条正经正文 —— 比对错更糟。
# 所以这里只产出**候选**（返回可疑原因），由 data/long_subject_judge.json
# 逐条裁定（keep / refetch / drop）；巡检第 40 项规定「每个候选都必须有裁定」，
# 新抓进来的条文一旦落进候选集又没裁定，巡检就红 —— 既不会误杀，也不会漏网。
# 信号只取三个高置信维度：
#   1) 天体（月海/月面坐标/陨石坑…）—— 景区不可能在月面上；
#   2) 开头 200 字里出现境外国名（大峡谷、腾格里、康定都在这个窗口内）；
#   3) 只属于境外的地名（伦敦/莱顿/杜省/科罗拉多/美洲…）—— 有些词条整篇
#      不说国名，只说城市（「1851 年在伦敦举行」）。
FOREIGN_HEAD_LEN = 200
_ASTRONOMY = re.compile(r'月海|月面坐标|月球正面|陨石坑|月溪')
_FOREIGN_PLACES = (
    '伦敦', '巴黎', '纽约', '华盛顿', '洛杉矶', '旧金山', '芝加哥', '波士顿',
    '西雅图', '拉斯维加斯', '东京', '大阪', '京都', '首尔', '莫斯科', '圣彼得堡',
    '柏林', '罗马', '威尼斯', '佛罗伦萨', '雅典', '马德里', '巴塞罗那', '里斯本',
    '阿姆斯特丹', '布鲁塞尔', '维也纳', '苏黎世', '日内瓦', '慕尼黑', '法兰克福',
    '斯德哥尔摩', '哥本哈根', '奥斯陆', '赫尔辛基', '华沙', '布拉格', '布达佩斯',
    '基辅', '悉尼', '墨尔本', '温哥华', '多伦多', '开罗', '迪拜', '新德里',
    '孟买', '曼谷', '河内', '吉隆坡', '雅加达', '马尼拉', '莱顿', '贝桑松',
    '杜省', '科罗拉多', '威斯康星', '加利福尼亚', '佛罗里达', '德克萨斯',
    '曼哈顿', '夏威夷', '阿拉斯加', '美洲', '阿尔卑斯', '泰晤士', '多瑙河',
    '莱茵河', '地中海', '尼罗河', '富士山', '好莱坞', '华尔街',
)
_FOREIGN_PLACE = re.compile('(' + '|'.join(_FOREIGN_PLACES) + ')')


def foreign_signal(text, places):
    """正文像不像在讲境外/天体的同名事物？返回可疑原因；None 表示没有信号。

    这是**复核信号**，不是判决：调用方（audit_long_subject.py 与巡检第 40 项）
    拿到原因后必须去 data/long_subject_judge.json 找对应裁定。

    places  该名字对应的 [(prov, city), ...]（与 long_reject 一致：
            重名景点只要有一处对得上就没有信号）
    """
    if not text or not places:
        return None
    if any(_own_region(text, c, p) for p, c in places):
        return None
    head = text[:FOREIGN_HEAD_LEN]
    m = _ASTRONOMY.search(head)
    if m:
        return '像天体的同名对象（%s），全文未提本地' % m.group(0)
    m = _FOREIGN.search(head)
    if m:
        return '像境外的同名事物（%s），全文未提本地' % m.group(1)
    m = _FOREIGN_PLACE.search(head)
    if m:
        return '像境外的同名地名（%s），全文未提本地' % m.group(1)
    return None


# ═══ 首句就把地点定在另一座城市 ═══
# 「距离南京市中心约20公里，距离马鞍山市约30公里」——辽宁铁岭的「莲花湖」
# 挂上了南京石闸湖的湖史；「深圳市南山公园位于深圳市南山区」——西宁的
# 「南山公园」整篇讲的是深圳那座。
# 只看**首句**：正文后段出现别的城市太常见（门票由北京市旅游局批、
# 山系从湖南延伸过来），按全文判会误杀一大片。而且必须「全文找不到本市/本省」，
# 两个条件同时成立才判 —— 缺一条都容易冤枉人。
_CITY_NAMES = None


def city_names():
    """地级市名表（data/regions_uniq.json，惰性加载并缓存）"""
    global _CITY_NAMES
    if _CITY_NAMES is None:
        names = set()
        try:
            for r in load_json(os.path.join(DATA, 'regions_uniq.json'), []):
                if r.get('level') == 'city' and r.get('name'):
                    names.add(r['name'])
        except Exception:
            names = set()
        _CITY_NAMES = names
    return _CITY_NAMES


def rival_admin(text, city, prov):
    """首句把地点定在别的城市？返回原因；None 表示没有明显冲突。"""
    if not text or _own_region(text, city, prov):
        return None
    first = re.split(r'[。！？\n]', text, 1)[0]
    for name in city_names():
        if name in (city, prov_base(prov)) or name not in first:
            continue
        m = re.search(re.escape(name) + r'(?:市|县|区)', first)
        if m:
            return '首句把地点定在%s，全文未提%s' % (m.group(0), city or prov)


# ═══ 同省不同市：省名对得上，市名从头到尾没有 ═══
# rival_admin 只在「全文找不到任何本地证据」时才看首句，可文中只要出现一次省名
# （「四川省乐山市」）own_region 就为真，整个函数直接跳过。南充「凌云山」拿到的
# 词条开篇是「四川省乐山市的一个山坡」；贵港「龙潭」拿到的是「广西壮族自治区
# 桂林市阳朔县…聚龙潭」。省名对得上、市名一字没有，游客读到的是同省另一市的沿革。
# 判据只认首句里的「位于 / 是 / 地处 + 另一市 + 市/州」定义句，且全文未提本市；
# 「距柳州市区 134 公里」「上游流经上饶市」这类路程/流域叙述不算。
# （本函数不看 own_region —— 这是它与 rival_admin 的唯一区别。）
def rival_city_def(text, city, prov):
    """首句把地点定在同省另一座地级市、而全文一次没提本市？返回原因或 None。"""
    if not text or not city or city in text:
        return None
    first = text.split('。')[0]
    for name in city_names():
        if name in (city, prov_base(prov)):
            continue
        m = re.search(re.escape(name) + r'(?:市|地区|自治州)', first)
        if not m:
            continue
        before = first[:m.start()]
        if re.search(r'距[^，。]{0,6}$', before):
            continue
        clause = re.split(r'[，,；;：:]', before)[-1]
        if re.search(r'(?:位于|地处|坐落于|座落于|是|属|隶属|在)', clause):
            return '首句把地点定在%s，全文未提%s' % (m.group(0), city)
    return None


# ═══ 图片标题里的「别处」 ═══
# 主图只有一个来源线索：词条标题（「自贡恐龙博物馆」「Wuwei_Wenmiao_2013…」）。
# 标题里出现别省/别市的地名，基本就是抓了同名异地那一处 —— 照片不 404、卡片上
# 看着也像样，只有把地名读进去才发现是别处。父类场景见 check_integrity 第 27 项。
# 判据一律朝「宁可漏判，不可误判」写（误判的代价是白丢一张好图，漏判的代价是
# 卡片上挂着别的城市的地标，后者更糟，但误判会让批量升级整批空转）：
#   · 地名是景点名的一部分 → 跳过（「马鞍山·濮塘」里的「鞍山」）；
#   · 地名是本市名的一部分 → 跳过（马鞍山的「鞍山」）；
#   · 同省的城市 → 跳过（同省错配的照片看着仍像本地，只能靠人工清单管）。
# 标题虽提别处、照片确实是本地的，进 data/img_subject_ok.json 销账。
_REGIONS = None


def _region_tables():
    """(省级名按长度降序, 城市名→省) 惰性加载并缓存"""
    global _REGIONS
    if _REGIONS is None:
        provs, c2p = set(), {}
        try:
            for r in load_json(os.path.join(DATA, 'regions_uniq.json'), []):
                if not r.get('name'):
                    continue
                if r.get('level') == 'prov':
                    provs.add(r['name'])
                elif r.get('level') == 'city':
                    c2p[r['name']] = r.get('prov')
        except Exception:
            provs, c2p = set(), {}
        _REGIONS = (sorted(provs, key=len, reverse=True), c2p)
    return _REGIONS


def title_conflict(title, name, city, prov):
    """这张图的标题讲的是不是别处？返回命中的地名列表，空列表表示没有冲突。"""
    if not title:
        return []
    provs, c2p = _region_tables()
    hit = []
    for p in provs:
        if p == prov or p in name or p[:-1] in name:
            continue
        if p in title:
            hit.append(p)
    for c, cp in c2p.items():
        if c == city or c in name or (city and c in city) or cp == prov:
            continue
        if c in title:
            hit.append(c)
    return hit


# ═══ 长介绍（详情页正文）═══
# 短简介一直有上面这道闸门，长介绍却长期没人管：fetch_long_desc 只判消歧义，
# 抓回来直接入库。于是「山东青岛的金沙滩」配上了山西朔州金沙滩镇的镇史，
# 「浙江嘉兴的南湖」配上了唐山南湖公园的采煤沉陷区修复史，
# 「广西梧州的中山公园」配上了北京中山公园。详情页一整块「历史沿革」
# 都在讲别的城市，比没有长介绍糟得多 —— 但它不会触发任何报错，只能靠扫。
#
# 不放在 mismatch 里判的理由：长文会顺带提到很多外地地名（景区门票由北京市
# 旅游局批、山系从湖南延伸过来、街区里有「香港街」），一律按 mismatch 判会
# 误杀一大片。所以单独一层，另外配 data/long_ok.json 人工白名单。

# 站点/列表模板页：抓下来的是「百度百科是一部内容开放…」这类站点自述，
# 或者「本表收录世界各国的总统府」这类索引页，整段不含任何景点信息。
TEMPLATE_RE = re.compile(
    r'百度百科是一部内容开放|维基百科，自由的百科全书|本条目列出|本表收录|本列表列出')


# ═══ 短简介：这段首段讲的是这处景点吗 ═══
# mismatch 只管「地域对不对」，可它放过的正文里还有两类根本不是这处景点的：
#   1) 站点自述模板（「百度百科是一部内容开放…」）—— 整段没有一个字的景点信息
#   2) 名字撞车的别类事物：
#        物种  「鸽子窝（学名：Sorghum bicolor）是禾本科高粱属中国高粱的变种」
#        作品  「《月河》，1961 年…的歌曲」
#      它们的地域校验是「真空通过」——正文压根没提地名，所以 mismatch 判不出来。
#      外地那一处同理：「灵山」的正文写「广西壮族自治区钦州市辖县」，
#      吃的是 _RIVAL_PROV 的民族名补丁（见上）。
#
# 判定顺序仍然朝「宁可漏判，不可误判」写：演出的《印象·刘三姐》《封禅大典》、
# 碑刻《西狭颂》都是本地这一处，靠「作品词 + 地名印证」区分；「距某市 120 公里」
# 这种拿邻市做参照的正常写法也不判 —— 试过「首句出现别的地级市」这条，
# 一次误杀 90 多条（清东陵、山海关、峨眉山全中），收益只有 4 条，不划算。

# 作品类：首句出现这些词就说明词条讲的是同名作品。
# 不看有没有书名号 —— 「智取威虎山是中国…的一个京剧剧目」就没带书名号。
# 首句限定 40 字：正文后段提「电影在此取景」是正常的景点介绍，不能误杀。
WORK_WORDS = ('图书', '电视剧', '电影', '歌曲', '评书', '小说', '专辑', '游戏',
              '漫画', '动画', '纪录片', '话剧', '京剧', '歌剧', '舞剧', '音乐剧',
              '诗歌', '绝句', '期刊', '苑刊', '杂志', '剧目', '执导', '主演',
              '出版的')
# 物种词条：正文开头给学名，讲的必然是动植物，不是景点。
# （不能按「括号里是拉丁字母」判：朝天门（chao tian men）、竹泉村（zhu quan cun）
#  这种拼音标注、方特（fantawild adventure）这种英文名，都是本地的正经词条。）
_SPECIES = re.compile(r'[（(]\s*学名')


# 行政区划定义的句式：「X镇，是中华人民共和国…下辖的一个乡镇级行政单位」
# 「X区是…所辖的一个市辖区」。景点名常常同时是个乡镇/街道/县的名字，
# 维基对这些名字只有行政区词条，按名字命中后卡面上就写成了志书条目。
# 只认「首句在下定义」，正文中段讲行政沿革（1990 年撤乡设镇）是正常内容。
_ADMIN_DEF = re.compile(
    r'(?:下辖的一个?(?:乡镇级行政单位|行政建制镇|类似乡级单位|街道办事处|民族乡|街道|镇|乡|县|区|市辖区|县级行政区)'
    r'|所辖的一个?(?:市辖区|县级市|县|区)'
    r'|下辖的街道办事处'
    # 「神农架林区是…省直辖县级行政区」既不是「下辖的一个」，也不带镇/县后缀；
    # 行政区词条写完 "省直辖县级行政区" 就完了，补这一支，admin_subject 才能把
    # 主语切成「神农架林区」，让 desc_ok 的「层级对得上」判断把它拦下。
    r'|(?:省直辖)?县级行政区)')
# 地名后面的行政区后缀（「社里乡」→ 社里、「鲅鱼圈区」→ 鲅鱼圈）
_ADMIN_SUFFIX = re.compile(r'(?:蒙古族乡|民族乡|街道办事处|街道|镇|乡|区|县|市|苏木|林场)$')

# 村级名录：词条把「下辖 20 个行政村：关村、壶口村、小罗村…」整段搬了过来。
# 详情页的「历史沿革」读成村民小组名单，对游客零价值。
_VILLAGE_SIG = re.compile(r'下辖|村级行政区划单位')
_VILLAGE_STOP = re.compile(r'是|位于|隶属|也称|俗称|简称|包括|古称|又称')


def village_list(text):
    """这段是不是一份村级行政区划名录（而不是讲这处地方的正文）？"""
    head = (text or '')[:140]
    if not head:
        return False
    if '【行政区划】' in head[:20]:
        return True
    if _VILLAGE_SIG.search(head) and (head.count('村') + head.count('社区')) >= 3:
        return True
    seg = head.split('。')[0]
    # 一整句都在列村名：顿号 ≥4、村/社区 ≥5，而且没有「是/位于/也称/包括」这类
    # 叙述动词。少了最后这条，「曾厝垵社区，俗称曾里、曾家沃…」这种正经首段会被误杀。
    return (seg.count('、') >= 4 and (seg.count('村') + seg.count('社区')) >= 5
            and not _VILLAGE_STOP.search(head[:30]))


def strip_admin(token):
    """「绵山镇」→ 绵山；「鲅鱼圈区」→ 鲅鱼圈。不是行政区写法就原样返回。"""
    return _ADMIN_SUFFIX.sub('', token or '')


def admin_subject(text):
    """首句是不是在给一个行政区划下定义？是则返回定义里的地名（**含后缀**）。

    返回 None 表示不是。返回带后缀的写法是刻意的：调用方要判「层级对不对得上」
    （山体景点配了个「街道」的词条就是错配），去掉后缀就判不了了。
    只需要地名本身时用 strip_admin()。
    """
    head = (text or '')[:60]
    if not _ADMIN_DEF.search(head):
        return None
    # 先去掉拼音夹注（「鲅（bà）鱼圈区」），再切出定义句的主语：
    # 主语止于第一个逗号/句号，也止于「是/为/系」——「千山区是…」没逗号。
    token = re.sub(r'[（(][^）)]*[）)]', '', head)
    token = re.split(r'[，,。；;]|是|为|系', token)[0].strip()
    return token or None


# ═══ 索引页 / 集合条目 ═══
# 通名景点常碰到「集合条目」：维基不是讲某一处，而是把各地同名事物列出来 ——
# 「以下列出了不同的国家体育场，即是由国家或政府机构设置与经营的体育场馆：
# 加济体育场…国家体育场(北京市)…」。「鸟巢水立方」按词条名「国家体育场」抓到的
# 就是这张表。关键词判据（可以指/可能指）抓不到，清单页判据要名字重复出现也抓不到，
# 只看开头是不是这句索引套话。
_INDEX_HEAD = re.compile(r'^\s*(?:以下|下列)\s*(?:列出|为|是|列有|介绍)')


def long_block_reason(long_block, key):
    """查 data/long_block.json 的人工拉黑理由；没有则 None。

    键允许两种写法：
      · 裸名（「牌坊街」「莲花山」）→ 该名字的所有实例都不抓长介绍；
      · 完整键「省|市|名」→ 只拉黑这一处。重名景点里常只有一处命中错词条：
        台南「孔庙」在维基只有通名总述（各地孔庙的沿革），而曲阜「孔庙」配同一
        词条本来就是讲曲阜的 —— 按裸名拉黑会连带把曲阜那条也判成「拉了还在」。
        tools/fix_wrong_subject.py 写账本时用的就是完整键，以前管线只按裸名查，
        这类记录等于没记（管线下一轮照样抓回来）。
    """
    if not long_block:
        return None
    if key in long_block:
        return long_block[key]
    if '|' in key:
        return long_block.get(key.split('|')[-1])
    return None


def index_page(text):
    """正文是不是「以下列出…」这种索引/集合条目？"""
    return bool(_INDEX_HEAD.match(text or ''))


# ═══ 概念 / 门类 / 多地总述词条 ═══
# 景点名本身是通名或概念时，词条标题对得上、地域闸门也查不出毛病，正文讲的
# 却是概念/门类或各地同名事物的总述，而不是这一处。2026-12-25 全库排查出来的：
#   北回归线（贵港）   ← 天文概念「北回归线，是太阳…离赤道最远的位置点」
#   唐卡艺术（黄南）   ← 绘画门类「唐卡是藏族文化中一种…绘画艺术形式」
#   魔鬼城（哈密）     ← 地貌通论「雅丹地貌，即风蚀脊，是一种典型的风蚀地貌」
#   世界魔鬼城         ← 「…较著名的有世界魔鬼城景区、奇台魔鬼城、克孜尔魔鬼城…」
#   迪士尼乐园（上海） ← 「是指迪士尼公司旗下主题乐园的总称…全世界开设有6个」
#   炎帝陵 / 黄帝陵   ← 「现在中国境内有多处炎帝陵，分别是炎陵炎帝陵、宝鸡炎帝陵…」
# 判据只认结构、不认具体地名（照抄地名只会把下一处同名景点又放进来）：
#   a) 「有多处/有多座/开设有 N 个 + 景点名」「较著名的有 … X、… X」→ 多地总述；
#   b) 「总称/统称/泛指/通称」+「旗下/全世界/全球/世界各地」→ 品类总称；
#   c) 「基名（去掉 艺术/景区 这类通名后缀）+ 是…一种艺术形式/地貌类型/自然现象」
#      → 概念词条（唐卡艺术 ← 唐卡）；
#   d) 天文/地理概念词（太阳直射/黄赤交角/北回归线…）且没有一处景区用词 → 概念词条；
#   e) 开头在给某种地貌/门类下定义、全段一次没提景点名 → 讲的不是这一处（魔鬼城）。
# 全库扫描（1836 条简介 + 1472 条长介绍）只命中上述 8 处、零误杀：
#   · 外八庙「承德…八座藏传佛教寺庙的总称」句中有本地名，不触发 b；
#   · 山陕会馆「…会馆统称」没有全球/旗下字样，不触发 b；
#   · 安岳石刻、须弥山石窟这类「本地景区对多处构成的统称」讲的是本地实体，
#     开头有景点名/景区用词，不触发 a/e。
_CONCEPT_SUFFIX = ('艺术', '文化', '景区', '风景区', '旅游区', '公园', '古镇', '古城',
                   '村', '镇', '沟', '谷', '岛', '湖', '山', '河', '瀑布', '峡谷',
                   '草原', '沙漠', '湿地', '溶洞', '寺', '庙', '塔', '桥', '街', '路')
_ASTRO_CONCEPT = re.compile(r'(太阳直射|赤道|黄赤交角|南北回归线|南回归线|北纬\s*23|地球自转|纬度线|北半球)')
_SITE_WORD = re.compile(r'(景区|风景区|旅游区|公园|位于|地处|坐落|占地面积|游客|开放|门票|景点|标志塔|纪念)')
_GEOTYPE_DEF = re.compile(
    r'^[^，。]{2,8}(?:，即[^，。]{1,10})?，(?:是|为|指)[^。]{0,30}(?:地貌|艺术形式|景观类型|自然现象)')


def concept_subject(text, name):
    """正文讲的是概念/门类/各地同名事物的总述，而不是这一处景点？返回原因或 None。"""
    if not text or not name:
        return None
    head = text[:200]
    if len(name) >= 2:
        if re.search(r'(?:有多处|有多座|开设有\s*\d+\s*个|共有\s*\d+\s*[处座个])\s*' + re.escape(name), head):
            return '同名多地总述（%s 分布在多处的总述，不是这一处）' % name
        for m in re.finditer(r'(?:较为著名|较著名|最著名|著名)的有', text[:240]):
            seg = text[m.end():m.end() + 100]
            tail = name[-3:] if len(name) >= 4 else name
            if '、' in seg and (seg.count(name) >= 2 or (seg.count(name) >= 1 and seg.count(tail) >= 3)):
                return '同名多地总述（罗列各地同名景点）'
        if (re.search(r'(?:总称|统称|泛指|通称)', head[:120])
                and re.search(r'(?:旗下|全世界|全球|世界各地)', head)):
            return '同名品类总称（全球多处，不是这一处）'
    for suf in _CONCEPT_SUFFIX:
        if name.endswith(suf) and len(name) - len(suf) >= 2:
            base = name[:-len(suf)]
            if re.search(re.escape(base)
                         + r'(?:（[^）]*）|\([^)]*\))?(?:是|为|系|指)[^。]{0,45}'
                           r'(?:一种[^。]{0,12})?(?:艺术形式|绘画艺术|传统技艺|地貌类型|自然现象|地理概念)',
                         text[:170]):
                return '概念/门类词条（讲的是%s，不是这处景点）' % base
    if _ASTRO_CONCEPT.search(text[:160]) and not _SITE_WORD.search(text[:160]):
        return '天文/地理概念词条（讲的是概念本身）'
    if name not in text[:240] and _GEOTYPE_DEF.search(text[:80]):
        return '概念/门类词条（全段未提景点名）'
    return None


def desc_reject(text, city, prov, name=None, alias=False):
    """短简介能不能挂到这处景点上。返回原因；None 表示可用。

    text  简介正文（已清洗）
    city  景点所在市
    prov  景点所在省
    name  景点名。给了才判得了「同名异地清单页」——判据是名字后面跟的括号地名，
          不知道名字就无从下手；老的调用点不传也不影响其余几道闸。
    alias 这条正文来自人工核定的别名词条（data/spot_alias.json，词条标题与景点名
          本就不同）。「开头提到电影/游戏就当成同名作品」只对按景点名搜出来的词条
          成立——「长影世纪城」按名搜到电影词条该拒，但它的正式词条
          「长春市长影世纪城」正文里写「世界级电影主题娱乐园」是正经介绍，不能再拒。
    """
    if not text:
        return '空正文'
    head = text[:HEAD_LEN]
    if TEMPLATE_RE.search(text[:200]):
        return '站点自述 / 索引页模板文字'
    if is_disambig(text):
        return '消歧义页'
    if index_page(text):
        return '索引/集合条目（罗列各地同名事物，不是这一处）'
    if is_list_page(text, name):
        return '同名异地清单页（各地同名景点罗列）'
    concept = concept_subject(text, name)
    if concept:
        return concept
    if _SPECIES.search(head):
        return '物种词条（学名开头），讲的是动植物'
    work = None if alias else next((w for w in WORK_WORDS if w in head[:40]), None)
    if work:
        return '同名作品词条（%s）' % work
    rail = rail_subject(text)
    if rail:
        return rail
    return mismatch(text, city, prov)


def long_reject(text, places, ok=False, blocked=False, name=None, long_block=None):
    """长介绍能不能挂到这个景点上。返回原因；None 表示可用。

    text       长介绍正文
    places     该名字对应的 [(prov, city), ...]。重名景点（西湖 / 南湖 / 丹霞山）
               只要有一处对得上就算可用，所以是「全部都错位」才判死。
    ok         人工核验过的白名单条目（data/long_ok.json）
    blocked    短简介已拉黑的景点（data/desc_block.json）：维基没有对等词条，
               抓到的正文必然是同名的别的事物。
    name       景点名，用于「同名异地清单页」判定（同 desc_reject）。
    long_block 只针对长介绍的人工拉黑理由（data/long_block.json）。有些正文
               短简介是对的、长介绍却是同名的另一处（潮州牌坊街配到了济宁的
               牌坊街礼拜堂），既不能拉黑整个景点，也没法用通用规则判。
    """
    if not text:
        return '空正文'
    if ok:
        return None
    if TEMPLATE_RE.search(text[:200]):
        return '站点介绍 / 索引页模板文字'
    if is_disambig(text):
        return '消歧义页'
    if index_page(text):
        return '索引/集合条目（罗列各地同名事物，不是这一处）'
    if long_block:
        return long_block
    if is_list_page(text, name):
        return '同名异地清单页（各地同名景点罗列）'
    if village_list(text):
        return '村级行政区划名录（不是这处地方的沿革）'
    if blocked:
        return '短简介已拉黑（维基无对等词条，正文是别的事物）'
    rail = rail_subject(text)
    if rail:
        return rail
    concept = concept_subject(text, name)
    if concept:
        return concept
    # 下面两道巡检第 53 / 37 项本来就在查（长介绍落库后会被判红），但长介绍抓取
    # 管线从没调用过：2026-12-23 实测，缺长介绍的 364 处里能过旧闸门的 39 条，
    # 其中有「进贤门大桥」式派生实体、「和顺镇是…下辖的一个镇」式行政区词条。
    # 闸门与巡检用同一份判据，抓取期就拦掉，别等落库再清。
    der = derived_subject(text, name)
    if der:
        return der
    adm = admin_subject(text)
    if adm:
        return '行政区划词条（首句在定义%s，不是这处景点的沿革）' % adm
    work = work_subject(text, name)
    if work:
        return work
    comp = company_subject(text, name)
    if comp:
        return comp
    crypto = cryptid_subject(text)
    if crypto:
        return crypto
    geo = geo_entity_subject(text, name)
    if geo:
        return geo
    if not places:
        return None
    # 作品同名的长介绍（《冈仁波齐》是张杨执导的一部电影）：只在正文开头
    # 就是「一部电影/一首歌」这种判断句、且全文没有本地证据时才判，
    # 免得误伤「景区曾作为《甲方乙方》取景地」这类正经正文。
    if not any(_own_region(text, c, p) for p, c in places):
        if re.search(r'(是|一部|一首|一本)[^，。；]{0,12}(电影|电视剧|歌曲|小说|专辑|话剧|京剧)', text[:60]):
            return '同名作品词条（正文开头讲的是同名的影视/歌曲）'
    reasons = []
    for prov, city in places:
        why = (mismatch(text, city, prov) or rival_admin(text, city, prov)
               or rival_city_def(text, city, prov))
        if not why:
            return None
        reasons.append(why)
    return reasons[0] if reasons else '与所在地不符'


# ═══ 长介绍把简介又说了一遍 ═══
# 详情页是「简介」在上、「历史沿革」在下。维基词条只有段首那一段时，
# 抓取管线把它同时塞进了两个库：简介取前 400 字，长介绍取「去掉首句之后的正文」,
# 于是同一段话在一屏里出现两次 —— 用户往下滑以为看到了新内容，读到一半发现是重播。
# 例：海昏侯的简介 403 字，历史沿革 360 字，一个字不差地是简介的后 360 字；
# 京娘湖的长介绍开头 61 字就是简介全文，后面才接新内容。
#
# 判据只认「整句」：重复的那一段必须以句末标点收尾（。！？），否则会在
# 「…保存最完整的古代城市，」这种半句处下刀，切出来的正文读不通。
# 整段被简介包含 → 这条长介绍没有任何新信息，整条不要；
# 整句重复后还有内容 → 只裁掉重复的前缀。
_INTRO_CUT_MIN = 40     # 一次裁掉的整句重复不到这么多字，先按「长句」通道处理
_INTRO_KEEP_MIN = 20    # 裁完剩不到这么多字，就当它没有独立价值
# 但门槛不能只看长度：维基首段末尾常是一句十来字的判断句（「现为北京市著名商业街。」
# 「2014年成为中国国家AAAA级景区。」），长介绍的正文正好从这句接下去。40 字门槛把这
# 一类全放过了，历史沿革的第一句就成了刚读完那句的原样重播。所以再开一条「短句」通道：
# 开头的 1~2 个整句只要是简介的结尾，且合计 ≥8 字，一样裁掉。
_INTRO_SHORT_DUP = 8
_SENT_END = '。！？'


def _squash(text):
    """去掉空白与零宽字符：简介和长介绍的分段/缩进不一致，逐字比对前先抹平。"""
    return re.sub(r'[\s\u200b]', '', text or '')


def _cut_index(text, n):
    """第 n 个非空白字符在原文里的下标（+1），用于在原文上裁剪而不是用抹平后的串。"""
    cnt = 0
    for i, ch in enumerate(text):
        if not ch.isspace() and ch != '\u200b':
            cnt += 1
            if cnt == n:
                return i + 1
    return len(text)


def _sentence_prefixes(text, max_n=2):
    """text 开头的 1..max_n 个整句，返回 [(原文下标, 片段)]（片段含句末标点）。"""
    out = []
    for i, ch in enumerate(text):
        if ch in _SENT_END:
            out.append((i + 1, text[:i + 1]))
            if len(out) >= max_n:
                break
    return out


def _intro_cut(long_text, cut):
    """在 cut 处下刀：剩下的够长就只裁前缀，不够就当整条没有新信息。"""
    rest = long_text[cut:].lstrip('，。；、 \n\u200b')
    dup = len(_squash(long_text[:cut]))
    if len(_squash(rest)) < _INTRO_KEEP_MIN:
        return ('drop', dup, '')
    return ('trim', dup, rest)


def _intro_once(long_text, d):
    """裁一次重复开头。返回 (动作, 重复字数, 剩下的正文) 或 None。"""
    s = _squash(long_text)
    if len(s) < 60 or not d:
        return None
    if s in d:                                  # 整条都在简介里，零新信息
        return ('drop', len(s), '')
    # 百科摘要末尾常没有句号（截断到字数上限），长介绍却是完整句：
    # 「…车费一元」vs「…车费一元。」——只差句末标点的整条重复，按同一段话处理。
    if (s.rstrip(_SENT_END) and s.rstrip(_SENT_END) == d.rstrip(_SENT_END)):
        return ('drop', len(s), '')
    # 长句通道：从最长的整句重复往下试（简介末尾半段常被整段抄进长介绍）
    for cut in range(min(len(d), len(s)), _INTRO_CUT_MIN - 1, -1):
        if s[cut - 1] in _SENT_END and d.endswith(s[:cut]):
            return _intro_cut(long_text, _cut_index(long_text, cut))
    # 短句通道：开头的 1~2 个整句合起来就是简介的结尾（十来字的判断句在这种词条里很常见）
    for cut, seg in reversed(_sentence_prefixes(long_text)):
        sq = _squash(seg)
        if len(sq) < _INTRO_SHORT_DUP:
            continue
        if d.endswith(sq):
            return _intro_cut(long_text, cut)
    return None


def intro_repeat(long_text, desc_text):
    """长介绍开头是不是把简介抄了一遍？返回 (动作, 重复字数, 裁完剩下的正文)。

    动作：'drop' 整条不要 / 'trim' 只保留剩下的部分；None 表示没有整句重复。
    裁一次可能只是把第一条重复句切掉，露出来的第二句仍与简介结尾相同
    （芦芽山：「芦芽山…」之后紧接「芦芽山距宁武县城西南30公里处…」，两句都在简介里），
    所以这里循环到不再重复为止 —— 保证工具跑第二遍不会再改动（幂等）。
    """
    if not long_text or not desc_text:
        return None
    d = _squash(desc_text)
    total, cur = 0, long_text
    for _ in range(4):
        hit = _intro_once(cur, d)
        if not hit:
            break
        act, cut, rest = hit
        total += cut
        if act == 'drop':
            return ('drop', total, '')
        cur = rest
    return ('trim', total, cur) if total else None


# ═══ 同名派生实体：景点「冠豸山」配到「连城冠豸山机场」、「渭河源」配到同名餐馆 ═══
# 词条名经常是「景点名 + 另一类实体」，标题里含着景点名就能过相关性闸门：
#   冠豸山 → 连城冠豸山机场    阆中古城 → 阆中古城机场
#   江布拉克 → 奇台江布拉克机场  洋河酒厂 → 江苏洋河酒厂股份有限公司
#   渭河源 → 渭河源特产(盘旋路店)（兰州一家小吃店）
#   曾厝垵 → 曾厝垵飞机场        华侨城 → 华侨城集团有限公司
# 这些正文开头几十字就写着机场/公司/餐馆，既不是这处风景，也不含景点描述。
# 判据只认「景点名 + 紧跟的派生实体后缀」——名字本身带这个词的（如「武汉大学」
# 配大学词条、「张裕酒文化博物馆」配博物馆词条）景点名后是标点，不会被误杀。
# 2026-12-22 补：还有一类更隐蔽的「同名设施」——名字本身就是景点，但词条写的是
# 以景点名命名的工程/机构：进贤门 → 进贤门大桥（2023 年新建拱桥）、果子沟 → 果子沟大桥、
# 牂牁江 → 牂牁江大桥、太子山 → 太子山林场、漳州火山岛 → 火山岛度假村（景区里一家酒店）。
# 这些正文同样不含景点描述，却是真实基础设施/企业的资料。
_DERIVED_SUFFIX = re.compile(
    r'^(?:机场|飞机场|航空|火车站|高铁站|地铁站|汽车站|客运站|收费站|服务区|'
    r'股份有限公司|有限公司|集团有限公司|集团|公司|中央企业|'
    r'特产|餐馆|餐厅|饭店|小吃|专卖店|旗舰店|门店|'
    r'中学|小学|幼儿园|大学|学院|医院|卫生院|银行|'
    r'研究所|研究院|设计院|电视台|广播电台|出版社|报社|'
    r'垃圾场|填埋场|林业局|林场|管理局|水怪|湖怪|大桥|酒|索道|码头|电站|影视城|度假村|酒店|宾馆)')

# 「景点名」得是句子的主语，才谈得上「派生实体」：正文里顺带提到同名设施是正常的
# （「湖北面建有金鸡湖大桥，南面规划有金鸡湖隧道」讲的是湖，不是桥）。
# 放宽判据前先看这句反例：景点名出现在叙述句中段（前面有动词/虚词/标点）时不算。
# 名字前最多留几个字的地名前缀（「连城冠豸山机场」「漳州漳浦火山岛度假村」）。
_DERIVED_PREFIX_BAD = re.compile(r'[，。；、：,.;:（）()的有了建在于是与和将被称距到从自经为]')


# ═══ 用作品名当标题的「同名作品」词条 ═══
# 景点名和作品同名时，维基的词条往往是那部作品：东营「天鹅湖」抓到的是
# 《天鹅湖》（柴可夫斯基的芭蕾舞剧），正文 1006 字讲的是芭蕾史。
# 老的作品判据只认「是一部电影/一首歌」这类判断句（「原为…所作的芭蕾舞剧」不匹配，
# 作品词表里也没有芭蕾舞剧），整条溜过闸门。
# 判据只认一种最硬的形状：正文以书名号《…》开头，且书名就是景点名（或以景点名开头）。
# 太白山 / 齐云山的正文以《水经注》《太平寰宇记》起头 —— 书名不是景点名，不受影响。
def work_subject(text, name):
    head = (text or '').lstrip()
    if not name or not head.startswith('《'):
        return None
    end = head.find('》')
    if not (0 < end <= 40):
        return None
    inner = head[1:end]
    if inner == name or inner.startswith(name):
        return '同名作品词条（《%s》）' % inner
    return None


# ═══ 同名企业 / 传说生物 ═══
# 景点名被老字号、企业、产品借用：沈阳「中街」配到的是「中街冰点是一家主营
# 冷饮食品生产企业，1946 年于沈阳成立…」，全文只提沈阳（所以地域闸门放行），
# 讲的却是雪糕厂史。驻马店「铜山」配到的是「铜山湖水怪又称泌阳龙，是指出没于
# 中国河南驻马店铜山湖的神秘生物…」，同样有本地地名，却是水怪传说。
# 两条都只认开头的主语判断句，旧库 1437 条零命中：
#   · 企业：景点名（+≤4 字字号）紧接「是一家/为一家…企业/公司/工厂/集团/品牌」；
#   · 传说生物：开头 40 字出现「水怪/湖怪/野人/雪人/怪兽」且有「出没/神秘生物/传说/目击」。
def company_subject(text, name):
    """正文开头在给一家企业/品牌下定义？返回原因；None 表示不像。"""
    if not text or not name:
        return None
    head = text[:60]
    if not head.startswith(name):
        return None
    m = re.match(r'[^，。]{0,4}(?:是|为)一家?[^，。]{0,14}(?:企业|公司|工厂|集团|品牌|出版社|报社)',
                 head[len(name):])
    if m:
        return '同名企业词条（%s）' % m.group(0)
    return None


def cryptid_subject(text):
    """正文开头在讲传说中的水怪/湖怪/野人？返回原因；None 表示不像。"""
    head = (text or '')[:40]
    if not re.search(r'(?:水怪|湖怪|野人|雪人|怪兽)', head):
        return None
    if re.search(r'传说|神秘生物|未知生物|出没|目击', (text or '')[:100]):
        return '传说生物词条（讲的是同名的水怪/怪兽）'
    return None


# 独立地理实体：景点名 + 河/脉（「莫尔道嘎河」「莲花山脉」）。只用于长介绍闸门：
# 短简介里的「玉龙喀什河」「天露山脉」本来就在讲这处景点所在的河/山，不能误杀。
# 名尾已带「山」的写「脉」（莲花山 + 脉 = 莲花山脉）；「天台山脉的余脉没入东海」
# 讲的仍是天台山本身，所以「脉」后面跟「的」不算。
_LONG_GEO_SUFFIX = re.compile(r'^(?:河|脉(?!的))')


def geo_entity_subject(text, name):
    """长介绍开头在给一条河/一道山脉下定义（独立地理实体）？返回原因或 None。"""
    if not text or not name:
        return None
    head = text[:60]
    i = head.find(name)
    if i < 0 or i > 6 or _DERIVED_PREFIX_BAD.search(head[:i]):
        return None
    m = _LONG_GEO_SUFFIX.match(head[i + len(name):])
    if m:
        return '同名地理实体（%s）' % m.group(0)
    return None


def derived_subject(text, name):
    """正文讲的是「景点名 + 机场/公司/餐馆/大桥…」的同名派生实体吗？返回原因，None 表示不像。

    只看景点名在开头 60 字里的**第一次**出现：正文里顺带提到同名公司/设施是正常的
    （「泸州老窖…由泸州老窖股份有限公司所生产」「湖北面建有金鸡湖大桥」），
    只有一开头主语就是派生实体（「连城冠豸山机场…」「华侨城集团是一家…」）才判。
    """
    if not text or not name:
        return None
    head = text[:60]
    i = head.find(name)
    if i < 0:
        return None
    # 名字不在主语位置（句中提到的同名设施）不算
    if i > 6 or _DERIVED_PREFIX_BAD.search(head[:i]):
        return None
    m = _DERIVED_SUFFIX.match(head[i + len(name):])
    if m:
        return '同名派生实体（%s）' % m.group(0)
    return None
