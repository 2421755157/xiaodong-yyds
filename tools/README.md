# 数据管线 · Tools

站内所有「真实资料」（景点照片、景点简介、省市简介）都不是手写的，而是由这套脚本
从 Wikimedia（中文维基百科 / Wikimedia Commons）抓取后生成静态库。
**脚本与原始缓存（`data/`）都在仓库里，任何时候都能重跑、断点续跑、增量更新。**

## 环境要求

- Python 3.9+（**只用标准库**，无需 pip 安装）
- Node.js 16+（仅 `build-spot-index.mjs` 需要，用来读 `js/china-data.js`）
- 网络：需要能访问 `zh.wikipedia.org` / `commons.wikimedia.org` 等数据源
  - 默认直连；要统一走本地代理：`set PROXY=http://127.0.0.1:7890`
  - 所有工具都经 `common.open_url` / `http_get` / `http_json` 同一个出口（含统一重试与退避），
    不再各自 `urlopen`（巡检第 50 项守着），代理只在这一个地方生效

## 目录

```
tools/
├── common.py              公共模块：网络出口（open_url / http_get / http_json，统一读 PROXY 与重试退避）、
│                          清洗、相关性判定、敏感词过滤（巡检第 50 项禁止工具再私自 urlopen）
├── shard_common.py        分片公共骨架：5 个 shard_*.py 共用的「读导出源 → 按省/市归桶 →
│                          字典序定片号 → 写盘清过期分片 / --check 逐字节比对」；
│                          键规则（「省|市|名」取段 + 唯一裸名查 spots_uniq）与报错口径只此一份
│                          （巡检第 55 项禁止派生工具再抄一份归桶/定片号）
├── webp_core.py           WebP 变体公共骨架：card_webp / cover_webp / detail_webp 共用的裁白边、缩放/裁切、
│                          逐级降质编码、320 小档路径与账本读写（SMALL_W/Q/SCHEME 只此一份；
│                          巡检第 55 项禁止派生工具再抄一份编码骨架/常量）
├── build-spot-index.mjs   从 js/china-data.js 生成景点/省市索引 + 省/市目录 js/spot-index.js
│                          （--check 只校验不写盘；巡检第 61 项会替你跑）
├── fetch_descriptions.py  抓简介（景点 + 省市）→ spot-desc-db.js（省市词条只留缓存）
│                          （导出后自动重跑 shard_desc.py；region 只导出省份条目）
├── shard_desc.py         简介库一省一片（34 片）→ js/spot-desc-shard-*.js（列表/详情只下本省那一片；骨架见 shard_common.py）
├── fetch_images.py        抓照片（主图 / 补充图组）→ data/img_db.json
├── fetch_baike_api.py     ★ 主通道：百科 openapi 摘要 + 360 图搜照片（无需浏览器）
├── download_baike_img.py  下载图片到 img/baike/ 并压到 800px（同源托管）
├── upgrade_small_images.py 把早期 400px 主图按百科原图重制成 800px（幂等，账本 img_upgrade.json；
│                         闸门读词条标题里的地名，换图后同步 img_db.t；--sync-titles 补历史账本）
├── merge_baike.py         把百科图文并入 img_db / desc_db / long_db（--names 只并指定景点；
│                          写库闸门与抓取管线同源：分城键 + 省/市校验、desc_ok/long_reject、
│                          全部拉黑账本、词条标题异市拦截、人工图不覆盖、已有图组不重刷；
│                          对当前全库重跑 0 改动（幂等）；--selftest 构造样本自检闸门）
├── baidu_retry.mjs        百科 HTML 通道低频重试（自动拉起/关闭无头浏览器）
├── fetch_baike.mjs        百科 HTML 通道（需无头浏览器，被风控时不可用）
├── build_covers.py        生成省市卡片封面库 → js/cover-db.js（34 省地标 + 354 城本城实景，按分城键取图、优先 ≥720px；
│                          省封面可用 data/prov_cover_override.json 指定本省自有照片，跳过图搜；
│                          选完图后自动交给 cover_webp.py 出变体，导出的是变体地址）
├── cover_webp.py          卡片封面 WebP 变体（640 / 320 两档）→ img/cover/pv-*.webp（省）/ ct-*.webp（城），
│                          小档为同目录 *-320.webp，账本 data/cover_webp.json（small 字段）
│                          （卡片 2x 屏只占 560~600 设备像素，原图 720~800 宽 JPEG 是纯浪费：省封面 2154→1115KB、
│                          城市封面 30049→13993KB；1x 屏由前端 srcset 取 320 档，均值 33→9KB/41→12KB；
│                          原图不动，详情大图与缩略图还指着它们；幂等，--force/--dry-run）
├── export_db.py           导出图片库（去重 + 敏感过滤 + 死链剔除 + CDN 缩放）→ spot-images-db.js / spot-gallery-db.js
│                          （导出后自动重跑 shard_gallery.py、shard_spot_images.py、card_webp.py 与 detail_webp.py）
├── shard_spot_images.py  主图库一省一片（34 片，单片 0.6~7KB）→ js/spot-img-shard-*.js + spot-img-shard-map.js
│                          （进某省城市网格只预热本省那片，不再整库 123KB；导出后自动重跑）
├── card_webp.py           景点卡片主图 WebP 变体（640 / 320 两档）→ img/card/<同名>.webp + <同名>-320.webp，
│                          账本 data/card_webp.json（小档记在 small 字段）
│                          （卡片图只有 170px 高却吃 800px 原图：南京一层 12 张 1101→551KB；
│                          1x 屏由前端 srcset 取 320 档，那 12 张再降到 170KB；
│                          映射只由路径决定，前端不随包下发清单；详情大图另走 detail_webp.py；
│                          幂等，--force/--dry-run）
├── detail_webp.py         景点详情封面 3:1 宽幅 WebP 变体 → img/detail/<同名>.webp + data/detail_webp.json
│                          （弹窗封面 720×240 用 object-fit:cover 居中裁切，桌面宽度下原图上下约 55%
│                          从不上屏却整张下载：按 3:1 居中裁带再编码，全量 1888 张 147MB→57MB（-61%），
│                          宽度不缩；前端 <picture> 只在 ≥640px 取它，窄屏仍用原图；
│                          巡检第 56 项守齐全/账本/3:1 比例/不比原图重；幂等，--force/--dry-run）
├── img_trim.py            裁掉图片左右「整条纯白边」（拼版图、带白框的扫描件缩到 640 宽后
│                          会在卡片上留一条白条；判据＝近白+极平+与画面有硬边，宁漏不错；
│                          被 card_webp / cover_webp 共用；`python tools/img_trim.py` 跑自检，
│                          `--scan` 扫导出层变体）
├── gc_assets.py           孤儿资产清理：img/ 下没人引用的旧图/旧变体，连同指向它们的账本
│                          条目一起收掉（默认 dry-run；--check 给巡检用；--apply 才真删；
│                          删前做反向核验：候选名若出现在「不一起清理」的文本里就停下）
├── shard_gallery.py      图组库一省一片 → js/gallery-shard-*.js + gallery-shard-map.js（详情页只下一片）
├── build_thumbs.py       详情页「同城别处」的 240px 缩略图 → img/thumb/**@240.webp（幂等；
│                          104×78 的格子不该下 800px 原图，前端规则见 js/thumb.js）
├── fix_remote_images.py   修图库：死链主图补本地图、CDN 原图换 720px 缩放地址
├── fix_bad_subject.py    换掉「主图挂错对象」的照片，也补缺失主图（清单 img_subject_fix.json，幂等；
│                          重名景点用 piped 写分城键，否则导出层会整条丢掉；drop_bare 清旧裸名键、
│                          migrate 迁可用裸名图，补完由巡检第 57 项核对导出层处处有主图）
├── audit_main_images.py  体检主图「是不是实景照片」：Logo / 商标 / 地图 / 书封 / 商品图 /
│                          拼版（前十色占比 + 独立颜色数），只出候选，人工看图裁定
├── audit_gallery_images.py 体检图组「是不是这处景点实景」：同一套判据，缩略图走 CDN 的
│                          160px 端点（全量 3600 条约 40MB），--sheet 出拼版人工裁定（需 pillow）
├── drop_gallery_imgs.py  按 data/img_gallery_block.json 剔除图组里的非实景图（幂等，先 --dry-run）
├── localize_gallery_imgs.py 把图组里的 .bmp 外链（360 图床不对 BMP 重编码，720 档 303~421KB）
│                          下载并转成站内 WebP（img/gallery/<md5>.webp，11~21KB），来源记
│                          data/gallery_local.json（幂等，先 --dry-run；巡检第 58 项守无 .bmp
│                          外链且站内图组齐全 / ≤60KB / 账本对得上）
├── rename_spots.py       景点改名（泛称裸名 → 真名）：清单 spot_renames.json，
│                          按「城市块 + spots 数组」定位改名，旧键资料逐条 keep/drop
├── dedupe_spots.py       同一处地方被数两遍 / 挂错城市：清单 spot_dedupe.json，
│                          move 改挂城市（可顶替目的城市的重复条目）、drop 删重复条目并清内容键
├── fix_dup_images.py      重名景点分城抓图（西湖/东湖这类按「省|市|名」各存一张）
├── build_home_stats.mjs   导出首页统计常量（省得首屏为 4 个数字拉 800KB 的库）
├── fill_missing_desc.py   补维基通道没抓到的简介（走百科 openapi + 城市一致性校验；
│                          俗称景点走 data/spot_alias.json 换正式词条名，--limit 分批跑避开风控，
│                          --names 按景点键定向补写，不必重跑整张待补清单。别名是人工核定的
│                          正式词条名，按别名命中的词条只过地域/消歧义/物种/车站等实体闸门，
│                          不再套「开头见电影/有限公司就判同名作品」这类按景点名误命中才用的规则；
│                          desc_block 里人工拉黑的景点不参与补写）
├── build_pinyin_db.py     生成拼音索引（gugong / bdlg 这类输入也能搜）
├── fetch_long_desc.py    抓历史沿革长介绍 → js/long-db-*.js（按市切片，见 shard_long.py）
├── shard_long.py         长介绍库一市一片 → js/long-db-*.js + js/long-shard-map.js
├── clean_long_desc.py    清洗长介绍：剔掉整段讲别处的正文（幂等，与抓取闸门同一份判定）
├── trim_dup_long.py      历史沿革别把简介再说一遍：整条重复删、整句重复裁（幂等，先 --dry-run）
├── audit_long_subject.py 体检长介绍「是不是在讲境外的同名事物」（候选 + 裁定核对，巡检第 40 项共用）
├── fix_long_subject.py   按 data/long_subject_judge.json 换稿 / 撤稿（幂等，先 --dry-run）
├── fix_admin_desc.py     简介写成行政区划志书（「绵山镇，是…乡镇级行政单位」）：换景区词条 /
│                          取长介绍首句 / 撤稿回退手写；村级名录式的长介绍一并删（幂等，先 --dry-run）
├── clean_wiki_markup.py  清掉长介绍里的维基小节标记 / 存档标签 / 书目尾巴（幂等，先 --dry-run）
├── clean_text_residue.py 清掉简介/长介绍里原样上屏的 HTML 实体（&#34;）与行首经纬度
│                          （幂等，先 --dry-run；规则在 common.clean_text_residue，巡检第 49 项守）
├── clean_wiki_refs.py    裁掉长介绍末尾粘着的「外部链接 / 参考」栏残渣（官方链接文字、书目
│                          ISBN、图注、参见、截断残字）；按 data/long_ref_trim.json 精确截断，
│                          《钦定古今图书集成》整栏走通用规则 common.GJT_TAIL（巡检第 63 项守）
├── trim_trunc_tail.py    裁掉简介/长介绍末尾「被界面截断的半句 + ...」：按末句 。！？ 裁到
│                          完整句，账本 data/text_tail_trim.json 逐条留痕（幂等，先 --dry-run；
│                          巡检第 64 项守；裁后整条与简介重复的交给 trim_dup_long.py）
├── fix_wrong_subject.py  修简介/长介绍配错对象（同名派生实体/概念门类/多地总述）：
│                          按 data/subject_fix.json 换稿或撤掉长介绍（幂等，先 --dry-run；
│                          判据 place_guard.derived_subject + concept_subject 同时接进闸门与巡检第 53 项）
├── fill_baike_cache.py   用 data/baike_api_db.json 里已有摘要回填漏掉的短简介/长介绍，并替换
│                          挂到同名行政区/寺庙/垃圾场词条的短简介；不联网，逐条按人工裁定表
│                          data/baike_backfill.json（desc/long/reject）落库并重过地域闸门；
│                          巡检第 54 项守账本落地与候选闭环（幂等，先 --dry-run）
├── rekey_long_desc.py    长介绍分城键迁移：重名景点按「省|市|名」各存一条（幂等，先 --dry-run）
├── place_guard.py        景点文案「张冠李戴」判定：短简介 desc_reject()、长介绍 long_reject()
│                          （substring 重叠排除、同省异地首句、行政区划/派生实体/同名企业/
│                          传说生物/山脉河流/概念门类/多地总述、索引页与同名作品；自检见巡检第 26/37/40/53 项）
├── fetch_panorama.py     抓真实全景图 → js/panorama-db.js（sphere/wide；导出后自动按省分片）
├── fetch_coords.py       抓景点坐标 → js/coords-db.js（维基 + Wikidata + Photon，无需密钥；导出后自动按省分片；
│                          Photon 结果须同时命中省与市——字段命中/县级市同名/本城中位 60km 内，巡检第 65 项守）
├── shard_detail_db.py    坐标库 / 全景库一省一片 → js/{coords,panorama}-shard-*.js + 映射表
│                          （详情页只下本省那一片，不再整库 64KB + 26KB；巡检第 48 项守）
├── fill_missing_coords.py 补缺口坐标 → 同上（Nominatim，1 条/秒，五道闸门，来源记 osm-nb；
│                          记账写 data/coords_nb_review.json，--recheck 按今天的闸门复核已入库的）
├── fill_wiki_coords.py   维基词条坐标 / Wikidata P625 补缺口（来源记 wiki-nb，省界 + 词条标题
│                          夹带异地 + 重名同坐标三道闸门；逐条账本 data/coords_wiki_review.json，
│                          人工跳过表 data/coords_wiki_skip.json；--dry-run / --recheck）
├── audit_coords.py       体检坐标「是不是真在本省市」（同城/同省偏差 + 省界外接矩形），
│                          错位的按「景点名 + 城市 + 省」正查改正，查无同名的删坐标（幂等）
├── geo_bounds.py         省级行政区外接矩形（audit_coords 与 check_integrity 共用一份）
├── resolve_disambig.py   消歧义词条重定向（「盘山可以指：…」→ 正确条目）
├── check_integrity.py    静态集成检查（DOM id / import 路径 / 导出名 / 数据闸门）
└── e2e_check.mjs         端到端测试（CDP 直连浏览器，308 项交互断言）

data/                     原始缓存（断点续跑用，可直接提交进仓库）
├── spots_uniq.json        1888 个去重景点索引
├── regions_uniq.json      388 个省市索引
├── desc_db.json           景点简介原始数据
├── baike_backfill.json    百科缓存回填账本（desc/long 采用条目 + reject 逐条理由，check #54 守候选闭环）
├── region_db.json         省市简介原始数据（前端不上屏：省/市文案都用手写句）
├── coords.json            景点坐标原始数据（重名景点按「省|市|名」分键）
├── coords_tried.json      查过但确实没有坐标的键（下轮不再重复请求）
├── coords_nb_review.json  缺口补齐的逐条记账：采用 {d, ok, why=来历串, terms}、否决 {d, why=理由码, terms}；
│                          理由码 bbox/prov/type/far/other-city/city/name/no-hit，巡检第 46 项要求每条 osm-nb 坐标都有采用记录
├── coords_wiki_review.json 维基/Wikidata 补缺口的逐条裁定（886 个缺口全有记录：采用 108 / 省界外 18 / 人工跳过 7 / 无坐标 753），
│                          巡检第 51 项要求每条 wiki-nb 坐标都有采用记录、账本与坐标库互斥
├── coords_wiki_skip.json  人工裁定跳过的缺口（五指山市≠五指山山体、跨省同名同坐标的大别山/壶口瀑布/塔克拉玛干）
├── img_db.json            图片原始数据（含补充图组）
├── admin_desc_ledger.json 行政区划简介处置账本（kept/replaced/from-long/dropped，check #37 读它）
├── admin_search_cache.json 行政区划简介重查的检索缓存（重跑不再打维基）
├── spot_renames.json      景点改名清单（泛称裸名 → 真名；旧键资料 keep/drop 逐条写明）
├── spot_city_owners.json  景点归属裁定表（一处景观只挂一座城市，check #17 校验）
└── spot_dedupe.json       景点去重裁定表（drop 删掉的不许回来、move 的城市必须对，check #47 校验）
```

## 提交前自检

```bash
python tools/check_integrity.py    # 0 个问题才提交
node tools/e2e_check.mjs           # 308/308 才提交（需先起服务与浏览器调试端口）
```
它会检查：JS 里引用的每个 `$('#id')` 在 index.html 里是否存在、
每条 `import` 路径是否有对应文件、每个具名导入在目标文件里是否真的被导出
（`export const/function/class` 与 `export { a, b }` 两种形式都认）。
改完 UI 记得跑一次——这类问题肉眼很难发现。

## 典型流程

```bash
# 0) 重建索引（改了 js/data/*.js 之后跑）
node tools/build-spot-index.mjs            # 同时重生成 js/spot-index.js（省/市目录）

# 1) 补简介（会跳过已有的，只抓缺失的；断点续跑）
python tools/fetch_descriptions.py --spots 100      # 本轮最多补 100 个景点
python tools/fetch_descriptions.py                   # 全量补齐

# 2) 补照片
python tools/fetch_images.py --mode main --limit 200    # 主图（严格相关性）
python tools/fetch_images.py --mode gallery --limit 500  # 补充图组

# 3) 导出前端库
python tools/export_db.py
```

`fetch_descriptions.py --export-only` 只用 `data/` 里的缓存重新生成前端库，不联网。

## 关键设计（踩过的坑，别改错）

**1. 图片相关性只能严格，不能放宽。**
放宽阈值会引入大量错图：实测 419 条候选里「宽松匹配」换上 123 张图，
严格复验后 **129 张是错图**——「东方山」配成上海的东方明珠、「张澜故居」配成范文澜故居、
「碛口古镇」配成高速公路。冷门景点在维基没有词条，搜索只能返回同城「沾亲带故」的条目，
字符重合 + 城市命中**不足以**证明正确性。
→ 宁可保留城市实景兜底，也不要错配。`fetch_images.py --mode main` 的判定是：
词条标题直接含景点名，或词条首段含景点名且城市命中。

**2. 同一文件的不同尺寸缩略图是同一张照片。**
`.../960px-Xxx.jpg` 与 `.../1200px-Xxx.jpg` 是同一张图，必须**按文件名去重**（`base_of()`），
按 URL 去重会漏。

**3. 导出会过滤政治敏感内容。**
涉独/分裂类图像一律剔除（`common.BLOCK`）；主图若命中则回退到上一版干净主图，
没有干净替代就剔除该条交由前端占位图。

**4. 抓取要「打乱 + 断点续跑」。**
代理不稳时批量请求会成片失败；若不随机打乱待查顺序，失败的那批会被反复重试，
吞吐接近 0。`fetch_descriptions.py` 每次运行都会 shuffle 待查集合，
`data/*.json` 记录已抓到的条目，中断后重跑自动接着来。

**5. 缓存为空时禁止覆盖前端库。**
`export_db.py` 与 `fetch_descriptions.py` 都有保护：缓存为空直接退出，
避免一次误操作把线上库清空。

**6. 消歧义页不能直接当简介用。**
维基里「盘山」「磁器口」「外八庙」这类词条是消歧义页，导语是「XX可以指：…」的候选列表，
直接显示在卡片上很糟（曾有 106 条中招）。`resolve_disambig.py` 会从消歧义页的链接里
按「标题含景点名 + 含本市名 + 地标后缀 + 出现顺序」打分选出正确条目再重抓；
实在定不了（如「直隶总督署」保定天津两处都有）就清空并回退手写文案。

**7. 全景图有三种「看起来像全景」的东西，要分开。**
- **sphere**（等距柱状，宽高比 ≈ 2:1）→ 能做球面贴图，真正 360° 环视
- **wide**（宽幅拼接，宽高比 > 2.4）→ 只能横向拖拽
- **假的**：清代绢本长卷（故宫博物院藏）宽高比能到 33:1，容易被误判成全景 →
  必须用「非照片黑名单」（绢本/设色/拓片/舆图/painting/scroll…）拦掉
- **城市冲突**：搜「天坛 全景」会搜到「塔顶鸟瞰汕头全景」→ 用标题里出现的
  城市名（取自自己的城市清单）做交叉校验，别名景点一律不收

**8. 运行时（浏览器端）的图片搜索也必须有相关性门槛。**
构建期再严格，浏览器端 `searchCommons` 也可能搜进错图——当初「台独旗帜」就是这么
混进来的（它还绕过了构建期的敏感词过滤）。现在运行期与构建期用同一套规则：
文件名相关性 + 敏感词拦截，宁可不换。

**9. 别用 `git add -A` 提交导出结果前先核对条数。**
曾出现过：抓取脚本被中断后把缓存覆盖成旧快照，随后的 `git add -A` 把缩水版一起提交，
丢了 99 条简介。**提交前务必核对「缓存条数 == 导出条数」。**

**10. 地图服务的「AK 存在 ≠ 接口可用」。**
百度控制台的应用要逐个申请服务，未开通的接口一律返回 `240 APP 服务被禁用`。
曾按「AK 非空就显示按钮」的思路写前端，结果静态图接口能用、实景街景接口不能用，
用户点下去只会看到一张报错破图。
现在改为**构建期实测**：`probe_baidu_api.py` 逐个探测各服务，把结果写进
`js/config.js` 的 `BAIDU_CAPS`，前端据此决定按钮显隐。
开通服务后重跑 `python tools/probe_baidu_api.py --write` 即可自动更新。
同理 `fetch_poiid.py` 也加了前置探测，服务没开通就快速失败退出，
而不是跑完 773 条得到一库空值。

**11. 百度静态图的参数边界（与文档不符，必须实测）。**
- 官方参数表**没有 `maptype`**，传 `maptype=2` 取卫星图会被静默忽略，
  四种取值返回完全相同的图（md5 一致）；瓦片服务 `maponline*.bdimg.com/tile/`
  现已 404，静态图接口做不出卫星图 → 不要做假的「卫星图」按钮
- `markers` 一旦带样式后缀（`|color:red|label:xx`）整图退化成 **1×1 像素**
  → 只能传纯坐标；`markerStyles` 作为独立参数反而正常
- `scale=2` 时 width/height 上限只有 **512**，且 zoom 会自动 +1；
  改用 `scaler=2` 可放到 1024（输出 2048px 高清）且 zoom 不变
- 接口不返回 CORS 头 → 只能用 `<img>` 加载，不能 fetch 取字节
- 失败时返回 JSON（`status` 220/240/502/503…）而非 PNG，前端靠 `onerror` 兜底
复现命令：`python tools/probe_staticmap_params.py`

**12. E2E 里要模拟生产域名的 Referer，别用 setExtraHTTPHeaders。**
百度静态图要求 Referer 在白名单内（线上是 `2421755157.github.io`），
本地 localhost 必然被拒。但用 `Network.setExtraHTTPHeaders` 注入 Referer 会给
**所有**请求都加上该头，包括本地 index.html 本身 → 导航直接失败成
`chrome-error://chromewebdata/`。
正确做法是用 Fetch 域按 URL 匹配拦截：
```js
await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*api.map.baidu.com*', requestStage: 'Request' }] });
// 收到 Fetch.requestPaused 时 continueRequest 并补上 Referer 头
```
另外复用浏览器已有标签页做测试要小心：可能连到 `edge://` 弹窗页这类 opaque origin，
`localStorage` 会抛 SecurityError。应当用 `PUT /json/new` 显式新建 target。

**13. 冷门景点的中文名 ≠ 维基词条名，必须先搜索反查。**
抽样 60 个「短简介里已有、但没长介绍」的景点，按原名直接查词条：
43 个**根本不存在**（404）、9 个是消歧义页、只有 5 个真有正文 → 命中率不到 10%。
原因：冷门景点的中文名常与维基词条名不一致（「清名桥古运河」的词条叫「清名桥」，
「淹城春秋」叫「淹城」）。
解决：`common.search_title(name, city, prov)` 先按「城市+名 / 名+城市 / 省+名 / 名」
四种组合搜，取标题里包含景点名且长度差 ≤4 的那条，再抓正文。
加进 `fetch_long_desc.py` 的**阶段B**后，151 个候选命中 90 个（60%）。

**14. 消歧义判定要看「可能是指」，不能只查「可以指」。**
`is_disambig` 原实现只查开头 40 字里的「可以指」，
但「南湖公园，可能是指：…」这种带逗号的写法会漏过 →
43 条消歧义内容直接混进长介绍，用户能看到「南湖公园 (南宁) 南湖公园 (天津) …」。
已改为全正则匹配（`可以指|可能指|指下列|消歧义|是指[:：]|或指`），
并加 `tools/clean_long_disambig.py` 清洗历史数据。
**判定规则要统一**：`common.is_disambig()` 是唯一实现，
`resolve_disambig.py` 原本有一份自己的副本，已改为 import 公共版本。

**15. JS 里 `console.log('…%d…' % x)` 遇到全角标点会输出 NaN。**
`'\n通过 %d，失败 %d' % (24, 0)` 实测输出 `NaN` ——
`util.format` 把 `%d` 后的**全角逗号**当成格式串的一部分，
整行格式化失败退回 NaN。Python 的 `%` 格式化没这个问题（只在 JS 里）。
写测试汇总行时用字符串拼接，别用 `%` + 全角标点。

**16. `opts.zoom || 15` 这种写法会绕过下限检查。**
`0` 是 falsy → `zoom=0` 会被当成 15，正好绕过了 `[3,19]` 的下限校验。
要写成 `Number.isFinite(opts.zoom) ? opts.zoom : 15` 再夹取。
这是单元测试（`tools/unit_test.mjs`）当场抓出来的。

**17. 前端懒加载库要统一用一个实现，别各写一遍。**
原来 `ensureDescDB` / `ensureCoordDB` / `ensurePanoDB` / `ensurePoiid` / `ensureGallery`
是同一模式的五份拷贝，行为还不一致（简介库多一个 `descDBReady` 标志，
坐标库失败时返回 DB 而简介库返回 {}）。
统一到 `js/lazy-db.js` 的 `lazyDB(importer, pick)`：
加载失败 → resolve({})，**失败不进缓存**，退避（2s→4s→8s…封顶 60s）后下次
`load()` 重新 import；重复 load 复用同一 Promise。

**17b. 「失败一次就记死」等于把整个会话判死。**
原先失败分支把 `failed` 置真，此后 `load()` 直接返回 `{}`。12-14 实测：
4G 上 `coords-db.js`（当时还是整库 51KB）被掐断一次，这一趟会话里**每一处景点**都没有小地图、
也没有街景按钮（`coordReqs` 恒为 1，页面依旧不报错，看起来像"这些景点本来就没坐标"）。
长介绍分片 11-12 踩过同一个坑。判据要连着看两层：**失败可以降级，但不能不可逆**；
重试要有退避，否则断网时每开一处景点都白发一次请求。
E2E 的「坐标分片退避后换一处景点自动重试」用 Fetch 掐一次 chunk 请求 + 同文档 hash
跳转来守这条——换文档会重置模块图，测不出"重试"。

**18. 静态 import 会把它「顺带需要」的东西全拖进首屏——包括 CDN 上的 257KB。**

症状：首屏只是渲染 34 张省份卡片，却要等 `three.module.js` 下载完。
根因：`app.js` 只为了拿 `PRO_SCENES`（4 条映射）和 `spotSeed`，
就静态 `import { ... } from './scenes.js'`，而 scenes.js 顶层 `import * as THREE from 'three'`。

排查方法（别靠猜）——从入口递归解析**静态** import，算 gzip 总和：

```python
STATIC = re.compile(r"^\s*(?:import\s+[^;]*?from\s+|import\s+)['\"]([^'\"]+)['\"]", re.M)
# 只跟相对路径；import('./x') 是动态的，不算关键路径
```

实测：改前 486 KB(gzip)，改后 124 KB，降 74%。

解法三件套：
1. **纯数据与引擎分离**：把 `PRO_SCENES`/时辰主题/种子抽成零依赖的 `scenes-meta.js`
2. **动态 import**：`loadThreeRuntime()` 里 `Promise.all([import('three'), ...])`
3. **空闲预热**：`requestIdleCallback` 里提前拉，用户点进去时已就绪，两头都不亏。
   预热时机要选在「用户已经走到会用得上它的那一屏」，不能一进站就抢跑：
   3D 的入口只在景点详情弹窗里，所以 777KB 的运行时跟 `openSpot()` 走，
   而不是跟进站走（实测主页空闲 6s 的下载量 1713KB → 936KB）。

**注意保留兼容再导出**：`scenes.js` 末尾 `export { ... } from './scenes-meta.js'`，
老写法 `import { PRO_SCENES } from './scenes.js'` 不至于当场炸。

**19. `check_integrity.py` 曾经只校验静态 import，动态 import 是盲区。**

原实现只匹配 `from './x.js'`。改成按需加载后，代码里出现大量 `import('./x.js')`，
路径写错不会在静态检查阶段暴露，要等用户真点到那个功能才 500。

已补上 `import\(['"](\./...)['"]\)` 的匹配，并做了负向验证
（故意把 `./scenes.js` 改成 `./scenes-WRONG.js`，确认能报出来）。

**这类检查一定要做负向验证**——"检查通过"并不等于"检查有效"。

**20. 批量脚本改 CRLF 文件时，用 `\n` 拼的多行模式一定匹配失败。**

本仓库 `core.autocrlf=true`，工作区文件是 CRLF。用
`io.open(p, encoding='utf-8', newline='').read()` 读到的是带 `\r` 的内容，
Python 里写的 `"...\n..."` 多行字面量对不上，`str.replace` 静默什么都不做。

稳妥写法：
```python
raw = io.open(p, 'rb').read().decode('utf-8')
crlf = '\r\n' in raw
d = raw.replace('\r\n', '\n')     # 先归一化再匹配
...                                # 处理
if crlf: d = d.replace('\n', '\r\n')   # 写回时还原
io.open(p, 'wb').write(d.encode('utf-8'))
```
并且每个 `replace` 都配 `assert d.count(old) == 1`——
批量改代码最怕"以为改了其实没改"。

**21. 断言写死绝对路径，在子路径部署下会变成"假阳性"。**

守首屏依赖的那条断言原来写 `fetch('/js/app.js')`——本地服务在根路径，
测试全绿；线上部署在 `/xiaodong-yyds/` 子路径，这个 fetch 直接 404。

**最坑的是它仍然"通过"了**：404 返回的是 HTML 错误页，
`/from\s+['"]three['"]/` 一条都不匹配 → `bad` 为空 → 断言判为干净。
同时那个 404 又污染了「无控制台错误」断言，两条互相打架，很难看出根因。

正确写法两件事一起做：
1. 路径改成相对页面 URL 的 `'./js/app.js'`
2. `fetch` 后**显式检查 `r.ok`**，非 2xx 直接抛错，别让错误页混进正则

教训：**测试跑绿不代表测试有效。** 换一个部署路径、做一次负向注入，
往往能暴露出「断言恒为真」这种更危险的问题。

**22. Wikimedia 图片域名在国内已不可达，而这一点很难被发现。**

`upload.wikimedia.org` 与 `thumb.wikimedia.org`（后者是 CNAME 到 dyna.wikimedia.org 的
合法域名）在浏览器里 `naturalWidth === 0`，**照片区域是空白**，
但页面本身不报错、`img.src` 看着完全正常。

**只有清缓存才能测出来**：
```js
await send('Network.clearBrowserCache');   // 关键
// 然后检查 img.naturalWidth > 0，而不是检查 img.src 有没有值
```
有缓存时图片能显示，会让人误以为一切正常。E2E 里那条
`景点封面图片真实解码` 就是为此加的——它断言的是 `naturalWidth`，
不是 `src` 非空。

**23. 百度百科：curl 403，Runtime.evaluate 会挂死，正确姿势是取 HTML 源码。**

- `curl baike.baidu.com/item/xxx` → **403**（无浏览器指纹）
- `Runtime.evaluate('document.title')` → **长时间不返回**（页面主线程繁忙）
- **正解**：`Network.getResponseBody` 直接拿主文档 HTML，正则解析 `<head>`：
  ```js
  Network.responseReceived (type==='Document') → 记 requestId
  Network.loadingFinished 同 id → Network.getResponseBody
  ```
  `og:image` 与 `name="description"` 都在服务端渲染的 head 里，不依赖 JS。
  单条约 0.3 秒，比 evaluate 快且不会挂。

**24. 抓取频率过高会被百度风控（403「百度安全验证」），而且恢复很慢。**

实测 8.6 条/秒跑了 1700 条后，**整批变成 not-found**——
不是词条不存在，是返回了「百度安全验证」页面（HTTP 403，HTML 里没有 og:image），
被脚本误判成 `not-found`。之后即使降到 1 条/2 秒、等 40 分钟仍未解封。

三条教训：
1. **判失败要区分「词条不存在」和「被风控」**——检查响应状态码与
   `百度安全验证` 关键字，否则会把风控误记成数据缺失，越抓越错
2. 并发抓百科控制在 **2-3 并发 + 200ms 间隔**以内
3. 跑几分钟后换一个干净 target（`--rebuild 60`），
   否则 `Page.navigate` 会成批超时

**25. 百度图片 CDN 有防盗链，且 Three.js 的 TextureLoader 绕不过去。**

`bkimg.cdn.bcebos.com`：
- 不带 Referer → 200
- 带任意 Referer（含本站域名）→ **403**

`<img>` 可以加 `referrerpolicy="no-referrer"` 绕过，
但 3D 场景里 `new THREE.TextureLoader().load(url)` 没有这个选项，
实景看板必然 403、控制台报错。

**所以最终选择下载到本地**（`img/baike/`）：同源请求，一劳永逸。
178 张共 12MB，用景点名的 md5 命名（避免中文路径在 Windows/GitHub Pages 上的编码问题）。

> 注意：不要为了绕防盗链给整站加 `<meta name="referrer" content="no-referrer">`。
> 百度**静态地图**反过来要求 Referer 在白名单内，全局关掉会让小地图直接挂掉。

**26. 短简介有地域闸门，长介绍也得有——它是「整段」在讲别处。**

11-07 给短简介上了 `place_guard` + `desc_block` 之后，卡片上不再出现外地词条；
但**详情页的「历史沿革」一直没判过**：`fetch_long_desc.py` 只判「是不是消歧义页」，
抓回来直接入库。实测 1729 条里有 55 条整段讲的是别的城市：

| 景点 | 正文实际讲的是 |
|---|---|
| 山东青岛 金沙滩 | 山西朔州金沙滩镇的镇史 |
| 浙江嘉兴 南湖 | 唐山南湖公园的采煤沉陷区修复史 |
| 广西梧州 中山公园 | 北京中山公园 |
| 新疆昌吉 千佛洞 | 甘肃瓜州东千佛洞 |
| 云南腾冲 热海 | 日本静冈县热海市 |

注意这批里有 11 条**短简介早已拉黑**（`desc_block`：唐城 / 岳飞庙 / 梅园 / 铜山…），
只是长介绍这条通道没人管，所以页面上还挂着。**同一个景点有两份文案，
两道闸门必须都装**。

判定 `place_guard.long_reject(text, places, ok, blocked)`，和抓取管线、集成检查共用
一份实现；人工核验过确实讲的是本市的写进 `data/long_ok.json` 放行
（盘山正文里有「北京市旅游局批准 5A」、横店影视城里有「香港街」、图们江写中朝界河，
按规则都会被误伤）。清洗脚本 `tools/clean_long_desc.py` 幂等，剔掉的原文连同原因
存进 `data/long_dropped.json`，可复查可回滚。

### 长介绍里不能有维基语法

「历史沿革」是 `textContent` 渲染的纯文本，正文却来自维基词条全文，小节标题仍是
`== 名称 ==`。旧的截断只认「整行等于参考资料」，带等号包装的标题既不是整行等值、
又常和后一段挤在同一行，于是原样进了库：154 条带小节标记，其中 55 条在前 6 行内
就能看到，96 条末尾挂着「（页面存档，存于互联网档案馆）」，43 条后面跟着书目清单。

清洗规则只写一份：`common.clean_wiki_sections`，`fetch_long_desc.build_long` 入库前
与 `tools/clean_wiki_markup.py` 存量清洗共用。附录小节连它后面的一切整段截掉，
正文里的小节标题改成「【名称】」，存档标签 / `[编]` / 「维基共享资源…」说明行清掉，
顺便补句末标点、压掉连续句号。清洗前后的条数与原文记在 `data/long_markup.json`；
`check_integrity.py` 第 34 项守门（含正反例自检）。

> 踩坑一：`check_integrity.py` 必须校验**导出的 `js/long-db-*.js`**，不是 `data/long_db.json`。
> 改了 data 忘了 `--export-only`，用户拿到的还是旧分片——校验 data 只能证明自己没改错数据。

### 长介绍末尾的「外部链接 / 参考」栏残渣（12-31）

「外部链接 / 参考」小节没有独立标题（或标题在清洗时被并进正文）时，整栏条目会被抽成
纯文本粘在正文最后，详情页展开全文直接上屏：官方链接文字（「天涯海角官网海南省政府旅游网」）、
书目 ISBN（「（清）兰浦原著…ISBN 7806037926」）、图注（「纥升骨城遗址照片。」）、
参见（「（参见香港日占时期行政区划）。」）、电视节目、矿物数据库串、截断残字
（「2025。」「19。」）等。全量扫出 **98 条**（裁掉 4262 字），逐条截断点、理由、裁后
字数与结尾 16 字记在 `data/long_ref_trim.json`。

- 其中 25 条是同一套《钦定古今图书集成》书目模板，通用规则 `common.GJT_TAIL`
  接在 `clean_wiki_sections` 里，新抓入库即裁掉；只认贴到结尾的那段，正文中间提到
  这套书的不受影响（自检里有一条反例守着）。
- 存量清洗 `tools/clean_wiki_refs.py`：只认「当前文本以 cut 结尾」，对不上就报错不动手
  （幂等）；改完重导出长介绍分片；账本外再用 `GJT_TAIL` 扫一遍自动补录入账。
- `check_integrity.py` 第 63 项守门：账本逐条核对字数/结尾/残渣不在；全库再扫
  `GJT_TAIL`、网址尾巴、ISBN、官方网站·主页、参见、参考栏标题、存档标签；带 4 条判据自检。
  （已做负向注入：粘回 GJT 尾巴 / 官方网站 / 改账本 after 三组均报红。）

### 简介/长介绍末尾的「省略号截断半句」清洗（12-31）

百科摘要接口在约 400 字处硬截断并补「...」，简介 122 条、长介绍 219 条以半句收尾
（另有 203 条长介绍早先把 `...` 换成 `。`，形状是「残句...。」）；详情页展开全文
直接读到断句。

- `tools/trim_trunc_tail.py`（幂等，`--dry-run`）：只认省略号结尾，向前找最后一个
  `。！？`（含后随右引号/括号）裁掉残尾，裁后不足 60 字不动；账本
  `data/text_tail_trim.json` 记 `cut/why/before/after/tail`，裁完重导出简介分片与长介绍分片。
  3 条长介绍裁完整条就是简介复述，转 `long_dup.json`，账本标 `dropped: "dup"`。
- `check_integrity.py` 第 64 项：两个库不许以省略号结尾；账本逐条核对字数/结尾/落地
  （`dropped: "dup"` 需有 `long_dup` 的 drop 记录）；带 3 条判据自检。
- `trim_trunc_tail.normalized()` 同步接进 `fill_baike_cache.py` 与巡检第 54 项的行文比对，
  裁过的条目不会被当成「未回填」；候选闭环里被删掉的 2 条记入 `baike_backfill.reject.long`。

### Photon 坐标「只认省不认市」修正（2027-01-02）

`fetch_coords.feature_ok` 旧判据是「任一行政区字段命中本市**或**本省」，省字段命中就放行，
同省异市的同名点（西塘→衢州、月河→台州、溪口→温州）会被写成坐标。全库复查 60 条 `osm`
来源坐标，有 3 条跑到了 200~350km 外：`河北|廊坊|龙泉寺`（→邢台）、`龙桥河`（奉节→涪陵一条
primary 道路）、`河北|唐山|南湖公园`（→衡水方向）。前两条删除（宁缺不错），唐山南湖改用
维基词条「南湖 (唐山)」坐标（来源 `osm-fix`）；`fetch_coords.py` 闸门改为「省必须对 +
市必须对（字段命中本市 / 县级市与景点同名 / 离本城中位 ≤60km）」，`BAD_VALUES` 补车站与
各级道路；`check_integrity.py` 第 65 项守「osm 坐标离本城 ≤160km」并带 7 条闸门自检。


### 长介绍不能是境外的同名事物（12-09）

维基按标题给正文，景点名与境外事物同名就串味。这一批 11 处：

| 景点 | 之前挂的正文 |
|---|---|
| 湖南常德 诗墙 | 荷兰莱顿的诗墙（特根-贝尔德基金会） |
| 江西抚州 梦湖 | 月球上的月海 Lacus Somniorum |
| 山东烟台 长岛 | 纽约长岛（冰川堆积、威斯康星冰期） |
| 广西河池 水晶宫 | 1851 年伦敦世博会的英国水晶宫 |
| 海南五指山 大峡谷 | 美国科罗拉多大峡谷 |
| 陕西榆林 波浪谷 | 美国犹他州狼丘 The Wave |
| 西藏林芝 鲁朗 | 法国杜省的同名市镇 Roulans |
| 宁夏中卫 腾格里 | 突厥/蒙古神话里的天神「腾格里」 |
| 四川甘孜 康定 | 消歧义页（年号 / 巡防舰 / 情歌） |
| 四川遂宁 死海 | 中东的死海（以色列、约旦、圣经地名） |
| 香港 迪士尼 | 华特迪士尼公司的发家史 |

共同点：**一个字不提本地，也一个字不提「位于某国」**，所以 `mismatch()`（只看首句
80 字、只认「位于/是 + 国名」）全放行。开篇往往是「1979 年大峡谷被列入世界遗产」
「从地质学的角度看，长岛是两条冰川堆积物」这种不带动词的陈述。

判定拆成两层，因为一刀切会误伤：

* `place_guard.foreign_signal(text, places)` 只出**候选** —— 全文找不到本市/本省证据，
  且开头 200 字出现境外国名 / 境外地名 / 天体词。边境与外省题材同样提不出省名
  （「图们江：上游是中华人民共和国与朝鲜的界河」「赤嵌楼前身为荷兰殖民时期兴建的
  普罗民遮城」「瑞穗牧场引入荷兰种乳牛」），按候选直接判死，1428 条里要误杀 25 条。
* `data/long_subject_judge.json` 逐条**裁定**：`keep`（正文讲的就是本地，只是顺带
  提到境外）/ `refetch`（换 `title` 指定的词条重抓）/ `drop`（维基只有境外那一条，
  宁缺不错）。33 条候选的裁定理由都写在表里，可复查。

`tools/audit_long_subject.py` 保证「候选集里没有漏审的条目」，并核对裁定确实落地
（refetch 的要过闸门且提到本地、drop 的要真撤掉且在 `long_block.json` 记了理由）。
`check_integrity.py` 第 40 项跑同一份判定（含正反例自检）。改数据用
`tools/fix_long_subject.py`（幂等，先 `--dry-run`），改完补跑 `trim_dup_long.py`。


### 长介绍必须分城做键（11-11 收尾）

地域闸门只拦得住「明显讲别处」，拦不住「一篇正文被两处共用」：库里按**裸名**做键，
46 组跨市重名景点（西湖 / 南湖公园 / 凤凰山 / 太白楼 / 东湖 / 镜湖…）共用一条，
`long_reject` 又是「有一处对得上就放行」，于是惠州西湖、长春南湖公园、马鞍山太白楼
的详情页整段都在讲别的城市。85 处实例收到污染。

为什么「有一处对得上就放行」不能改：抓取时只知道景点名、不知道这一处的城市，
放宽是为了不误杀；错在**存储没有身份**。所以改成和简介 / 坐标 / 图片同一套约定：

| 情况 | 键 | 例 |
|---|---|---|
| 景点名全国唯一 | 裸名 | `拙政园` |
| 跨市重名 | `省\|市\|名` | `浙江\|杭州\|西湖` |

归属怎么判（`tools/rekey_long_desc.py`，幂等，先 `--dry-run` 看计划）：

1. 正文里本市名出现次数**严格最多** → 归这一处（杭州西湖正文里「杭州」5 次）；
2. 并列且都 > 0 → 保留给每一处（开元寺同时讲泉州与潮州，武侯祠同时讲南阳与成都）；
3. 一次都没出现 → 丢弃（`博物馆`/`天鹅湖` 是泛概念词条，`沙湖` 讲的是武汉沙湖）；
4. `data/long_owners.json` 的人工裁定优先（赛里木湖跨伊犁/博州、壶口瀑布跨晋陕、
   大别山跨鄂皖是同一处景观；丹霞山归韶关、宋城墙归肇庆是整条词条的归属）。

前端 `renderHistory()` 先查分城键再退裸名。

> 分片规则归 `tools/shard_long.py` 一份（11-23 一省一片 → 12-12 一市一片，片号写在
> `js/long-shard-map.js` 的「省|市」键上，前端只查表），不再由 Python 与 JS 各手抄一份取模规则。

> 踩坑：改键之前先看 `long_db.json` 里已有的键。已经是分城键的条目要原样保留，
> 迁移脚本重跑不能把它们再拆一次；`--dry-run` 的「键数 → 键数」就是判据。

### 景点归属：一处景观只挂一座城市（11-13）

目录里的景点是手写的，同一处景观很容易被顺手抄到相邻的**旅游集散城市**：

| 错挂位置 | 实际所在地 | 为什么会抄错 |
|---|---|---|
| 广东 清远 丹霞山 | 韶关 仁化 | 两城都宣传「丹霞」，世界遗产在仁化 |
| 宁夏 银川 沙湖 | 石嘴山 平罗 | 简介里写着「银川南门汽车站有专线车」——是交通，不是位置 |
| 海南 三亚 呀诺达 | 保亭 三道镇 | 从三亚出发半小时，旅行社都按三亚卖 |
| 新疆 伊犁 赛里木湖 | 博州 博乐 | 湖紧邻伊犁霍城，环伊犁线路把它串进去 |
| 黑龙江 齐齐哈尔 嫩江湾 | 吉林 白城（大安） | 嫩江流经齐齐哈尔，景区在大安 |
| 内蒙古 呼和浩特 大昭寺 | 拉萨（呼市那座叫**大召寺**） | 「召」被写成「昭」，与拉萨同名 |

列表页完全看不出来（卡片只显示名字），点进详情才发现正文写着「位于石嘴山市平罗县」。
这类错误没有自动判据（同名的确可能是同名异地），所以**人工裁定结果落表**：
`data/spot_city_owners.json` 记 `景点名 → 允许的「省|市」`，`check_integrity.py` 第 17 项
拿 `data/spots_uniq.json` 反查，多挂一座城市就报错；`unit_test.mjs` 用同一份表再守一遍。
泛名（凤凰山 / 莲花山 / 南湖 / 方特）本来就是同名异地，不要写进表里。

改完列表还要顺手做三件事，否则内容库会留下幽灵键或反过来丢内容：

1. `node tools/build-spot-index.mjs` 重建索引；
2. 删掉错挂城市的 `省|市|名` 键（desc / long / img / coords 四个库都要看）；
3. 名字从「跨市重名」变成「全国唯一」时，`省|市|名` 键要归一到裸名——
   前端 `spotDescKey` 永远返回 `省|市|名`，靠 `pickSpotDesc` 回退裸名才读得到；
   库里若只剩分城键，那一处就静默没有简介了。

补内容用定向模式，不要整库重跑（几千条的取源会被再刷一遍，diff 全是噪声）：

```bash
python tools/fetch_baike_api.py --all --names 飞来峡,大召寺
python tools/download_baike_img.py            # 只下还没有本地文件的
python tools/merge_baike.py --names 飞来峡,大召寺
python tools/export_db.py
python tools/fetch_descriptions.py --export-only
python tools/fetch_long_desc.py --export-only
node tools/build_home_stats.mjs
```

### 景点名不能是泛称裸词（11-29）

景点名就是全站的检索词：抓简介、抓图、拼音索引、搜索都拿它当输入。目录里写一个
光秃秃的「城墙」，百科只会返回**概念本身**——简介在讲古代防御设施、历史沿革是城墙
通论、主图是从泰安望泰山；「温泉」抓到新疆温泉县的照片，「古城」抓到丽江古城，
「草原」甚至配了一张同名山水画《雪山草原》和玉龙雪山全景。地区的省市校验挡得住
「别省」，挡不住「同一个词条的通用概念」：页面有字有图，全是别的对象，比缺图更难发现。

七处已于 11-29 改成真名（荆州博物馆 / 鄂州市博物馆 / 咸宁温泉谷 / 大理古城 /
北海老街 / 西安城墙 / 那曲草原）。旧键上的资料不一定都对，逐条判断后迁移或丢弃：

```bash
python tools/rename_spots.py --dry-run     # 清单 data/spot_renames.json，每条写明 keep/drop
python tools/rename_spots.py               # 改名 + 迁移/清理旧键（幂等）
node tools/build-spot-index.mjs            # 索引必须重建，否则新名不在库里
python tools/fetch_baike_api.py --names "西安城墙,大理古城"   # 按新名重抓
python tools/download_baike_img.py && python tools/merge_baike.py --names "西安城墙,大理古城"
```

`check_integrity.py` 第 29 项守这条（泛称词表 + 正反例自检），确有理由的名字
（如按地名命名的城市公园）记进 `data/spot_name_ok.json`；`unit_test.mjs` 另守
「改名后必须补资料」——只改名不重抓，页面会退化成只剩手写的一句话。

### 简介「真空通过」地域校验的三类脏数据（11-18）

`mismatch()` 只管「这段话讲的是不是本市」，它有一个盲区：**正文压根不提地名**。
这类词条的地域校验是真空通过——没有任何城市名可供比对，于是整条放行。
11-18 全量扫了 1752 条简介，命中 43 条：

| 类型 | 例子 | 为什么漏 |
|---|---|---|
| 站点自述模板 | 「百度百科是一部内容开放、自由的网络百科全书…」 | 没有地名，`TEMPLATE_RE` 以前只在长介绍那侧判 |
| 物种词条 | 「鸽子窝（学名：Sorghum bicolor）是禾本科高粱属中国高粱的变种」 | 名字正好是当地一个品种名 |
| 同名作品 | 「《月河》，1961 年…的歌曲」「智取威虎山是…京剧剧目」 | 作品词条也不提地名 |

还有一类是**省名后面夹了民族名**：「灵山县，广西壮族自治区钦州市辖县」
挂在上饶灵山下面、桂林尧山挂在平顶山尧山下面。`_RIVAL_PROV` 原来写的是
`广西 + (省|市|自治区)`，而实际文本是「广西**壮族**自治区」，正则整条失效——
等于广西/宁夏/新疆三个自治区完全不设防。

现在统一收在 `place_guard.desc_reject(text, name, city, prov)`：模板 / 消歧义 /
学名 / 作品词（首句 40 字内）/ 地域，一个函数出结论，抓取管线（`desc_ok`）、
缓存清洗（`do_spots` 开头）、`check_integrity` 第 11 项共用同一份。

> 试过但撤掉的规则：**「首句出现别的地级市」**。文案里拿邻市做参照是正常写法
> （「清东陵西距北京市区 125 公里」「山海关位于秦皇岛市与葫芦岛市交界」），
> 这条一次误杀 90 多条，真实收益只有 4 条。宁可漏判。

剩下 29 条是「词条讲的是同名别处/通名」，文本特征和正经词条一样，机器判不了，
按老规矩写进 `data/desc_block.json`（每条带理由），导出与抓取都会跳过：

| 景点 | 词条实际讲的是 |
|---|---|
| 辽宁营口 赤山 | 台湾台南的赤山龙湖岩 |
| 山东青岛 栈桥 | 「栈桥」这种结构 |
| 浙江湖州 太湖旅游度假区 | 苏州太湖国家旅游度假区 |
| 青海海西 翡翠湖 | 合肥翡翠湖大学城 |
| 云南红河 燕子洞 | 湖南慈利的燕子洞 |

剔除后这些景点回退 `js/data/*.js` 里的手写一句话（1888 处景点全都有 `d` 字段），
页面不会出现空白。**没有词条简介的景点，`d` 必须是一句完整的话（去句号 ≥10 字，
巡检第 62 项守着）**：早期留下的「乡村。」「丹霞。」「5A。」这类 2~7 字碎片 2026-12-28
已按真实资料重写为整句；有词条简介的景点 `d` 只是降级兜底，不受此限。
**长介绍要跟着清**：短简介拉黑的景点，`clean_long_desc.py`
会连带剔掉同源的整段正文（本轮 29 条）。

判定放宽过的两处，改规则时别改回去：

* 不能按「括号里是拉丁字母」判术语——`朝天门（chao tian men）`、
  `竹泉村（zhu quan cun）`、`方特（fantawild adventure）` 都是本地的正经词条；
* `《印象·刘三姐》《封禅大典》`（实景演出）、`《西狭颂》`（摩崖石刻）都以书名号开头，
  却是本地这一处——作品词必须配地名印证才判死。

### 详情页换景点：异步回调必须带序号（12-01）

详情页换景点走的是**同文档 hash 跳转**：`#intro-modal` 的 DOM 原地复用，只有数据是
异步换的。`renderHistory` 是 fire-and-forget，于是「上一处的分片迟到返回」会写进
「当前这一处的面板」——2026-12-01 实测：为杭州灵隐寺下浙江那片长文时翻到惠州西湖，
迟到的 905 字把西湖的历史沿革整段变成了灵隐寺的来历，而西湖本来没有这一块。

同类问题不止历史沿革：坐标库（底图）、全景库（「360° 全景」按钮）、景点图库
（封面回填）都是 `await` 之后才写 DOM 的。**修法是一个模块级的 `introSeq`**：

* `openSpot` 第一件事（在任何 `await` 之前）`const seq = ++introSeq`；
* 每个异步回调在 `await` 之后先比 `seq !== introSeq`，不等就直接 `return`（连
  「没有正文 → 隐藏区块」都不能判，那会把当前景点的正常内容藏掉）；
* `dialog:close` 里用户主动关闭也要 `introSeq++`，否则在途的 `openSpot` 会把
  刚关掉的弹窗又撑开。**但路由换层顺手关的那一次不能加**（`routeClosing` 分支），
  紧接着就要开新的一处，作废了新的就打不开。

E2E 用 Fetch 域把浙江片**扣住不放**（`longHoldIdx`），翻到广东的景点后再放行，
断言「当前景点=西湖 且 正文不含灵隐」。负向注入（去掉那句 `return`）实测红，
放行后正文 905 字、标题仍是西湖。

### 主图不一定是照片：Logo / 商标 / 地图 / 书封 / 商品图（12-02）

抓主图的两条通道都只验「标题里有没有景点名」，没人看过**图片本身是什么**。于是
26 处景点的封面是：「天津博物馆」配馆标、「水晶宫」（河池溶洞）配英超水晶宫队徽、
「賓巴賓」配一盒水飞蓟宾葡甲胺片、「大亚湾」配大鹏半岛规划地图、「故宫南院」配
7788 收藏网的口袋商品图、「八路军总部」配同名图书封面、「米易」配三张照片的竖版拼图。
这些图不 404、不报错，卡片上还挺"干净"，只有打开看才发现不是那个地方。

判据不能用「白底占比」——晴天天空、雪景照样 0.5 以上。真正分得开的是**前十色覆盖率**：
Logo / 地图 / 书封是「大块纯色 + 文字」，十种颜色能铺满半张图（实测这批错图中位 0.46）；
实景照片层次多，随机 300 张正常主图中位只有 0.02。`tools/audit_main_images.py` 用
「前十色 ≥ 0.25 或 独立颜色数 ≤ 2500」出候选，再人工看图：

```bash
python tools/audit_main_images.py --sheet "$TEMP/audit.jpg"   # 只出候选 + 拼版
```

* 确认是错图 → 加进 `data/img_subject_fix.json`（key/url/title/why，可选 `src`/`conf`
  标明来源与置信度，可选 `drop_extra` 清空图组、`piped`/`drop_bare` 处理重名键），跑
  `python tools/fix_bad_subject.py && python tools/export_db.py`；
  脚本会把这条从 `img_upgrade.json` 的偏小主图账本里撤掉——那条记的是被换掉的旧图。
  同一处景点如果有多条记录（历史分城键在新数据里回落到了裸名键），只让**清单里最后一条**
  说了算，前面的跳过——否则两条会互相覆盖，谁后跑谁赢。
* 确认「色彩少但确实是本地实景」（黑白老照片、浓雾、夜间、亮天空）→ 记
  `data/img_flat_ok.json`（键 + 一句理由），以后不再报；
* 数字一变就要顺手 `node tools/build_home_stats.mjs`：换过的图 `conf` 从 3 降到 2，
  首页「专属实景」数字会跟着变。

### 图组的图也没人看过：25 张不是那处景点（12-05）

主图有 `audit_main_images.py` 体检，**图组从来没有**。补图只按标题过闸（标题含景点名、
去图库站水印），没人看图片本身，于是详情页图集第 2/3 格里混进了：

* 空白占位图 5 张 —— 360 图床对已下架图片返回的灰白图，500×500、**1820 字节**，
  五处景点（意式风情区 / 年保玉则 / 磬锤峰 / 李子坝 / 中俄边境）共用同一份；
* 品牌 Logo 与广告海报 5 张 —— 半月山度假区标志（CRESCENT HILLS）、泸溪河桃酥门店招牌
  与包装各一张、一汽红旗「让理想飞扬」；
* 行政 / 路线地图 9 张 —— 建阳、和顺、兴隆、赤水、珲春、北回归线、南梁、茶马古道、印象刘三姐；
* 插画线描 4 张 —— 阴山岩画「骏马」摹本、天津之眼白描、八宝纹样、互助卡通；
* 论文图版与抠图商品照 2 张 —— 朱然墓出土漆器的图版扫描页、柳湾彩陶单件抠图。

补图脚本本来有 8KB 下限（`MIN_IMG_BYTES`），能挡住 1820 字节的空白图，但挡不住
一张 40KB 的行政地图或 Logo —— **尺寸筛选代替不了看图**。

判据与主图相同（前十色覆盖率 ≥ 0.25 或 独立颜色数 ≤ 2500），但图组是**外链**：
`tools/audit_gallery_images.py` 把 `/dr/720_720_/` 换成 `/dr/160_160_/` 取缩略图，
全量 3570 条只要约 40MB，缓存落系统临时目录：

```bash
python tools/audit_gallery_images.py --sheet "$TEMP/gal.jpg"   # 出候选 + 拼版
```

* 确认「不是这处景点的实景」→ 加进 `data/img_gallery_block.json`（url → key/why/date），
  跑 `python tools/drop_gallery_imgs.py && python tools/export_db.py`；
* 确认「色彩少但确实是这处」（夜间实拍、黑白老照片、馆内展柜）→ 记
  `data/img_gallery_ok.json`，以后不再报。

`check_integrity.py` 第 35 项守两处：`img_db` 的 `extra` 里不许再出现（抓取管线重跑会塞回来）、
导出层也不许有（剔了数据没重导出，前端照样看得见）；`fill_gallery_extra.py` 补图时跳过整份黑名单。
图组张数变了记得 `node tools/build_home_stats.mjs`（首页「多图图组」数字写死在常量里）。

### 同一张图挂在两处景点：标题闸门抄了三份，谁都没抄全（12-07）

图组逐处判断（标题含景点名、标题里没有「地图 / Logo」、不是图库站水印）看着都对，
**但一张图可以同时被两处的候选命中**：

* 「【新丝路旅行】川西 | 成都-丹巴-四姑娘山-稻城亚丁 深度八日游」—— 旅行社线路拼图，
  标题里同时写着两个景点名，四姑娘山与稻城亚丁各收一张；
* 两张美国峡谷图（科罗拉多大峡谷红岩台地、羚羊谷式砂岩狭缝）被吉林锦江大峡谷与
  山西通天峡**各收两张**；
* 一张桃花村的 **CG 效果图**（3D 渲染，不是照片）挂在吕梁与池州两处杏花村。

根因是「标题里不能出现什么」这套判据抄了三份、各挡一半：`fetch_baike_api.IMG_BAD_HARD`
只有地图/Logo，`fix_dup_images.PROMO_TITLE` 独有线路海报，`fill_gallery_extra.STOCK_SITE`
独有图库站水印 —— 补图脚本恰好两样都缺。现在统一到 `common.img_title_reject`（非照片 /
线路海报拼图 / 图库站水印），`fetch_baike_api` 的宽松档、`fix_dup_images`、`fill_gallery_extra`
三处共用；`fill_gallery_extra` 另加**全局唯一账本**（`load_used` + 落库时在锁里占位），
同一张图不会再挂到第二处。

巡检第 36 项守着两件事，各自带正反例自检（「徽州古城」这种带「徽」字的地名不许被
「徽标」规则误伤）：数据层与导出层都不许出现跨景点共用；补图产生的缺口用
`python tools/fill_gallery_extra.py --names 甲,乙 --retry` 定向重抓，抓回来**逐张看过**再落库。


### 类型标签也是内容：35 处博物馆写着「公园」（12-03）

每个景点目录里都手写着 `t`（类型），它直接印在卡片上那行小字里，也决定进 3D 时的
默认场景模板。目录是逐年手写的，早期没有「博物馆」这一类，场馆就随手借了 `park` ——
山西博物院、陕西历史博物馆、九一八博物馆、辽沈战役纪念馆…35 处在页面上写着「公园」，
另有 5 处长城写成 `mountain`、卡片写「山岳」。功能上没坏，但一眼就能看出没人校过，
而且新加景点会继续抄错。

处置：`SPOT_TYPE` 增加 `museum`（博物馆，场景仍走 city），46 处场馆（博物馆/博物院/
纪念馆/陈列馆/美术馆/科技馆）统一归位，5 处长城改成 `ruin`。

顺带收掉一处重复表：`lexicon.expandDesc()` 里另抄了一份「类型 → 中文名」的 14 行映射，
和 `SPOT_TYPE` 一分叉就会写出「山西博物院是公园类景点」。现在只认 `SPOT_TYPE`，
没见过的类型退成「风景」，不会把 key 直接印到页面上。

`check_integrity.py` 第 32 项只守**高置信**两类（名字带场馆词 → museum，带长城 → ruin，
并校验每个 `t` 都在这张表里），地形地貌那种多解情况（洪崖洞算古镇还是山岳）不硬判；
`unit_test.mjs` 另守「每个类型都有标签/场景/卡片文案」——漏一项会静默退成 park。

### 类型收尾：6 处温泉标成「公园」、27 处溶洞标成「山岳」（12-26）

12-03 那轮把博物馆归了 `museum`，剩下一批高置信的错标没管：汤岗子温泉、咸宁温泉谷、
古象温泉等 6 处是 `park`，卡片和详情首句都写「公园类景点」；崆山白云洞、本溪水洞、
织金洞、腾龙洞等 27 处是 `mountain`，写着「山岳类景点」。

处置：`SPOT_TYPE` 增加 `spring`（温泉，场景沿用 garden）与 `cave`（溶洞，场景沿用
mountain）——只改标签与卡片占位渐变，3D 默认场景观感不变；`SPOT_MEMES` /
`TYPE_GRAD` 各补两项，`js/data/*.js` 33 处改 `t` 后 `node tools/build-spot-index.mjs`
重建 `spots_uniq.json`。第 32 项与单测同步守「名字带温泉 → spring、名字以洞结尾
（白鹿洞/圆觉洞/千佛洞/窑洞/羊楼洞/洪崖洞 除外）→ cave」，E2E 加两条卡片标签断言。


### 坐标标在别的省：817 条里 34 条错位（12-09）

坐标是按景点名去维基/Wikidata/OSM 抓的，重名完全不受控。巡检第 10 项只守「在国境之内」
—— 而"江苏南通的狼山"标到内蒙古，照样在国境之内，巡检一声不响，用户点开小地图看到的
是戈壁。这次用同城/同省偏差 + 省级外接矩形把 817 条量了一遍：

| 错法 | 例子 | 实测坐标落点 |
|---|---|---|
| 同名异地（跨省） | 南通·狼山 | 内蒙古乌拉特后旗 |
| | 长沙·太平街 | 南京秦淮区 |
| | 青岛·金沙滩 | 山西怀仁金沙滩镇 |
| | 云南·和顺 | 山西和顺县 |
| | 平顶山·尧山 | 桂林叠彩区 |
| 同名出镜 | 昌吉·天池 | 朝鲜两江道三池渊 |
| | 普洱·墨江 | 蒙古国苏赫巴托尔省 |
| | 黑河·中俄边境 | 朝鲜罗先市 |
| 只对了个省 | 安庆·天柱山 | 安庆辖县，离山 67km |

处置：`audit_coords.py` 先用本地数据挑可疑（同城 ≥3 个坐标偏离中位 >0.8°、同省分布之外、
省界外接矩形之外），可疑项再去 Nominatim 正查「景点名 + 城市 + 省」。**只认"名实相符"的
结果**：首段与景点名全等 > 首段以景点名开头 > 名称只是地址里的某个县/镇；道路、学校、
医院、机场、邮政这类借名机构一律不要 —— 否则搜「盘山」会命中「天津市盘山道中学」、
搜「珠峰」会命中「珠峰西路」的中国邮政、搜「松花江」会命中南岗区的「松花江街道」，
比原坐标更错。新旧点相差 >50km 才落库（来源记 `osm-fix`，`data/coords_dropped.json`
记删除项）。

结果：**30 条改正、4 条删除**（新余蒙山 / 恩施屏山 / 黄石雷山 / 黑河中俄边境 —— 本省市
查无同名地点，旧点又落在别省，宁可没有图）。珠峰、梅里雪山保留原坐标（峰顶就在国界上，
反查必然落到邻国），记在 `data/coords_review.json` 里带理由。

巡检第 38 项用 `geo_bounds.BOX`（34 个省级行政区外接矩形）守"坐标必须在自己的省里"，
负向注入（把狼山改回内蒙古坐标）实测精确报红。同一次体检还揪出两条同城/同省偏差
查不到的：六安万佛湖（标在河南新县，172km）、黑河中俄边境（标在朝鲜罗先）。

### 换图/改名会留下孤儿：旧主图、旧变体、旧账本条目（12-11）

换主图（`fix_main_subject` / `fix_bad_subject` / `upgrade_small_images`）、撤景点
（`rename_spots --drop`、内容拉黑）之后，文件不会自己消失。留下的是三层垃圾：

| 层 | 来源 | 例子 |
|---|---|---|
| 图本身 | 被替换掉的旧主图、被撤景点的图、旧封面的原图 | 90 张 `img/baike/*.jpg` |
| 派生变体 | `card_webp` / `detail_webp` / `build_thumbs` 按源图**文件名**拼出来的副本 | 73 张 `img/card/*.webp` + 111 张 `img/thumb/**@240.webp` |
| 账本条目 | `card_webp.json` / `cover_webp.json` / `detail_webp.json` / `baike_img_local.json` 还记着它们 | 73 + 15 + 84 条 |

派生变体最容易漏：路径不是写死的，是 `img/baike/x.jpg → img/card/x.webp` 算出来的，
源图一死，变体就永远没人再请求，但它还占着仓库。2026-12-11 实测 289 个文件、
10.5MB（`img/` 从 6352 个/256MB 降到 6100 个/246MB）。

**判据（KEEP 四条，缺一不可）**：① 运行时导出层出现过（js/ 与 index.html 里的 `img/`
路径），以及由它派生的 card / thumb；② 是某个**仍在用**的变体的源图（重编码还要读）；
③ 挂在 `data/img_db.json` 的 `u` 上（还没导出、或重名裸名键暂不上线的"已下载待用"原图）；
④ `data/cover_cache.json` 记着的封面原图。其余才算孤儿。

**删之前做反向核验**：候选文件名若出现在任何「不打算一起清理」的文本里（别的账本、
tools、README、js），直接停下不删 —— 宁可漏，不可错杀。

**踩过的坑（test 前的第一版）**：只按运行时引用去留，把 37 张 `img_db` 里那批
"已下载但暂不上线"的主图的 240px 缩略图判成了孤儿（单测「每张本地主图都有缩略图」
立刻红）。所以第 ③ 条要连缩略图一起算 —— 判据与单测口径必须一致。

巡检第 44 项守两件事：现在没有孤儿；`data/img_gc.json` 里记着"已删"的文件不该又出现
在磁盘上（从 git 恢复旧文件后忘了重新判一遍，就是这种漂移）。两条负向注入都实测报红。
