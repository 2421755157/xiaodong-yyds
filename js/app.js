// ═══ 夜游神 · 主逻辑（全国版：省→市→景点）═══
//
// ⚠ 加载约束：本文件**不得**静态 import 'three' / scenes.js / roam.js / panorama.js。
// three 内核 gzip 就有 169KB（整个 3D 运行时约 194KB），而 3D 只在用户点「进入 3D 漫游」时才需要；
// 一旦静态引入，用户只是"看一眼景点卡片"也得先把整个 3D 引擎下完。
// 首屏只引零依赖的 scenes-meta.js（纯数据）与 env.js（环境探测），
// 重活全部交给 three-loader.js 在真正需要时按需拉取。
import { store, titleFor } from './store.js';
// 地区数据（9 个 js/data/*.js，183KB）不再静态进入模块图：欢迎页只问一句称呼，
// 用不到任何省市/景点数据。china-data-lite.js 先给空数组，进站先只拉省/市目录
// （js/spot-index.js，43KB），点进城市或搜索时才拉完整景点表（loadSpots）。
import { PROVINCES, SPOT_TYPE, stats, loadProvinces, loadSpots } from './china-data-lite.js';
import { collectHits } from './search-core.js';
import { resolveTheme, THEME_ORDER, themeLabel, PRO_SCENES, spotSeed, setQuality } from './scenes-meta.js';
import { isMobile, hasWebGL } from './env.js';
import { loadThreeRuntime, loadPanorama, warmUpThree } from './three-loader.js';
import { analyzeToday, drawMoodCard, moodCardAlt } from './mood.js';
import { FORTUNES, greetingFor, SPOT_MEMES, expandDesc, pickN, spotDescKey, pickSpotDesc,
         pickCoord, pickBySpotKey, tidySpace } from './lexicon.js';
import { getSpotImages, getSpotCover, getSpotCardCover, cardVariant, detailVariant,
         galleryReady, galleryFailed, ensureGallery, loadSpotImages, spotImagesReady } from './spot-images.js';
import { streetViewFor, hasStreetView, POIID_DB } from './streetview.js';
import { staticMapUrl, hasStaticMap, MAP_VIEWS, mapViewByKey, baiduMapLink } from './staticmap.js';
import { lazyDB } from './lazy-db.js';
import { loadProvDesc, loadAllDesc, descGet, descHas, descTried,
         descAllLoaded } from './desc-shard.js';
import { PROV_COVER, CITY_COVER } from './cover-db.js';
import { thumbUrl } from './thumb.js';
import { LONG_SHARD_OF } from './long-shard-map.js';
import { coordShardLoad, coordShardGet, panoShardLoad, panoShardGet } from './spot-shards.js';
import { HOME_STATS } from './home-stats.js';
import { enhanceDialogs, syncLayerInert } from './dialog.js';
import { edgeState } from './scroll-edge.js';
import { focusKeyFor } from './nav-focus.js';
import { TL_PAGE, timelinePage } from './timeline.js';
import { CARD_SIZES, srcsetOf, galleryCdnSrcset, dropSrcset } from './img-srcset.js';

const $ = s => document.querySelector(s);

// 输入法组字期间的按键（回车选字、Esc 取消候选、方向键翻候选）属于输入法，不是站点指令：
// 中文用户在欢迎页按回车选字会被当成「提交」直接进站（称呼还是半截拼音），
// 在搜索框按 Esc 撤掉候选会把已打的字整段清空并失焦。
// 主流浏览器给 keydown 标 isComposing，个别输入法只给 keyCode 229 —— 两个都认。
function isImeKey(e) {
  return !!(e && (e.isComposing || e.keyCode === 229));
}

// ─── 3D 运行时句柄 ───
// 由 loadThreeRuntime() 在首次进入漫游时注入。名字与原来的 import 绑定保持一致，
// 这样下面 30 多处 THREE.xxx / new Roamer() / buildScene() 的调用完全不用改。
let THREE = null, EffectComposer = null, RenderPass = null, UnrealBloomPass = null;
let buildScene = null, Roamer = null;

// ═══ 静态数据库（统一懒加载，见 lazy-db.js）═══
// 坐标库（64KB）与全景库（26KB）已按省分片，走 spot-shards.js，不再整库下。
// 简介库不走这里：它 680KB，按省切成 34 片（一省一片，见 desc-shard.js），
// 列表与详情只取当前省那 6~40KB，只有搜索的正文匹配才拉整库。
// 拼音索引（66KB，只在输入英文时加载），支持 gugong / bdlg 这类输入
const PINYIN_DB = lazyDB(() => import('./pinyin-db.js'), m => m.PINYIN_DB);

// ═══ 景点真实简介（维基词条首段静态库）优先，手写 d 字段作为回退 ═══
// 同名景点（西湖/象鼻山/世界之窗）在库里是「省|市|名」分开存的，
// 这里给每个 spot 对象预先绑好自己的键，省得每个调用点都手工传省市。
// 简介库和坐标库共用同一套键（都按「省|市|名」分城存），所以只绑一次。
const SPOT_KEY = new WeakMap();
// 地区数据是异步到的（见 china-data-lite.js），所以绑键也不能在模块顶层做，
// 由 ensureData() 在数据到齐后调一次（重复调用无害，WeakMap 会覆盖成同一个值）。
function bindSpotKeys() {
  for (const p of PROVINCES) {
    for (const c of p.cities) {
      for (const s of c.spots) SPOT_KEY.set(s, spotDescKey(p.n, c.n, s.n));
    }
  }
}

// 地区数据是否已到齐。到齐前路由事件一律忽略（欢迎页上没有可路由的层级）。
// 分两级：dataReady = 省/市目录已到（省、市两级可渲染可路由）；spotsReady = 完整
// 景点表已到（景点层、搜索、景点直达才需要，见 ensureSpots）。
let dataReady = false;
let spotsReady = false;
async function ensureData() {
  if (dataReady) return;
  await loadProvinces();     // 并发调用共用同一个 Promise（见 china-data-lite.js）
  dataReady = true;
}
// 完整景点表：等 9 个 js/data/*.js 到齐并把景点原地填进目录骨架（loadSpots），
// 然后才给景点绑简介/坐标键（SPOT_KEY 只对真景点对象有效）。
async function ensureSpots() {
  if (spotsReady) return;
  await loadSpots();
  dataReady = true;
  if (!spotsReady) {
    bindSpotKeys();
    spotsReady = true;
  }
}
function realDesc(spot) {
  return pickSpotDesc(descGet, SPOT_KEY.get(spot), spot.n, spot.d);
}
function hasRealDesc(spot) {
  return !!pickSpotDesc(descGet, SPOT_KEY.get(spot), spot.n, '');
}
// 坐标：分城键优先，再退到裸名。没坐标的景点详情页不显示小地图。
// 坐标库按省分片，读取前先 coordShardLoad(prov)；prov 是省份短名（与映射表同口径）。
function coordOf(spot, prov) {
  return pickCoord(k => coordShardGet(prov, k), SPOT_KEY.get(spot), spot.n);
}
// 卡片摘要：取首句、限长，避免长段落撑破卡片
function shortDesc(spot, max = 44) {
  let t = tidySpace(realDesc(spot));
  const stop = t.indexOf('。');
  if (stop > 12 && stop < max) t = t.slice(0, stop + 1);
  else if (t.length > max) t = t.slice(0, max) + '…';
  return t;
}

// 图片加载骨架屏：加载中显示微光，完成/失败后移除
function markLoading(img) {
  if (!img) return;
  img.classList.add('skel');
  const done = () => img.classList.remove('skel');
  img.addEventListener('load', done);
  img.addEventListener('error', done);
}

// ═══ 省/市卡片封面 ═══
// 有实景照片就铺图，渐变底始终垫在下面：图片没下完、404、被网络拦掉时
// 都只是"没换成照片"，不会出现破图或空白的卡片。
function coverHTML(gradient, glyph, url) {
  // 两档宽度交给浏览器挑：1x 屏取 320、1.5x 以上取 640（见 js/img-srcset.js）。
  // 只有本地 WebP 变体才有小档；万一没有，srcset 为空就等于维持单图。
  const set = url ? srcsetOf(url) : '';
  return '<div class="spot-cover">' +
    '<div style="position:absolute;inset:0;background:' + gradient + '"></div>' +
    // img 需要 position:relative 才能压在上面那层绝对定位的渐变底之上
    (url ? '<img alt="" loading="lazy" decoding="async" style="position:relative"' +
      ' src="' + url + '"' +
      (set ? ' srcset="' + set + '" sizes="' + CARD_SIZES + '"' : '') + '>' : '') +
    '<span class="cover-glyph"' + (url ? ' style="display:none"' : '') + '>' + glyph + '</span>' +
    '</div>';
}

function wireCover(card) {
  const img = card.querySelector('.spot-cover img');
  if (!img) return;
  const glyph = card.querySelector('.cover-glyph');
  markLoading(img);
  img.addEventListener('load', () => {
    img.style.display = 'block';
    if (glyph) glyph.style.display = 'none';
  });
  img.addEventListener('error', () => {
    // 320 档缺失/损坏时先退回 640 再试一次（旧版 Pages 缓存里还没有小档）
    if (dropSrcset(img)) return;
    img.remove();
    if (glyph) glyph.style.display = '';
  });
}

// ═══ 详情页封面：桌面走 3:1 宽幅 WebP，窄屏 / 变体缺失回落原图 ═══
// 弹窗封面 .intro-cover 是 min(720px,94vw)×240px、object-fit:cover 居中裁切；
// 桌面宽度下原图上下约 55% 的像素根本不会上屏，却整张下载（中位 76KB）。
// 宽幅变体（tools/detail_webp.py，img/baike/x.jpg → img/detail/x.webp）只留会显示的中带。
// 变体取不到（旧版 Pages 缓存 / 404）时退回 800px 原图；原图也失败才走 onFail 的渐变底。
// 不用 <picture>：Chromium 对 innerHTML 注入的 <picture> 仍会先按 <img src> 把
// 原图整张拉下来（实测中山陵 127KB 原图 + 33KB 变体一起下 = 更重）。这里直接按
// 当前视口选一条地址，失败再换回原图。
function introCoverSrc(url) {
  const dv = detailVariant(url);
  return (dv && window.matchMedia('(min-width: 640px)').matches) ? dv : url;
}
function introCoverHTML(spotName, url) {
  return '<img src="' + introCoverSrc(url) + '" data-orig="' + url
    + '" alt="' + spotName + '" referrerpolicy="no-referrer">';
}
function wireIntroCover(coverEl, spotName, onFail) {
  const img = coverEl.querySelector('img');
  if (!img) return;
  markLoading(img);
  img.addEventListener('error', function onErr() {
    const orig = img.getAttribute('data-orig') || '';
    const cur = img.getAttribute('src') || '';
    // 失败的是宽幅变体（src 已换成 img/detail/…）：退回 800px 原图
    if (orig && cur !== orig) {
      img.removeEventListener('error', onErr);
      img.src = orig;
      wireIntroCover(coverEl, spotName, onFail);
      return;
    }
    if (onFail) onFail();
  });
}

// 图集 3 格：每格宽 = (min(720px, 94vw) − 左右 padding 56px − 2×10px gap) / 3
const GALLERY_SIZES =
  '(max-width: 760px) calc((94vw - 76px) / 3), ' +
  '215px';

// ═══ 省市文案 ═══
// 省市两级都用 js/data/*.js 里手写的那一句（"燕晋咽喉，赵州桥。"），同一来源。
// 省份以前优先读 region-desc-db.js 的维基首段，手写句只当兜底 —— 结果是 34 张
// 省卡和省份层横幅全变成被截到 40 字、断在半句上的行政套话
// （"北京市，简称「京」，旧称「北平」，是中华人民共和国首都及直辖市，也是中国的政治…"），
// 而城市卡却是"东方威尼斯，园林之城。"，两层风格割裂；进省还得多等一次 9KB 请求
// 才画得出卡片。手写句本来就一个省一句、全都写好了，没有理由不用它。
// 2026-12 起 region-desc-db.js 不再导出、不再加载（词条仍留在 data/region_db.json）。
function provDesc(p) { return p.desc || ''; }
function cityDesc(c) { return c.desc || ''; }
// 横幅/卡片用的短版：取首句并限长
function tagline(t, max = 36) {
  t = (t || '').replace(/\s+/g, '');
  const stop = t.indexOf('。');
  if (stop > 10 && stop < max) return t.slice(0, stop + 1);
  return t.length > max ? t.slice(0, max) + '…' : t;
}

// ═══ 主视觉横幅：完全由当前层级决定 ═══
// 以前「全国」这一档只写在 renderHome() 里，而回到全国有两条路径
// （面包屑点「全国」、浏览器后退到 #/）只调 renderNav()，于是省/市的文案
// 留在屏幕上、34 张省卡却已经铺开：全国页标题写着「东方威尼斯，园林之城。
// 江苏 苏州 · 12 处风景」。三级都收到这里，renderNav 每次渲染写一遍，
// 回退自然回正，也不会再出现"文案和网格各说各的"。
function renderHero() {
  const line = $('#hero-line');
  if (!line) return;
  const dim = 'font-size:14px;color:var(--ink-dim)';
  if (nav.level === 'city' && nav.prov) {
    line.innerHTML = tagline(provDesc(nav.prov), 44)
      + '<br><span style="' + dim + '">' + nav.prov.n + ' · ' + nav.prov.cities.length + ' 市</span>';
  } else if (nav.level === 'spot' && nav.prov && nav.city) {
    line.innerHTML = tagline(cityDesc(nav.city), 44)
      + '<br><span style="' + dim + '">' + nav.prov.n + ' ' + nav.city.n + ' · '
      + nav.city.spots.length + ' 处风景</span>';
  } else {
    const st = stats();
    line.innerHTML = '把白天的自己寄存在门口，<br>进来走一圈。<br><span style="' + dim
      + ';letter-spacing:1px">已收录 ' + st.provinces + ' 省 · ' + st.cities + ' 市 · '
      + st.spots + ' 处风景</span>';
  }
}
const MOOD_EMOJI = ['', '😭', '😔', '😐', '🙂', '😄'];
const MOOD_COLOR = ['', 0x7a9ac9, 0x8fb8c9, 0xb8b8a8, 0xd3b98a, 0xf0c86a];

// 导航状态：{ level: 'prov'|'city'|'spot', prov?, city? }
let nav = { level: 'prov' };
// 下一次 renderNav 的焦点落点（消费一次即清空）。null = 不因渲染动焦点。
//   { key: null }  → 落在新列表第一张卡（下钻：用户就是来挑的）
//   { key: 'c:苏州' } → 精确落回那张卡（上行：从哪来回哪去）
// 不设它时，renderNav 只做「同层重绘的焦点还原」，不主动改焦点。
let navFocus = null;
// 上一次播报的层级文案：同层重绘（简介分片到货）不该再念一遍
let lastNavAnnounce = '';
// 分享链接里带了景点（#/省/市/景点）时先记下来，等对应层级渲染完再弹详情
let pendingSpot = null;
// 下一次写地址栏要不要新增一条历史。用户主动跳转置 true，程序化回写保持 false。
let hashPush = false;
// 最近一次「已处理/已写入」的地址：后退时 popstate 与 hashchange 会各来一次，
// 地址没变就说明是同一动作的第二个事件。
let lastLocHash = null;
// 路由换层时顺手关详情会置位：dialog:close 看到它就别再回写地址/退历史。
let routeClosing = false;

function toast(msg, ms = 2600) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast._tm);
  toast._tm = setTimeout(() => { t.hidden = true; }, ms);
}

// ═════════ 登录屏粒子 ═════════
// 这是全站面积最大的一处持续动效：整屏 110 个点在漂，用户进门第一眼就是它。
// 系统开了「减少动效」时只铺一帧静态星空——视觉不塌，但不再逐帧推进；
// 中途改系统设置也即时生效（matchMedia change），不必刷新。
const RM_REDUCE = matchMedia('(prefers-reduced-motion: reduce)');
let gateRaf = 0;
let gateSync = null;      // 当前的「按偏好重排」入口，供 change 监听调用
let gateResize = null;    // 上一轮的 resize 回调，登出重进时先摘掉

function startGateParticles() {
  const cv = $('#gate-particles');
  const g = cv.getContext('2d');
  let W, H, pts = [], t = 0;
  function resize() {
    W = cv.width = innerWidth; H = cv.height = innerHeight;
    pts = Array.from({ length: 110 }, () => ({
      x: Math.random() * W, y: Math.random() * H,
      r: Math.random() * 1.8 + 0.4,
      vy: -(Math.random() * 0.25 + 0.06),
      vx: (Math.random() - 0.5) * 0.12,
      a: Math.random() * 0.5 + 0.15, ph: Math.random() * Math.PI * 2,
    }));
  }
  // 画一帧。advance=false 时不推进位置、也不走时间轴，用于静态星空：
  // 同样的输入永远画出同样的画面，画布不会自己变。
  function paint(advance) {
    if (advance) t += 0.016;
    g.clearRect(0, 0, W, H);
    const grd = g.createLinearGradient(0, 0, 0, H);
    grd.addColorStop(0, '#0b1216'); grd.addColorStop(0.6, '#0b100f'); grd.addColorStop(1, '#12100c');
    g.fillStyle = grd; g.fillRect(0, 0, W, H);
    for (const p of pts) {
      if (advance) {
        p.y += p.vy; p.x += p.vx;
        if (p.y < -4) { p.y = H + 4; p.x = Math.random() * W; }
      }
      const tw = p.a + Math.sin(t * 2 + p.ph) * 0.18;
      g.beginPath(); g.arc(p.x, p.y, p.r, 0, Math.PI * 2);
      g.fillStyle = 'rgba(211,185,138,' + Math.max(0.04, tw) + ')'; g.fill();
    }
  }
  function frame() {
    if ($('#gate').hidden) { gateRaf = 0; return; }
    gateRaf = requestAnimationFrame(frame);
    paint(true);
  }
  function sync() {
    cancelAnimationFrame(gateRaf); gateRaf = 0;
    if (RM_REDUCE.matches) { paint(false); return; }
    frame();
  }

  resize();
  if (gateResize) removeEventListener('resize', gateResize);
  gateResize = () => { resize(); if (RM_REDUCE.matches) paint(false); };
  addEventListener('resize', gateResize);
  gateSync = sync;
  sync();
}

// 系统「减少动效」开关中途变化时立刻跟上；只注册一次。
RM_REDUCE.addEventListener('change', () => {
  if ($('#gate').hidden || !gateSync) return;
  gateSync();
  // 兜底：个别环境（含 CDP 的媒体模拟）会在 matches 更新之前就把 change 派发下来，
  // 这一下会按旧值把画面停在静态帧，而且不会再有第二次事件 —— 下一帧再校一次，
  // 该动却没动就重排一遍。正常时序下这里只是多判一次，不会重复启动循环。
  requestAnimationFrame(() => {
    if (!$('#gate').hidden && gateSync && !gateRaf && !RM_REDUCE.matches) gateSync();
  });
});

function show(id) {
  for (const s of ['#gate', '#home', '#stage']) $(s).hidden = (s !== id);
}

// ═══ 卡片统一入口（省 / 市 / 景点三层共用）═══
// 三层列表原来是三份几乎一样的建卡代码，各写各的事件绑定；
// 收敛到这里之后，键盘可达性只补一次就三层都有。
//
// 为什么必须补键盘：卡片是 <div>，浏览器默认不给它 tabindex，
// Tab 键会直接跳过整个网格 —— 不用鼠标就完全进不去任何一层。
let cardDescSeq = 0;      // aria-describedby 目标的 id 序号（每张卡各自唯一）

function addCard(grid, { html, label, key, onOpen, cover = false, priority = false }) {
  const card = document.createElement('div');
  card.className = 'spot-card';
  card.innerHTML = html;
  card.setAttribute('role', 'button');
  card.setAttribute('tabindex', '0');
  if (label) card.setAttribute('aria-label', label);
  // 卡片上印着的两行字（类型标签、一句话简介）原本对读屏用户**不存在**：
  // role=button 的可访问名被 aria-label 整个顶掉，Tab 过去只念「拙政园，查看详情」，
  // 而明眼人正是靠这行摘要决定点不点 —— 键盘/读屏用户只能逐个点开才知道是什么。
  // 挂到 aria-describedby 上：名字保持短，屏幕上写的内容不再丢。
  // 标签若已经出现在名字里（省卡的「省会 北京」）就不重复念。
  const tagEl = card.querySelector('.spot-body .tag');
  const pEl = card.querySelector('.spot-body p');
  const descIds = [];
  const labelText = label || '';
  for (const el of [tagEl, pEl]) {
    if (!el) continue;
    const txt = el.textContent.trim();
    if (!txt) continue;
    if (el === tagEl && labelText.indexOf(txt) >= 0) continue;
    el.id = 'card-desc-' + (++cardDescSeq);
    descIds.push(el.id);
  }
  if (descIds.length) card.setAttribute('aria-describedby', descIds.join(' '));
  // 卡片身份（p:省 / c:市 / s:景点）。列表整块重绘后要按它把焦点还回去：
  // 简介分片到货、换完封面都会重画一次，键盘用户正在挑卡时被重画就等于丢焦点。
  if (key) card.dataset.navKey = key;
  if (cover) wireCover(card);
  if (priority) {
    // 首屏前几张是 LCP 元素，标记为高优先级，别让 lazy 拖慢首屏
    const img = card.querySelector('.spot-cover img');
    if (img) {
      img.loading = 'eager';
      img.setAttribute('fetchpriority', 'high');
    }
  }
  card.addEventListener('click', onOpen);
  card.addEventListener('keydown', e => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();      // 空格默认会滚动页面
      onOpen();
    }
  });
  grid.appendChild(card);
  return card;
}

// 把焦点放到列表里：key 为空 → 第一张；给了 key → 必须精确命中，找不到就什么都不做
//（同层重绘后那张卡可能已经不在了，这时宁可留在原地，也别把人挪到别的卡上）。
// scroll=true 只用于「用户主动换了层」：把落点滚到视口中间，让人一眼看到列表；
// 还原焦点时不滚，用户看哪儿就还在哪儿。
function focusGridCard(grid, key, scroll) {
  const cards = grid.querySelectorAll('.spot-card');
  if (!cards.length) return;
  let el = null;
  if (key) {
    for (const c of cards) if (c.dataset.navKey === key) { el = c; break; }
    if (!el) return;
  } else {
    el = cards[0];
  }
  el.focus({ preventScroll: true });
  if (scroll) el.scrollIntoView({ block: 'center', inline: 'nearest' });
}

// 层级变化时给读屏播一句「现在在哪一层、有多少条」。
// 网格是整块换掉的，视觉上有横幅，读屏这边原本是一片沉默。
// 只在文案真的变了才写（同层重绘重复写同一个词也可能被念第二遍）。
function announceNav() {
  const el = $('#nav-status');
  if (!el) return;
  const text = (nav.level === 'city' && nav.prov)
    ? nav.prov.n + ' · 共 ' + nav.prov.cities.length + ' 个城市'
    : (nav.level === 'spot' && nav.prov && nav.city)
      ? nav.prov.n + ' ' + nav.city.n + ' · 共 ' + nav.city.spots.length + ' 处景点'
      : '全国 · 共 ' + PROVINCES.length + ' 个省级行政区';
  if (text === lastNavAnnounce) return;
  lastNavAnnounce = text;
  el.textContent = text;
}

// ═════════ 主页：三级导航 ═════════
function renderHome() {
  const user = store.data.user;
  $('#user-name').textContent = user.name;
  $('#user-title').textContent = titleFor(store.data.footprints.length);
  $('#hero-greet').textContent = greetingFor(new Date().getHours());
  const st = stats();
  renderHomeStats(st);
  nav = { level: 'prov' };          // 横幅文案由 renderNav → renderHero 按层级写
  renderNav();
  renderTimeline();
}

// ── 首页数据条：数字在构建期算好（tools/build_home_stats.mjs）──
// 原来这里 load 三个懒加载库再把数字数出来，首屏就白拉约 970KB
// （图库 120KB + 图组 239KB + 简介库 614KB），而它们真正用得上是在景点层。
function renderHomeStats(st) {
  const box = $('#hero-stats');
  if (!box) return;
  const s = HOME_STATS;
  box.innerHTML = [
    ['实景照片', s.photos + ' 张'],
    ['景点专属图', s.exclusive + ' 张'],
    ['多图景点', s.gallery + ' 处'],
    ['真实简介', s.desc + ' 条'],
    ['覆盖省市', st.provinces + ' 省 / ' + st.cities + ' 市'],
  ].map(([k, v]) => '<div class="stat-cell"><b>' + v + '</b><span>' + k + '</span></div>').join('');
}

// 从城市网格下钻到某市的景点列表。景点表（js/data/*.js）此时可能还没下——
// 省/市目录只有每市景点数。先下完再换层；等下过程中用户点了别处（nav 被换掉）
// 就作废，不把人从正在看的地方拽走。已就绪时同步切换（原来的一步到位）。
//
// 慢网下这一步要下 183KB raw（gzip 45KB）。以前点了没有任何反馈：卡片不动、
// 读屏不播报，用户以为没点上再点第二座城市 —— 两次回调拿的是同一个 loadSpots
// Promise，先点的先跑并把 nav 换掉，后点的那次被 `nav !== from` 当成"用户走了"
// 静默丢弃，打开的永远是第一座城。现在：被点的卡立刻进加载态（aria-busy +
// 「加载中…」）并由 #nav-status 播报；连点用 cityOpenSeq 取最后一次；
// 成功、作废、失败都把加载态清干净。
let cityOpenSeq = 0;

function setCityBusy(key, on) {
  const card = [...document.querySelectorAll('#spot-grid .spot-card')]
    .find(el => el.dataset.navKey === key);
  if (!card) return;
  card.classList.toggle('is-loading', on);
  if (on) card.setAttribute('aria-busy', 'true');
  else card.removeAttribute('aria-busy');
  const ent = card.querySelector('.spot-enter');
  if (ent) ent.textContent = on ? '加载中…' : '查看 →';
}

function clearCityBusy() {
  document.querySelectorAll('#spot-grid .spot-card.is-loading').forEach(card => {
    card.classList.remove('is-loading');
    card.removeAttribute('aria-busy');
    const ent = card.querySelector('.spot-enter');
    if (ent) ent.textContent = '查看 →';
  });
}

function openCitySpots(p, c) {
  if (spotsReady) {
    cityOpenSeq++;
    hashPush = true; navFocus = { key: null };
    nav = { level: 'spot', prov: p, city: c };
    renderNav();
    return;
  }
  const from = nav;
  const seq = ++cityOpenSeq;
  clearCityBusy();
  setCityBusy('c:' + c.n, true);
  const st = $('#nav-status');
  if (st) { lastNavAnnounce = ''; st.textContent = '正在加载「' + c.n + '」的景点…'; }
  ensureSpots().then(() => {
    if (seq !== cityOpenSeq) return;        // 之后又点了别的城市：交给最新那次
    clearCityBusy();
    if (nav !== from) return;
    hashPush = true; navFocus = { key: null };
    nav = { level: 'spot', prov: p, city: c };
    renderNav();
  }).catch(() => {
    if (seq !== cityOpenSeq) return;
    clearCityBusy();
    if (nav === from) {
      // 播报位别停在「正在加载…」：复位成当前层级，失败原因由 toast 负责播报
      lastNavAnnounce = '';
      announceNav();
      toast('景点数据没加载下来，检查一下网络再点一次。', 4000);
    }
  });
}

// 面包屑 + 内容区
// 之所以是 async：景点列表要用真实封面，需等图库就绪（约 120KB）。
// 省/市层用本地封面图，不等 —— 首屏关键路径上没有任何图库开销，
// 也不用再等一趟省份简介库（文案就在 js/data 里，随数据一起到）。
let navSeq = 0;          // 渲染令牌：async 渲染期间若用户又切了层级，让旧的那次作废
async function renderNav() {
  const seq = ++navSeq;
  const grid = $('#spot-grid');
  // 这一次渲染为什么要动焦点，以及原来焦点在哪张卡上。
  //   focusTo：调用方（下钻/上行/搜索结果/前进后退）指定的落点，消费一次即清空
  //   restoreKey：没有指定落点时，若焦点正落在某张卡上（简介分片到货、封面重画
  //     会整块重绘），重绘后按 navKey 把焦点还回同一张卡 —— 以前这里一重画，
  //     键盘用户就被扔回 <body>，正在挑的景点也没了着落。
  const focusTo = navFocus;
  navFocus = null;
  const prevCard = document.activeElement && document.activeElement.closest
    ? document.activeElement.closest('.spot-card') : null;
  const restoreKey = prevCard && grid.contains(prevCard) ? prevCard.dataset.navKey : null;
  if (nav.level === 'spot' && !spotImagesReady(nav.prov.n)) {
    // 冷缓存下要等本省那片主图索引（单片约 2~8KB）。给一个延迟 300ms 才出现的弱提示：
    // 快的情况根本察觉不到，慢的时候用户至少知道在加载而不是卡死。
    const hint = setTimeout(() => { if (seq === navSeq) grid.style.opacity = '0.4'; }, 300);
    // 先不动已渲染的旧网格，等库到了再一次性替换，避免中间夹一屏占位图
    await loadSpotImages(nav.prov.n);
    clearTimeout(hint);
    // 等待期间用户可能已经点回上层 —— 这时本次渲染过期，交给新的那次处理
    if (seq !== navSeq) { grid.style.opacity = ''; return; }
    grid.style.opacity = '';
  }
  // 面包屑
  const bc = $('#breadcrumb');
  const crumbs = ['<a data-go="prov">全国</a>'];
  if (nav.level !== 'prov') crumbs.push(' › <a data-go="prov">' + nav.prov.n + '</a>');
  if (nav.level === 'spot') crumbs.push(' › <a data-go="city">' + nav.city.n + '</a>');
  bc.innerHTML = crumbs.join('');
  // 面包屑是 <a> 但没有 href（靠 JS 路由），默认不可聚焦 —— 补上键盘入口
  bc.querySelectorAll('a').forEach(a => {
    const go = () => {
      const g = a.dataset.go;
      // 从哪一层退回来，就落回那一层代表当前视图的那张卡：
      // 在苏州的景点列表点「苏州」→ 回城市列表并落在「苏州」那张；点「全国」→ 落在「江苏」那张
      const target = g === 'city'
        ? { level: 'city', city: nav.city && nav.city.n }
        : { level: 'prov' };
      navFocus = { key: focusKeyFor(
        { level: nav.level, prov: nav.prov && nav.prov.n, city: nav.city && nav.city.n }, target) };
      if (g === 'prov') nav = { level: 'prov' };
      else if (g === 'city') nav = { level: 'city', prov: nav.prov };
      renderNav();
    };
    a.setAttribute('role', 'link');
    a.setAttribute('tabindex', '0');
    a.addEventListener('click', go);
    a.addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); go(); }
    });
  });

  grid.innerHTML = '';

  // 横幅跟着这次渲染一起写：网格换成哪一级，标题就是哪一级（含回退到全国）
  renderHero();

  // 景点主图索引的预热点就在这一层：省网格用不到它（省卡封面走 img/cover/），
  // 再下一层的景点列表却要用它画主图。挪到「进到城市层」既留够一次点击的提前量，
  // 又不会让只在全国列表上翻两眼、甚至立刻关掉页面的人白付这份流量。
  // 只预热当前省那一片（约 2~8KB），不再整库下全国 1865 条。
  if (nav.level === 'city') warmUpSpotImages(nav.prov.n);

  if (nav.level === 'prov') {
    // 省份网格
    PROVINCES.forEach((p, i) => {
      addCard(grid, {
        html: coverHTML(p.cover, p.c, PROV_COVER[p.n]) +
          '<div class="spot-body"><h3>' + p.n + '</h3><span class="tag">省会 ' + p.cap + '</span>' +
          '<p>' + tagline(provDesc(p), 40) + '</p><div class="spot-meta"><span>下辖 <b>' + p.cities.length + '</b> 市</span>' +
          '<span class="spot-enter">进入 →</span></div></div>',
        label: p.n + '，省会 ' + p.cap + '，进入城市列表',
        key: 'p:' + p.n,
        cover: true,
        priority: i < 4,
        // 下钻新增一条历史；面包屑上行/关详情走替换，历史里只留「进来过哪几层」
        onOpen: () => {
          hashPush = true;
          navFocus = { key: null };        // 键盘/屏幕阅读器：焦点跟进新列表
          nav = { level: 'city', prov: p };
          renderNav();
        },
      });
    });
  } else if (nav.level === 'city') {
    // 城市网格
    nav.prov.cities.forEach((c, i) => {
      addCard(grid, {
        html: coverHTML(c.cover, c.n.charAt(0), CITY_COVER[nav.prov.n + '|' + c.n]) +
          '<div class="spot-body"><h3>' + c.n + '</h3><span class="tag">' + nav.prov.n + '</span>' +
          '<p>' + tagline(cityDesc(c), 40) + '</p><div class="spot-meta"><span><b>' + c.spots.length + '</b> 处风景</span>' +
          '<span class="spot-enter">查看 →</span></div></div>',
        label: c.n + '，' + c.spots.length + ' 处风景，查看景点',
        key: 'c:' + c.n,
        cover: true,
        priority: i < 4,
        onOpen: () => openCitySpots(nav.prov, c),
      });
    });
  } else {
    // 景点列表
    nav.city.spots.forEach((s, i) => {
      const typeInfo = SPOT_TYPE[s.t] || SPOT_TYPE.park;
      const isPro = PRO_SCENES[nav.city.n + '|' + s.n];
      const card = addCard(grid, {
        html: '<div class="spot-cover"><img alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" data-img="' + encodeURIComponent(s.n) + '"><span class="cover-glyph">' + s.n.charAt(0) + '</span></div>' +
          '<div class="spot-body"><h3>' + s.n + '</h3><span class="tag">' + typeInfo.label + (isPro ? ' · 精游' : '') + '</span>' +
          '<p>' + shortDesc(s) + '</p><div class="spot-meta"><span>' + nav.city.n + '</span>' +
          '<span class="spot-enter">详情 →</span></div></div>',
        label: s.n + '，查看详情',
        key: 's:' + s.n,
        priority: i < 4,
        onOpen: () => openSpot(nav.prov, nav.city, s, true),
      });
      const img = card.querySelector('img');
      markLoading(img);
      const custom = store.getCover(nav.prov.n + nav.city.n + s.n) || store.getCover(nav.city.n + s.n);
      const full = custom || getSpotCover(s.n, nav.prov.n, s.t, SPOT_KEY.get(s));
      // 卡片图只有 170px 高，没必要吃 800px 的原图（中位 84KB）：
      // 走 640 宽 WebP 变体（tools/card_webp.py），整层卡片图约 -46%。
      // 变体取不到时 robustImg 回落原图 —— 旧版 Pages 缓存 / 变体被误删都只是
      // 多一次请求，不会留空框。自选封面（用户自己的图）不做二次加工。
      const coverUrl = custom ? full : getSpotCardCover(s.n, nav.prov.n, s.t, SPOT_KEY.get(s));
      img.setAttribute('data-src', coverUrl);
      // 与省/市卡同一套：1x 屏取 320 档、1.5x 以上取 640 档（js/img-srcset.js）
      const set = custom ? '' : srcsetOf(coverUrl);
      if (set) {
        img.setAttribute('srcset', set);
        img.setAttribute('sizes', CARD_SIZES);
      }
      img.src = coverUrl;
      robustImg(img, () => { img.style.display = 'none'; }, coverUrl === full ? '' : full);
      img.addEventListener('load', () => { img.style.display = 'block'; card.querySelector('.cover-glyph').style.display = 'none'; });
      if (i < 4) { img.loading = 'eager'; img.setAttribute('fetchpriority', 'high'); }
    });
  }
  syncHash();
  // 焦点：换了层就落到新列表（下钻第一张 / 上行回原来的那张）；没换层只是重绘，
  // 就把焦点还给原来那张卡。两条都不命中时保持现状，不主动抢用户的焦点。
  if (focusTo) focusGridCard(grid, focusTo.key, true);
  else if (restoreKey) focusGridCard(grid, restoreKey, false);
  announceNav();
  // 简介分片异步就绪后，用真实简介重绘一次卡片。
  //
  // 只在景点层拉，而且只拉「当前这一省」那一片（一省一片，6~40KB）：
  //   · 省/市两级的文案是 js/data 里手写的那一句（provDesc / cityDesc），用不上景点简介
  //   · 景点层一屏十几张卡片，全部是同一个省的景点，整库那 680KB 里 90% 用不到
  //   · 以前不区分层级，进站（还在省份网格）就把整库拉下来，到货后再把同样的
  //     34 张省卡原样重绘一遍 —— 一次 590KB 的空转，还跟省卡封面抢带宽
  // 搜索和详情弹窗各自负责加载：搜索拉整库，详情只拉该景点所在的省。
  if (nav.level === 'spot' && !descTried(nav.prov.n)) {
    const want = nav.prov.n;
    loadProvDesc(want).then(() => {
      // 加载期间用户可能已经点回省市层，或换到了别的省：这时重绘纯属空转，
      // 换了省则由那一次渲染自己发起对应的分片请求
      if (nav.level !== 'spot' || nav.prov.n !== want) return;
      // 分片没下来（弱网）就保持手写文案，不做无意义重绘
      if (!descHas(want)) return;
      renderNav();
    });
  }
}

// 首屏画一页，剩下的靠底部按钮展开。原来 slice(0,30) 是硬截断：四五十枚足迹的
// 用户看到「共 46 枚」却只有 30 条，更早的那些既看不见也删不掉，界面也不提一句。
let tlShown = TL_PAGE;

function renderTimeline(opts) {
  const box = $('#timeline');
  const foot = $('#tl-footer');
  const fps = store.data.footprints.slice().reverse();
  $('#fp-count').textContent = fps.length ? '共 ' + fps.length + ' 枚足迹' : '';
  if (!fps.length) {
    tlShown = TL_PAGE;          // 删空之后重新从一页起算，下次进来不会一屏全空带个空按钮
    foot.hidden = true;
    // 空态文案不是列表项：role="list" 下塞一个非 listitem 的 div，读屏会报
    // 「列表结构损坏」（axe aria-required-children）。空态时先摘掉列表角色，
    // 有足迹时再挂回来（HTML 里初始也不写死 role="list"）。
    box.removeAttribute('role');
    box.innerHTML = '<div class="tl-empty">还没有足迹。选个景点，进入 3D 漫游，按 E 留下第一枚。</div>';
    return;
  }
  box.setAttribute('role', 'list');
  const page = timelinePage(fps.length, tlShown);
  box.innerHTML = '';
  fps.slice(0, page.shown).forEach((f, idx) => {
    const d = new Date(f.ts);
    const day = (d.getMonth() + 1) + '月' + d.getDate() + '日';
    const clock = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
    const spotName = f.spotName || f.spot;
    const item = document.createElement('div');
    item.className = 'tl-item';
    item.setAttribute('role', 'listitem');
    const loc = [f.prov, f.city, f.spotName].filter(Boolean).join(' · ') || f.spot;
    item.innerHTML =
      '<div class="tl-when">' + day + '<br>' + clock + '</div>' +
      '<div class="tl-main"><span class="tl-spot">' + spotName + ' ' + MOOD_EMOJI[f.mood] + '</span>' +
      '<div class="tl-text"></div><div class="tl-place">' + loc + ' · ' + (f.place || '') + '</div></div>' +
      '<div class="tl-side"><span class="score">' + f.score + ' 分</span>' +
      '<button class="tl-del" type="button" title="抹去这枚足迹">×</button></div>';
    item.querySelector('.tl-text').textContent = f.text || '（什么也没写，就站了一会儿）';
    const del = item.querySelector('.tl-del');
    // 一屏往往排着好几枚足迹，按钮文字却都是「×」：读屏念出来是一串
    // 「× 按钮」，用户根本不知道抹的是哪一条。可访问名里补上景点与时间。
    del.setAttribute('aria-label', '抹去「' + spotName + '」' + day + ' ' + clock + ' 的足迹');
    del.addEventListener('click', () => {
      store.removeFootprint(f.id);
      renderTimeline();
      // 整块重画会把按钮连同焦点一起删掉，焦点掉回 <body>，Tab 得从页首重来。
      // 落到同一位置的下一条；删的是最后一条就退到上一条；删空了落到空态文案。
      const left = box.querySelectorAll('.tl-del');
      if (left.length) left[Math.min(idx, left.length - 1)].focus({ preventScroll: true });
      else {
        const empty = box.querySelector('.tl-empty');
        if (empty) { empty.tabIndex = -1; empty.focus({ preventScroll: true }); }
      }
      toast('已抹去「' + spotName + '」这枚足迹');
    });
    box.appendChild(item);
  });

  // 剩下的如实说出来，别让「共 46 枚」和屏幕上的 30 条打架
  if (page.rest > 0 && foot) {
    foot.hidden = false;
    foot.querySelector('.tl-more-label').textContent = page.rest + ' 枚更早的足迹';
    foot.querySelector('.tl-more').setAttribute('aria-label',
      '展开更早的足迹，还有 ' + page.rest + ' 枚');
  } else if (foot) {
    foot.hidden = true;
  }

  // 点完按钮它自己就没了，焦点不能跟着掉回 <body>：交给刚补出来的那一条。
  // 不用 preventScroll：新内容是插在按钮上方的，不滚过去用户根本看不见。
  if (opts && opts.focusAt != null) {
    const btns = box.querySelectorAll('.tl-del');
    const target = btns[Math.min(opts.focusAt, btns.length - 1)];
    if (target) target.focus();
  }
}

// 展开更早的足迹：一次一页，展开到尽头按钮自动收起（footer 由 renderTimeline 收）
const tlMoreBtn = $('#tl-footer .tl-more');
if (tlMoreBtn) {
  tlMoreBtn.addEventListener('click', () => {
    const page = timelinePage(store.data.footprints.length, tlShown);
    tlShown = page.next;
    renderTimeline({ focusAt: page.shown });
    toast('已展开更早的足迹，现在显示 ' + page.next + ' 枚');
  });
}

// ═════════ 搜索（实时 + 类型/省市筛选 + 关键词高亮）═════════
let searchType = 'all';      // all | spot | city | prov
let searchProv = '';         // '' = 全国
let searchTimer = null;
let searchSig = '';          // 当前面板上那版结果的指纹（判断后台补版要不要重绘）
let descPassTimer = null;    // 正文匹配补版的定时器（面板静置后才拉整库）

function escHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
// 关键词高亮（在已转义的文本上标记，避免注入）
function markHit(text, q) {
  const t = escHtml(text);
  if (!q) return t;
  const eq = escHtml(q);
  const i = t.toLowerCase().indexOf(eq.toLowerCase());
  if (i < 0) return t;
  return t.slice(0, i) + '<mark>' + t.slice(i, i + eq.length) + '</mark>' + t.slice(i + eq.length);
}

// ═══ 搜索结果的无障碍层 ═══
// 结果面板每次搜索都 innerHTML 整块重建，这里的三件事都围绕这个事实：
//   1) 结果项原来是纯 <div>，只能点。键盘用户敲完关键词就断在这儿了。
//   2) 焦点会在重建时被一起删掉（掉回 <body>，Tab 从文档开头重来），要还回去。
//   3) 条数改成常驻的 live region 播报，别指望挂在被替换掉的节点上。
function hitLabel(r) {
  const kind = r.type === 'prov' ? '省份' : r.type === 'city' ? '城市' : '景点';
  return String(r.label).replace(/（[省市]）$/, '') + '，' + kind + '，' +
    (r.sub || '') + (r.tag ? ' · ' + r.tag : '');
}

function setSearchStatus(text) {
  const el = $('#search-status');
  if (el) el.textContent = text;
}

// 重建前记住焦点落在哪个筛选/结果上，重建后按同样的身份找回来
function searchFocusMark(box) {
  const a = document.activeElement;
  if (!a || !box.contains(a)) return null;
  if (a.classList.contains('sr-chip')) return { chip: a.dataset.type };
  if (a.id === 'sr-prov') return { prov: true };
  if (a.classList.contains('sr-item')) return { item: +a.dataset.idx };
  return null;
}
function restoreSearchFocus(box, mark) {
  if (!mark) return;
  let el = null;
  if (mark.chip) el = box.querySelector('.sr-chip[data-type="' + mark.chip + '"]');
  else if (mark.prov) el = box.querySelector('#sr-prov');
  else if ('item' in mark) el = box.querySelector('.sr-item[data-idx="' + mark.item + '"]');
  // 换筛选后原来的第 N 条可能不存在了，退回输入框，别把焦点丢在 <body> 上
  (el || $('#search-input')).focus();
}

function openSearchHit(r) {
  const box = $('#search-results');
  box.classList.remove('show');
  $('#search-input').value = '';
  setSearchStatus('');
  // 搜索结果同样是用户主动进入，各层都要留一条历史
  if (r.type === 'prov') {
    hashPush = true; navFocus = { key: null };
    nav = { level: 'city', prov: r.prov }; renderNav();
  } else if (r.type === 'city') {
    hashPush = true; navFocus = { key: null };
    nav = { level: 'spot', prov: r.prov, city: r.city }; renderNav();
  } else { openSpot(r.prov, r.city, r.spot, true); }
}

// ═══ 搜索的取数策略：先出「手上就有的命中」，再补「要下载的命中」 ═══
//
// 名称 / 城市 / 省份都在本地 china-data 里（进站就绪，零请求），
// 只有「正文提到」这类命中要靠简介库 —— 分片状态下就是 34 片、整库约 680KB。
//
// 旧实现把「有没有结果」整个压在整库到货上：第一次搜索必须先下完整库才渲染，
// 于是哪怕用户只是敲了个景点名（本地数据里明明立刻能命中），也要干等下载。
// 1Mbps + 150ms 实测首条结果 5.8s，慢网下十几秒，期间面板一片空白。
//
// 现在分两段：
//   1) 立刻用手上有的数据出一版（名称命中一条不少，正文命中「已有几片算几片」）
//   2) 整库 / 拼音索引到货后重算一次，结果有变（多出正文命中）才重绘
// 第 2 步用指纹比对：结果一样就一个 DOM 都不动，免得焦点和滚动位置白跳一次；
// 不一样时先记住焦点与滚动位置，重绘后按原样还回去。
function searchSignature(results) {
  return results.length + '#' + results.slice(0, 40).map(r => r.rank + r.type + r.label).join('|');
}

function computeSearch(q, pyReady) {
  const ascii = /^[a-z\s]+$/i.test(q);
  const qq = q.toLowerCase().replace(/\s+/g, '');
  // 全拼前缀/包含，或首字母完全匹配（"gg" 不是 "gugong" 的子串，得单独判）
  const pyHit = name => {
    if (!ascii || !pyReady || !qq) return false;
    const v = PINYIN_DB.get(name);
    if (!v) return false;
    const [full, ini] = v.split('|');
    return full.includes(qq) || ini === qq || (qq.length >= 2 && ini.startsWith(qq));
  };
  // 命中采集与排序在 search-core.js（纯函数，可单测）：
  // 名称命中不受条数上限约束，正文命中才按配额收，避免前面的省份用正文
  // 把配额吃光、后面省份"名字对得上"的景点反而搜不到。
  return collectHits(PROVINCES, q, {
    type: searchType,
    prov: searchProv,
    readDesc: realDesc,
    pyHit,
  });
}

function paintSearch(q, results, pending) {
  const box = $('#search-results');
  const shown = results.slice(0, 40);
  const focusMark = searchFocusMark(box);
  const keepScroll = box.scrollTop;
  // 面板开着时还要把「正文匹配还没补齐」说清楚，否则短一截的条数会被当成最终结果
  const more = pending ? '，正文匹配加载中…' : '';
  const trimmed = !pending && results.length > shown.length ? '（显示前 ' + shown.length + '）' : '';

  // 筛选条
  const chips = [
    ['all', '全部'], ['spot', '景点'], ['city', '城市'], ['prov', '省份'],
  ].map(([k, t]) => '<button class="sr-chip' + (searchType === k ? ' on' : '') + '" data-type="' + k +
    '" aria-pressed="' + (searchType === k) + '">' + t + '</button>').join('');
  const provSel = '<select class="sr-select" id="sr-prov" aria-label="限定省份"><option value="">全国</option>' +
    PROVINCES.map(p => '<option value="' + escHtml(p.n) + '"' + (searchProv === p.n ? ' selected' : '') + '>' + escHtml(p.n) + '</option>').join('') +
    '</select>';

  if (!results.length) {
    // 正文还没补进来时不能说「没找到」：名称命中为空不代表真的没有，
    // 只是那几条要靠正文匹配才现形（旧实现正是在这里让用户先看到"没找到"再变出来）
    const empty = pending
      ? '正在检索「' + escHtml(q) + '」…'
      : '没找到「' + escHtml(q) + '」' + (searchProv ? '（限 ' + escHtml(searchProv) + '）' : '') +
        '，换个词试试（已搜 ' + stats().spots + ' 处风景）';
    box.innerHTML = '<div class="sr-filters">' + chips + provSel + '</div>' +
      '<div class="sr-head">' + empty + '</div>';
    bindSearchFilters(box);
    box.classList.add('show');
    setSearchStatus(pending ? '正在检索' : '没找到与 ' + q + ' 相关的景点');
    restoreSearchFocus(box, focusMark);
    searchSig = searchSignature(results);
    return;
  }
  box.innerHTML = '<div class="sr-filters">' + chips + provSel + '</div>' +
    '<div class="sr-head">找到 ' + results.length + ' 条结果' + trimmed + more + '</div>';
  shown.forEach((r, i) => {
    const it = document.createElement('div');
    it.className = 'sr-item';
    it.dataset.idx = i;
    // role=button + tabindex：点得开的东西也必须 Tab 得到、回车敲得开
    it.setAttribute('role', 'button');
    it.setAttribute('tabindex', '0');
    it.setAttribute('aria-label', hitLabel(r));
    it.innerHTML = '<b>' + markHit(r.label, q) + '</b><span>' + escHtml(r.sub) + (r.tag ? ' · ' + escHtml(r.tag) : '') + '</span>';
    it.addEventListener('click', () => openSearchHit(r));
    it.addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openSearchHit(r); return; }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const list = [...box.querySelectorAll('.sr-item')];
        const next = list[i + (e.key === 'ArrowDown' ? 1 : -1)];
        // 从第一条往上退，回到输入框——比一头撞死在列表顶上顺手
        (next || $('#search-input')).focus();
        return;
      }
      if (e.key === 'Escape') { e.preventDefault(); box.classList.remove('show'); $('#search-input').focus(); }
    });
    box.appendChild(it);
  });
  bindSearchFilters(box);
  box.classList.add('show');
  setSearchStatus('找到 ' + results.length + ' 条结果' + (shown.length < results.length ? '，显示前 ' + shown.length + ' 条' : '') +
    (pending ? '，正文匹配加载中' : '，按向下键进入列表'));
  // 后台补版时结果变长：原来聚焦的第 N 条可能没了，就近落在最后一条上，
  // 别把键盘用户一脚踢回输入框
  if (focusMark && 'item' in focusMark && focusMark.item >= shown.length) focusMark.item = shown.length - 1;
  restoreSearchFocus(box, focusMark);
  box.scrollTop = keepScroll;
  searchSig = searchSignature(results);
}

function doSearch() {
  const q = $('#search-input').value.trim();
  const box = $('#search-results');
  if (!q) {
    box.classList.remove('show');
    box.innerHTML = '';
    searchSig = '';
    clearTimeout(descPassTimer);
    setSearchStatus('');
    return;
  }
  // 停在省/市层时只下了省/市目录，还没有 1888 处景点名：先把景点表拉下来
  // （聚焦搜索框时已开始预取，通常到这儿已经好了），到货后按同一关键词再搜。
  if (!spotsReady) {
    if (!box.classList.contains('show') || !/正在检索/.test(box.textContent)) {
      box.innerHTML = '<div class="sr-head">正在检索「' + escHtml(q) + '」…</div>';
      box.classList.add('show');
      setSearchStatus('正在检索');
    }
    ensureSpots().then(() => {
      if ($('#search-input').value.trim() === q) doSearch();
    }).catch(() => {
      if ($('#search-input').value.trim() === q) toast('景点数据没加载下来，检查一下网络再试。', 4000);
    });
    return;
  }
  // 纯英文输入按拼音匹配：手机上常直接敲拼音，且不确定字怎么写。
  // 只有英文才加载拼音索引（66KB），中文搜索不受影响。
  const ascii = /^[a-z\s]+$/i.test(q);
  const pyReady = !ascii || PINYIN_DB.ready();
  paintSearch(q, computeSearch(q, pyReady), !descAllLoaded() || !pyReady);
  ensureSearchData(q, ascii, pyReady);
}

// 后台补齐搜索要用的数据；到货后同一关键词再算一次，结果有变才重绘
//
// 拼音索引只有 66KB、且是「英文输入能不能命中中文名」的前提，立刻补；
// 简介整库 680KB 就不必抢跑 —— 大多数人搜的是名字，看完前几条就点走了，
// 那 680KB 白下。这里等面板静置 DESC_PASS_DELAY 再拉：真要看正文命中的
// 人在这个时间内不会走，拉回来补一版；已经点走的人连请求都不会发。
const DESC_PASS_DELAY = 700;

function ensureSearchData(q, ascii, pyReady) {
  if (ascii && !pyReady) {
    PINYIN_DB.load().catch(() => {}).then(() => {
      if ($('#search-input').value.trim() !== q) return;
      if (!$('#search-results').classList.contains('show')) return;
      const results = computeSearch(q, PINYIN_DB.ready());
      if (searchSignature(results) === searchSig) return;
      paintSearch(q, results, !descAllLoaded());
    });
  }
  clearTimeout(descPassTimer);
  descPassTimer = null;
  if (descAllLoaded()) return;
  descPassTimer = setTimeout(() => {
    descPassTimer = null;
    // 面板已经关了（点走结果 / Esc）就不必再为一次没人看的搜索下 570KB
    if (!$('#search-results').classList.contains('show')) return;
    // 分片失败时 loadShard 会自己吞掉异常（这次没有正文，下次再试），
    // 这里再兜一层，免得任何意外让整轮搜索停在第一版
    loadAllDesc().catch(() => {}).then(() => {
      // 加载期间用户可能改了关键词或清空输入，过期就不重绘
      if ($('#search-input').value.trim() !== q) return;
      if (!$('#search-results').classList.contains('show')) return;
      const results = computeSearch(q, !ascii || PINYIN_DB.ready());
      if (searchSignature(results) === searchSig) return;
      paintSearch(q, results, false);
    });
  }, DESC_PASS_DELAY);
}

function bindSearchFilters(box) {
  box.querySelectorAll('.sr-chip').forEach(b => b.addEventListener('click', () => {
    searchType = b.dataset.type;
    doSearch();
  }));
  const sel = box.querySelector('#sr-prov');
  if (sel) sel.addEventListener('change', () => { searchProv = sel.value; doSearch(); });
}

// ═══ 图集灯箱 ═══
let lbImgs = [], lbIdx = 0, lbReturnFocus = null;
function paintLightbox() {
  const box = $('#lightbox');
  if (!box || !lbImgs.length) return;
  box.querySelector('.lb-img').src = lbImgs[lbIdx];
  box.querySelector('.lb-count').textContent = (lbIdx + 1) + ' / ' + lbImgs.length;
}
function stepLightbox(d) {
  if (!lbImgs.length) return;
  lbIdx = (lbIdx + d + lbImgs.length) % lbImgs.length;
  paintLightbox();
}
function closeLightbox() {
  const b = $('#lightbox');
  if (b) b.hidden = true;
  document.removeEventListener('keydown', onLbKey);
  // 先把背景解冻再还焦点：图集格子就在 #stage 里，还冻着时 focus() 是空操作，
  // 焦点会掉到 <body>，键盘用户得从头 Tab（inert 观察者是微任务，赶不上这里）。
  syncLayerInert();
  // 关闭后焦点回到打开它的那张图，否则会掉到 <body>，键盘用户得从头 Tab
  if (lbReturnFocus && document.contains(lbReturnFocus)) {
    lbReturnFocus.focus({ preventScroll: true });
  }
  lbReturnFocus = null;
}
function onLbKey(e) {
  if (e.key === 'Escape') closeLightbox();
  else if (e.key === 'ArrowLeft') stepLightbox(-1);
  else if (e.key === 'ArrowRight') stepLightbox(1);
}
// 详情页里用 ← → 翻同城的上一处/下一处。
// 灯箱打开时让位——那边方向键是切图，不能同时翻景点。
function onIntroKey(e) {
  const m = $('#intro-modal');
  if (!m || m.hidden) return;
  const lb = $('#lightbox');
  if (lb && !lb.hidden) return;
  const t = e.target;
  if (t && /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)) return;
  if (e.key === 'ArrowLeft') { e.preventDefault(); $('#intro-prev').click(); }
  else if (e.key === 'ArrowRight') { e.preventDefault(); $('#intro-next').click(); }
}
document.addEventListener('keydown', onIntroKey);
function openLightbox(urls, idx) {
  lbImgs = (urls || []).filter(u => u && !u.startsWith('data:'));
  if (!lbImgs.length) return;
  lbIdx = Math.max(0, Math.min(idx || 0, lbImgs.length - 1));
  let box = $('#lightbox');
  if (!box) {
    box = document.createElement('div');
    box.id = 'lightbox';
    box.className = 'lightbox';
    box.hidden = true;
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'true');
    box.setAttribute('aria-label', '照片查看');
    box.innerHTML =
      '<button class="lb-close" aria-label="关闭">×</button>' +
      '<button class="lb-nav lb-prev" aria-label="上一张">‹</button>' +
      '<img class="lb-img" alt="" referrerpolicy="no-referrer">' +
      '<button class="lb-nav lb-next" aria-label="下一张">›</button>' +
      '<div class="lb-count" aria-live="polite"></div>';
    document.body.appendChild(box);
    box.addEventListener('click', e => {
      if (e.target === box || e.target.classList.contains('lb-close')) closeLightbox();
      else if (e.target.classList.contains('lb-prev')) stepLightbox(-1);
      else if (e.target.classList.contains('lb-next')) stepLightbox(1);
    });
    // 手机上没有方向键：加左右滑动切图
    let touchX = null, touchY = null;
    box.addEventListener('pointerdown', e => {
      if (e.pointerType === 'mouse') return;
      touchX = e.clientX; touchY = e.clientY;
    });
    box.addEventListener('pointerup', e => {
      if (touchX === null || e.pointerType === 'mouse') return;
      const dx = e.clientX - touchX, dy = e.clientY - touchY;
      touchX = touchY = null;
      // 横向位移要明显大于纵向，避免上下滚动时误触发
      if (Math.abs(dx) > 40 && Math.abs(dx) > Math.abs(dy) * 1.3) {
        stepLightbox(dx < 0 ? 1 : -1);
      }
    });
  }
  paintLightbox();
  lbReturnFocus = document.activeElement;
  box.hidden = false;
  // 灯箱是首帧就 new 出来的，注册观察者要等到下一个微任务；不等它，
  // 先手动同步一次，背景才会在焦点落进来之前就 inert。
  syncLayerInert();
  box.querySelector('.lb-close').focus({ preventScroll: true });   // 键盘/读屏从弹层开始
  document.addEventListener('keydown', onLbKey);
}

// ═══ 简介来源标注 + 展开收起 ═══
function renderSource(spot) {
  const el = $('#intro-source');
  if (!el) return;
  if (hasRealDesc(spot)) {
    // 指向百度百科而不是维基：zh.wikipedia.org 在国内网络不可达，
    // 点开就是"无法访问此网站"；而且现在过半简介本来就来自百科。
    el.innerHTML = '资料来源：<a href="https://baike.baidu.com/item/' + encodeURIComponent(spot.n) +
      '" target="_blank" rel="noopener">百度百科 · ' + escHtml(spot.n) + ' 词条</a>';
    el.hidden = false;
  } else {
    el.innerHTML = '';
    el.hidden = true;
  }
}
function setupDescExpand() {
  const p = $('#intro-desc'), btn = $('#intro-more');
  if (!p || !btn) return;
  const long = (p.textContent || '').length > 76;
  p.classList.toggle('clamp', long);
  btn.hidden = !long;
  btn.textContent = '展开全文 ↓';
  // 折叠只发生在 CSS 上，按钮文字从「展开」变成「收起」也只是视觉线索；
  // 状态要写在 aria-expanded 上，读屏才知道现在是折着还是展开了。
  // 每次换景点都要重置：上一处展开过，这一处默认仍是折着的。
  btn.setAttribute('aria-expanded', 'false');
  btn.onclick = () => {
    const on = p.classList.toggle('clamp');
    btn.textContent = on ? '展开全文 ↓' : '收起 ↑';
    btn.setAttribute('aria-expanded', on ? 'false' : 'true');
  };
}

// ═══ 横向列表：两端渐隐 + 滚轮横滚 + 焦点整格入框 ═══
// 「同城别处」6 格 104px = 674px，375 的手机只剩 287px：后 4 格完全看不见。
// 移动端能滑，但桌面用鼠标的人只能去够那条 15px 的滚动条（本轮已收掉）。
// 补三件事：
//   1. data-edge → CSS 两端渐隐，让人知道"右边还有"；
//   2. 竖滚轮在行内变横滚，滚到头把滚动还给外层（不把人卡在一条小横条上）；
//   3. Tab 焦点进来时把整格滚进框（浏览器只保证"部分可见"，实测差 45px）。
// 键盘不再另加 ←/→：详情页里 ←/→ 是"翻上一处/下一处"的全局快捷键，
// 在某一排里改成移焦点会让同一个弹窗里同一个键有两种含义；而 Tab 本来就能
// 依次走完 6 格（浏览器会把焦点格自动滚进来），没缺可访问性。
function wireHScroll(row, label) {
  const sync = () => {
    const e = edgeState(row.scrollLeft, row.clientWidth, row.scrollWidth);
    if (row.dataset.edge === e) return;
    if (e) row.dataset.edge = e; else delete row.dataset.edge;
  };
  row.addEventListener('scroll', sync, { passive: true });
  // 弹窗打开前宽度是 0，打开后才变成真实值。ResizeObserver 等真实尺寸，
  // 不用 setTimeout 猜（直达链接、窗口缩放、竖屏转横屏都走同一条路）。
  if (typeof ResizeObserver === 'function') new ResizeObserver(sync).observe(row);
  sync();

  row.addEventListener('wheel', e => {
    if (row.scrollWidth <= row.clientWidth + 1) return;
    if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;   // 触控板横向，浏览器自己会滚
    const max = row.scrollWidth - row.clientWidth;
    // 到头就把纵向滚动还回去，否则鼠标停在图上时整页滚不动
    if ((e.deltaY > 0 && row.scrollLeft >= max - 1) || (e.deltaY < 0 && row.scrollLeft <= 1)) return;
    e.preventDefault();
    row.scrollLeft = Math.max(0, Math.min(max, row.scrollLeft + e.deltaY));
  }, { passive: false });

  // Tab 过来时把整格滚进框。浏览器只在元素**完全**看不见时才替容器滚
  // （375 实测：第 3 格 268..372、容器到 327，45px 已经在框外，scrollLeft 仍为 0）——
  // 键盘用户贴着 Tab 走，看到的是三张"半张卡片"，还以为是图片被裁了。
  row.addEventListener('focusin', e => {
    const it = e.target.closest('.rel-item');
    if (!it) return;
    const r = it.getBoundingClientRect(), rr = row.getBoundingClientRect();
    if (r.right > rr.right - 8) row.scrollLeft += r.right - (rr.right - 8);
    else if (r.left < rr.left + 8) row.scrollLeft -= (rr.left + 8) - r.left;
  });

  if (label) {
    row.setAttribute('role', 'group');
    row.setAttribute('aria-label', label);
  }
  // 行宽由父容器定死，往里塞格子不会改变它的 border-box → ResizeObserver 不响。
  // 装完格子必须手动 sync 一次，否则要等用户先滚一下才出现渐隐。
  return sync;
}

// ═══ 同城相关推荐 ═══
function renderRelated(prov, city, spot) {
  const box = $('#intro-related');
  if (!box) return;
  const others = city.spots.filter(s => s.n !== spot.n);
  if (!others.length) { box.hidden = true; box.innerHTML = ''; return; }
  // 同类型优先，其次有真实简介的优先
  const scored = others.map(s => ({ s, k: (s.t === spot.t ? 2 : 0) + (hasRealDesc(s) ? 1 : 0) + spotSeed(s.n) % 2 }));
  scored.sort((a, b) => b.k - a.k);
  const picks = scored.slice(0, 6).map(x => x.s);
  box.hidden = false;
  box.innerHTML = '<div class="rel-title">同城别处 · <span>' + city.n + '</span></div><div class="rel-row"></div>';
  const row = box.querySelector('.rel-row');
  const syncEdges = wireHScroll(row, '同城别处 · ' + city.n);
  // 这格只有 104×78（2x 屏 208×156），别再下 800px 的原图：走 240px 缩略图，
  // 单张 30~118KB → ~8KB（见 js/thumb.js）。没生成过缩略图（新抓的景点还没跑
  // build_thumbs.py）就往回退一级到原图，不要留空框。
  const items = [];
  for (const s of picks) {
    const it = document.createElement('button');
    it.className = 'rel-item';
    it.innerHTML = '<img alt="" loading="lazy" referrerpolicy="no-referrer"><span>' + s.n + '</span>';
    const im = it.querySelector('img');
    markLoading(im);
    im.addEventListener('error', () => {
      const full = im.dataset.full;
      if (!full || im.dataset.fallback) { im.style.visibility = 'hidden'; return; }
      im.dataset.fallback = '1';
      im.src = full;
    });
    it.addEventListener('click', () => { closeLightbox(); openSpot(prov, city, s, true); });
    row.appendChild(it);
    items.push({ im, s });
  }
  syncEdges();
  // 直达景点链接时图片库（120KB，懒加载）往往还没到货，getSpotCover() 只能给
  // SVG 占位——以前这里没人回填，从分享链接进来的人会看到一整排「实景图加载中」。
  // 库到货后按序重画一次（换了景点就作废，所以比 introSeq）。
  const seq = introSeq;
  const paint = () => {
    for (const { im, s } of items) {
      const full = getSpotCover(s.n, prov.n, s.t, SPOT_KEY.get(s));
      if (!full || full.startsWith('data:')) continue;      // 库还没到，保持占位
      if (im.dataset.full === full) continue;               // 已经是这张，别重设 src
      im.dataset.full = full;
      im.dataset.fallback = '';
      im.src = thumbUrl(full);
    }
  };
  paint();
  if (!spotImagesReady(prov.n)) {
    loadSpotImages(prov.n).then(() => {
      if (seq !== introSeq) return;                         // 已经翻到别的景点
      const modal = $('#intro-modal');
      if (modal && !modal.hidden) paint();
    }).catch(() => {});
  }
}

// ═══ 图片容错：三级换源 ═══
// 1) thumb.wikimedia.org 缩略图（默认）
// 2) upload.wikimedia.org 原图（**不同域名**，主域被卡时仍可加载）
// 3) commons Special:FilePath（最后兜底）
// 国内网络访问 Wikimedia 偶发超时/失败，换源后成功率明显提升
function imgFallbacks(u) {
  if (!u || u.startsWith('data:')) return [];
  const list = [];
  const m = /\/commons\/thumb\/([0-9a-f])\/([0-9a-f]{2})\/(.+)\/\d+px-.+$/.exec(u);
  if (m) {
    // 原图（upload 域，与 thumb 域不同）
    list.push('https://upload.wikimedia.org/wikipedia/commons/' + m[1] + '/' + m[2] + '/' + m[3]);
    // 文件路径接口
    const file = decodeURIComponent(m[3]);
    list.push('https://commons.wikimedia.org/wiki/Special:FilePath/' + encodeURIComponent(file) + '?width=960');
  }
  return list;
}
function robustImg(img, onFail, fallback) {
  if (!img) return;
  const src = img.getAttribute('data-src') || img.src;
  const chain = imgFallbacks(src);
  let step = 0;
  let triedFallback = false;
  img.addEventListener('error', () => {
    // 先看是不是 320 档掉了：是就退回 640 再试一次（srcset 里两档任一失败都会走到这）
    if (dropSrcset(img)) return;
    if (step < chain.length) { img.src = chain[step++]; return; }
    // 变体（640 宽 WebP）取不到时退回原图：卡片图不因为一张小副本缺失就消失
    if (!triedFallback && fallback && fallback !== src) {
      triedFallback = true;
      img.src = fallback;
      return;
    }
    if (onFail) onFail();
  });
}

// ═══ 实景街景：坐标库（按省分片）+ 详情页按钮 ═══
async function renderStreetBtn(spot, prov, seq) {
  const btn = $('#intro-street');
  if (!btn) return;
  if (!hasStreetView()) { btn.hidden = true; return; }   // 没配密钥就不显示
  await coordShardLoad(prov);
  if (seq !== introSeq) return;
  const c = coordOf(spot, prov);
  // poiid 指向景点正门，比只传坐标准；没有 poiid 但有坐标也能取到附近街景
  await POIID_DB.load();
  if (seq !== introSeq) return;
  const poi = POIID_DB.get(spot.n) || null;
  if (!c && !poi) { btn.hidden = true; return; }
  const sv = streetViewFor(c ? [c[0], c[1]] : null, poi ? { poiid: poi.uid } : {});
  if (!sv) { btn.hidden = true; return; }
  btn.hidden = false;
  btn.textContent = sv.provider === 'baidu'
    ? (poi ? '🛣 实景街景 · 正门' : '🛣 实景街景')
    : '🛣 街景照片';
  btn.onclick = () => openPano({
    url: sv.url, type: sv.type,
    title: poi ? (spot.n + ' · ' + (poi.name || '正门')) : (spot.n + ' · 实景'),
  });
}

// ═══ 位置小地图：百度静态图接口 ═══
// 静态图接口没有图层参数（maptype 会被静默忽略），但缩放级别是真的能切，
// 而且对"景点在城里的方位"很有用：街区 → 城区 → 全域。
let mapViewKey = 'block';

// 底图最长等待时间。静态图接口在三种常见情况下会**挂着不返回也不报错**：
// 域名被网络拦、AK 的 Referer 白名单对不上当前域名、接口超时无响应。
// 那种时候 <img> 既不 load 也不 error —— 区块就永远是一块微光空板，三个视野按钮
// 点了也没反应（换 src 后新请求一样挂住），而且每次切换景点都重跑一遍。
// 到点必须明确降级：收起图框与"只对图有意义"的档位按钮，把「在百度地图打开」
// 这条不依赖静态图接口的出口留给用户。
const MAP_TIMEOUT = 6000;
// 降级结论复用多久：AK 白名单对不上是全局性的，连着看几处景点不该每处都等 6 秒；
// 但用户可能换网/白名单刚修好，所以过期后要自动再试一次，不能记一整个会话。
const MAP_DOWN_TTL = 5 * 60 * 1000;
let mapTimer = 0;
let mapDownAt = 0;
function stopMapTimer() {
  if (mapTimer) { clearTimeout(mapTimer); mapTimer = 0; }
}
const mapIsDown = () => mapDownAt > 0 && Date.now() - mapDownAt < MAP_DOWN_TTL;

function renderStaticMap(spot, coord) {
  const box = $('#intro-map');
  const img = $('#map-img');
  const frame = $('#map-frame');
  const fail = $('#map-fail');
  const retry = $('#map-retry');
  if (!box || !img) return;
  stopMapTimer();
  if (!hasStaticMap() || !coord) { box.hidden = true; return; }
  box.hidden = false;

  const viewBtns = MAP_VIEWS.map(v => $('#map-view-' + v.key)).filter(Boolean);
  const showMap = () => {
    stopMapTimer();
    mapDownAt = 0;
    img.classList.remove('skel');
    if (frame) frame.hidden = false;
    if (fail) fail.hidden = true;
    if (retry) retry.hidden = true;
    viewBtns.forEach(b => { b.hidden = false; });
  };
  const showFail = (remember = true) => {
    stopMapTimer();
    if (remember) mapDownAt = Date.now();
    img.classList.remove('skel');       // 别让骨架微光停在"加载中"的样子
    if (frame) frame.hidden = true;
    if (fail) fail.hidden = false;
    if (retry) retry.hidden = false;
    viewBtns.forEach(b => { b.hidden = true; });
  };
  // 用属性赋值而不是 addEventListener：每次打开景点都会重跑一遍 renderStaticMap，
  // 监听器会一层层堆起来，一次加载就触发 N 次回调（还会连着旧景点的闭包）。
  // wantUrl 用来认领"这次要的图"：上一处景点挂住的请求迟到返回时，不能把旧底图
  // 铺到新景点标题下面。
  let wantUrl = '';
  img.onload = () => {
    if (!wantUrl || img.getAttribute('src') !== wantUrl) return;   // 迟到的旧请求，忽略
    if (img.naturalWidth > 0) showMap(); else showFail();
  };
  img.onerror = () => {
    if (wantUrl && img.getAttribute('src') === wantUrl) showFail();
  };

  const paint = () => {
    const v = mapViewByKey(mapViewKey);
    const u = staticMapUrl(coord[0], coord[1], { zoom: v.zoom, width: v.w, height: v.h });
    if (!u) { wantUrl = ''; showFail(false); return; }
    // 无论发不发请求，先把"这一处该显示哪张图"记在 data-src 上：
    // 降级时也不能留着上一处景点的地址，否则坐标/截图都会张冠李戴。
    img.setAttribute('data-src', u);
    // 已知不可用：不再发一次注定挂住的请求，也不让用户再等 6 秒。
    // 这里不再刷新时间戳，否则一直翻景点会把"过期重试"无限推后。
    if (mapIsDown()) { wantUrl = ''; img.removeAttribute('src'); showFail(false); return; }
    // 换上新地址再收回降级态，避免旧底图短暂挂在新景点标题下。
    // 只有"重试同一个地址"才需要先清 src：同值赋给 img.src 浏览器认为没变、不发请求。
    if (img.getAttribute('src') === u) img.removeAttribute('src');
    wantUrl = u;
    img.src = u;
    showMap();                          // 先收回降级态（会顺手清掉 skel）
    img.classList.add('skel');          // 再挂骨架屏，等 onload/onerror 收尾
    stopMapTimer();
    mapTimer = setTimeout(() => showFail(), MAP_TIMEOUT);
  };
  if (retry) {
    retry.onclick = () => { mapDownAt = 0; paint(); };
  }
  // 视野档位按钮：三段互斥。选中态此前只靠 .on 换色，读屏用户听不出「现在看的是哪一档」；
  // aria-pressed 与 .on 一起按 mapViewKey 归一，避免换景点后按钮和实际视野对不上。
  viewBtns.forEach(b => {
    const on = b.id === 'map-view-' + mapViewKey;
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', String(on));
  });
  MAP_VIEWS.forEach(v => {
    const b = $('#map-view-' + v.key);
    if (!b) return;
    b.onclick = () => {
      mapViewKey = v.key;
      MAP_VIEWS.forEach(o => {
        const ob = $('#map-view-' + o.key);
        if (!ob) return;
        const on = o.key === v.key;
        ob.classList.toggle('on', on);
        ob.setAttribute('aria-pressed', String(on));
      });
      paint();
    };
  });
  // 跳转百度地图可交互版
  const open = $('#map-open');
  if (open) {
    const link = baiduMapLink(coord[0], coord[1], spot.n);
    if (link) open.href = link; else open.hidden = true;
  }
  paint();
}

// ═══ 实景全景库（按省分片加载）+ 详情页按钮 ═══
async function renderPanoBtn(spot, prov, seq) {
  const btn = $('#intro-pano');
  if (!btn) return;
  await panoShardLoad(prov);
  if (seq !== introSeq) return;   // 全景分片到货时已经翻到别的景点
  // 与简介/坐标同一套键：重名景点各看各的（西湖在杭州和惠州是两处）
  const p = pickBySpotKey(k => panoShardGet(prov, k), SPOT_KEY.get(spot), spot.n);
  if (!p || !p.url) { btn.hidden = true; return; }
  btn.hidden = false;
  btn.textContent = p.type === 'sphere' ? '🖐 360° 全景' : '🖐 宽幅全景';
  btn.onclick = () => openPano({ url: p.url, type: p.type, title: spot.n, w: p.w, h: p.h });
}

// 图库预热：在空闲时段偷偷下好，不阻塞任何东西。
// 调用点在「进入某省的城市网格」（renderNav）与「分享链接直达景点」（启动时）——
// 省网格上的封面来自 img/cover/，主图索引一个像素都用不到，不该让只是
// 翻一眼全国列表、甚至马上关掉页面的人替它付流量。
// 按省分片后这里只预热当前这一省那片（约 2~8KB），不再为全国 1865 处买整库。
function warmUpSpotImages(prov) {
  if (!prov) return;
  const idle = window.requestIdleCallback || (fn => setTimeout(fn, 1200));
  idle(() => { loadSpotImages(prov).catch(() => {}); }, { timeout: 4000 });
}

// ═══ 全景查看器（按需加载；统一入口便于集中处理失败）═══
function openPano(opts) {
  loadPanorama()
    .then(m => m.openPanorama(opts))
    .catch(() => toast('全景组件加载失败，请检查网络后重试', 3000));
}

// ═══ 历史沿革长介绍（按市分片按需加载）═══
// 一市一片，共 353 片，单片 188B~30KB（中位 4KB）。
// 演变：最初按景点名首字分 8 片（单片 213~411KB，看一处景点先下八分之一全国），
// 11-23 改成一省一片（最大 136KB）；但详情页只显示**眼前这一处**的正文，
// 江苏 96KB 只为看中山陵那几百字。粒度对齐到市后，同样的正文只要 4KB。
//
// 片号来自生成文件 js/long-shard-map.js（键是「省|市」），前端只查表不自己算 ——
// 分片规则（tools/shard_long.py）改了也不会和运行时对不上。
// 城市认不出来时返回 -1，这一块就不显示：宁可没有历史沿革，也不能去猜一片。
// 每个城市的映射由 check_integrity 第 21 项与 unit_test 把关，不允许出现
// 「城市对不上 → 整市正文静默消失」。
const longChunkCache = new Map();
function longChunkIndex(prov, city) {
  if (prov == null || city == null) return -1;
  const i = LONG_SHARD_OF[prov + '|' + city];
  return Number.isInteger(i) ? i : -1;
}
function loadLongChunk(idx) {
  if (idx < 0) return Promise.resolve({});
  if (longChunkCache.has(idx)) return longChunkCache.get(idx);
  const p = import('./long-db-' + idx + '.js')
    .then(m => m['LONG_DESC_DB_' + idx] || {})
    .catch(() => {
      // 分片没下下来（弱网、切换网络、请求被中断）时**不能把空对象留在缓存里**：
      // 缓存的是一整个省约 48 处景点，一旦留成 {}，本次会话里这一省的历史沿革
      // 就再也出不来，只有刷新页面才恢复。删掉缓存，这次先按"没有正文"处理，
      // 下次打开同省的景点会重新请求。
      longChunkCache.delete(idx);
      return {};
    });
  longChunkCache.set(idx, p);
  return p;
}
// prov / city 是这处景点所在的**省市名**（与 LONG_SHARD_OF 的键「省|市」同一口径）。
// 不给城市时只能当作没有历史沿革：分片是按市切的，猜一片只会取到别人的正文。
// seq：发起这次渲染时的详情页序号。分片到货时若序号已变（用户翻到别的景点
// 或关掉了弹窗），这段正文属于上一处，一律丢弃 —— 否则「惠州西湖」的历史
// 沿革会显示成「杭州灵隐寺」的正文。
async function renderHistory(spot, prov, city, seq) {
  const box = $('#intro-history');
  const txt = $('#hist-text');
  const more = $('#hist-more');
  const title = $('#hist-title');
  if (!box || !txt) return;
  const type = spot.t;
  title.textContent = (type === 'ruin' || type === 'temple' || type === 'modern')
    ? '来历 · 地标故事' : '历史沿革';
  // 键规则与简介/坐标库一致：重名景点按「省|市|名」各存一条，
  // 取的时候先查分城键、再退到裸名（不重名的景点只有裸名）。
  // 只按裸名取会把杭州西湖的正文挂到惠州西湖的历史沿革上。
  const longKey = SPOT_KEY.get(spot) || spot.n;
  const db = await loadLongChunk(longChunkIndex(prov, city));
  // 这一片是上一处景点要的：正文不是给眼前这一处看的，连"没有正文"都不能据此判
  if (seq !== introSeq) return;
  const body = db[longKey] || db[spot.n];
  if (!body) { box.hidden = true; return; }
  box.hidden = false;
  txt.textContent = body;
  const long = body.length > 180;
  txt.classList.toggle('clamp', long);
  more.hidden = !long;
  more.textContent = '展开全文 ↓';
  // 同简介那一处：折叠是视觉的，状态得说给读屏听；换景点先重置
  more.setAttribute('aria-expanded', 'false');
  more.onclick = () => {
    const on = txt.classList.toggle('clamp');
    more.textContent = on ? '展开全文 ↓' : '收起 ↑';
    more.setAttribute('aria-expanded', on ? 'false' : 'true');
  };
  // 有真实历史长文时，把「详细解说」里的模板文案清掉 ——
  // 那段「这里四季景致各异…」对所有景点都一样，
  // 真实史料在前才显得有分量（也避免同一段话出现两遍）。
  const detail = $('#intro-detail');
  if (detail && detail.dataset.tpl === '1') {
    // 清空文本时必须一起藏起来：这个容器有内边距和左侧竖线，
    // 留个空壳会在「历史沿革」上方显示成一条 24px 的空框。
    detail.textContent = '';
    detail.hidden = true;
    detail.dataset.tpl = '';
  }
}

// ═══ 自选封面：本地图片压缩后存 localStorage，覆盖 Wikimedia 默认图 ═══
function coverKey(prov, city, spot) {
  return prov.n + city.n + spot.n;
}
// 封面只占详情页 240px 高的一条，不需要相机原图。localStorage 一共 5MB，
// 一张 2400×1600 的手机照片按老参数（最长边 1400 / q0.72）编码出来 645KB，
// 七张就把配额吃光，之后写的足迹/收藏一律写不进去（旧版还会静默吞掉）。
// 这里按"体积预算"逐档降尺寸+质量，取第一个达标的档位：常用照片落在
// 900~1000px / 100KB 上下，一屏 2x 看依然清楚，配额能放下 40 张左右。
const COVER_BUDGET = 128 * 1024;          // dataURL 字符数上限（≈ 96KB 原始 JPEG）
const COVER_LADDER = [[1200, 0.72], [1000, 0.70], [900, 0.66], [800, 0.62], [700, 0.58]];
function encodeAt(img, maxSide, quality) {
  let w = img.width, h = img.height;
  const scale = Math.min(1, maxSide / Math.max(w, h));
  w = Math.round(w * scale); h = Math.round(h * scale);
  const cv = document.createElement('canvas');
  cv.width = w; cv.height = h;
  cv.getContext('2d').drawImage(img, 0, 0, w, h);
  return cv.toDataURL('image/jpeg', quality);
}
function compressImage(file) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onerror = () => reject(new Error('读取失败'));
    fr.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('解码失败'));
      img.onload = () => {
        try {
          let last = '';
          for (const [side, q] of COVER_LADDER) {
            last = encodeAt(img, side, q);
            if (last.length <= COVER_BUDGET) { resolve(last); return; }
          }
          resolve(last);                         // 极端噪声图：用最小那档
        } catch (e) { reject(e); }
      };
      img.src = fr.result;
    };
    fr.readAsDataURL(file);
  });
}
function bindCoverPicker(prov, city, spot) {
  const input = $('#cover-input');
  const btn = $('#intro-pick');
  const reset = $('#intro-reset-cover');
  if (!input || !btn) return;
  const key = coverKey(prov, city, spot);
  const hasCustom = !!store.getCover(key);
  if (reset) reset.hidden = !hasCustom;
  // 已有自定义封面：给一句说明，让用户知道这不是站点原图
  const hint = $('#cover-note');
  if (hint) {
    hint.innerHTML = hasCustom
      ? '当前封面为你自选的本机图片，仅保存在你的浏览器里。'
      : '找不到合适的图？可上传本机照片作为封面（仅存本地，不上传服务器）。';
    hint.className = 'cover-hint';
  }
  btn.onclick = () => input.click();
  input.onchange = async () => {
    const f = input.files && input.files[0];
    if (!f) return;
    if (!/^image\//.test(f.type)) { toast('请选择图片文件'); input.value = ''; return; }
    try {
      const dataUrl = await compressImage(f);
      // 存储写满时 setCover 会先淘汰最旧的封面；连淘汰都救不回来就返回 ok:false。
      // 只有真落盘了才换图、才说"已换成"——否则用户刷新后照片凭空消失。
      const r = store.setCover(key, dataUrl);
      if (!r.ok) {
        toast('本机存储已满，这张封面没能保存', 3400);
        input.value = '';
        return;
      }
      const el = $('#intro-cover');
      el.innerHTML = '<img src="' + dataUrl + '" alt="' + spot.n + '">';
      const ci = el.querySelector('img');
      if (ci) { markLoading(ci); ci.addEventListener('error', () => { el.innerHTML = ''; }); }
      if (reset) reset.hidden = false;
      const hint2 = $('#cover-note');
      if (hint2) hint2.innerHTML = '当前封面为你自选的本机图片，仅保存在你的浏览器里。';
      toast(r.evicted
        ? '封面已保存（本机存储已满，清掉了 ' + r.evicted + ' 张最旧的封面）'
        : '封面已换成你自选的照片', r.evicted ? 3600 : 2600);
      renderNav();                       // 同步刷新卡片封面
    } catch (e) {
      toast('图片处理失败，换张小一点的试试');
    }
    input.value = '';
  };
  if (reset) reset.onclick = () => {
    store.removeCover(key);
    openSpot(prov, city, spot);        // 重开以恢复默认封面
    toast('已恢复站点默认封面');
  };
}

// ═════════ 景点详情弹窗 ═════════
// pushEntry：从列表点开详情时传 true，让地址栏多一条历史（后退即退回列表）
// ═══ 详情页渲染序号 ═══
// 详情页换景点是同文档 hash 跳转：DOM 原地复用，只有数据是异步换的。
// 每开一处景点就把这个号 +1，各个异步回调带着自己出发时的号回来比对，
// 号变了就丢弃结果。没有这道闸时踩过两次：
//   · 历史沿革：为「杭州灵隐寺」下浙江那片长文时，用户已经翻到「惠州西湖」，
//     迟到的 905 字直接把灵隐寺的正文写进西湖的历史沿革（西湖本来没有这一块）；
//   · 底图/全景按钮：坐标库、全景库首载较慢，晚到的结果会把上一处的地图
//     和「360° 全景」按钮贴到当前景点下面。
// 关掉弹窗也要 +1：已经在路上的 openSpot 不该把弹窗又弹回来。
let introSeq = 0;

async function openSpot(prov, city, spot, pushEntry = false) {
  // ownEntry：当前这条历史是不是我们自己压进来的详情（直达链接时为 false）
  // fromSpot：这处详情是从另一处详情翻过来的（点相关推荐）
  const prevState = history.state;
  const ownEntry = !!(prevState && prevState.spot);
  // 号在点下去的那一刻就取：上一处的异步回调（简介/图集/底图等）回来时对不上号就作废。
  const seq = ++introSeq;
  // 简介分片按省懒加载（一省一片，6~40KB）：**先不等它**，直接用手写兜底句
  // 把弹窗画出来，分片到货后再替换正文（见下方 loadProvDesc 回调）。
  // 以前这里 await 这一片：弱网下一处景点要白等半秒到一秒；请求被中断/挂住时
  // 弹窗甚至一直不出现。图集库同理由后台补齐。
  ensureGallery(prov.n);
  const isPro = PRO_SCENES[city.n + '|' + spot.n];
  const typeInfo = SPOT_TYPE[spot.t] || SPOT_TYPE.park;
  const seed = spotSeed(spot.n);
  const cover = store.getCover(prov.n + city.n + spot.n) || store.getCover(city.n + spot.n);
  const coverEl = $('#intro-cover');
  if (cover) {
    coverEl.innerHTML = '<img src="' + cover + '" alt="' + spot.n + '">';
  } else {
    const real = getSpotCover(spot.n, prov.n, spot.t, SPOT_KEY.get(spot));
    if (real.startsWith('data:')) {
      // 终极降级：主题渐变占位
      coverEl.innerHTML = '<div style="position:absolute;inset:0;background:' + city.cover + '"></div><span class="cover-glyph">' + spot.n.charAt(0) + '</span>';
    } else {
      coverEl.innerHTML = introCoverHTML(spot.n, real);
    }
  }
  // 从分享链接直达景点时，图片库（120KB，懒加载）往往还没就绪，
  // getSpotCover 就会返回 canvas 占位图，而且此前不会回填 —— 用户看到的是
  // 一张渐变当封面。这里不阻塞弹窗，库就绪后若还停在这一处就换成真实照片。
  if (!cover && !spotImagesReady(prov.n)) {
    loadSpotImages(prov.n).then(() => {
      const modal = $('#intro-modal');
      if (!modal || modal.hidden) return;
      // 原来比对的是标题文字，同名异地的两处（杭州/惠州西湖）会误判成"同一个人"；
      // 序号是这一处独有的，翻走了就一定对不上。
      if (seq !== introSeq) return;
      const el = $('#intro-cover');
      const cur = el.querySelector('img');
      if (cur && !cur.src.startsWith('data:')) return;     // 已经是真图
      const real = getSpotCover(spot.n, prov.n, spot.t, SPOT_KEY.get(spot));
      if (real && !real.startsWith('data:')) {
        el.innerHTML = introCoverHTML(spot.n, real);
        wireIntroCover(el, spot.n, () => {
          el.innerHTML = '<div style="position:absolute;inset:0;background:' + city.cover + '"></div><span class="cover-glyph">' + spot.n.charAt(0) + '</span>';
        });
      }
    }).catch(() => {});
  }
  wireIntroCover(coverEl, spot.n, () => {
    coverEl.innerHTML = '<div style="position:absolute;inset:0;background:' + city.cover + '"></div><span class="cover-glyph">' + spot.n.charAt(0) + '</span>';
  });
  $('#intro-name').textContent = spot.n;
  $('#intro-tag').textContent = prov.n + ' · ' + city.n + ' · ' + typeInfo.label + (isPro ? ' · 精游 3D' : '');
  const desc = realDesc(spot);
  $('#intro-desc').textContent = desc;
  renderSource(spot);
  // 简介分片（本省那一片）在后台到货后，把正文、来源、模板解说换成真实词条；
  // 期间用户已经翻到别的景点/关掉弹窗就丢弃（比号）。分片失败（descHas=false）
  // 保持手写兜底句，不重绘，也不影响弹窗已经打开这件事。
  let descWait = null;
  if (!descHas(prov.n)) {
    descWait = loadProvDesc(prov.n);
    descWait.then(() => {
      if (seq !== introSeq || !descHas(prov.n)) return;
      const modal = $('#intro-modal');
      if (!modal || modal.hidden) return;
      const d = realDesc(spot);
      $('#intro-desc').textContent = d;
      renderSource(spot);
      setupDescExpand();
      const de = $('#intro-detail');
      if (de && de.dataset.tpl === '1') de.textContent = expandDesc(spot.n, spot.t, d);
    });
  }
  bindCoverPicker(prov, city, spot);
  renderPanoBtn(spot, prov.n, seq);
  renderStreetBtn(spot, prov.n, seq);
  // 位置小地图（静态图接口，与街景共用坐标）：只下本省那片坐标
  coordShardLoad(prov.n).then(() => {
    if (seq !== introSeq) return;      // 坐标分片首载较慢，晚到不许画到别的景点下面
    const cc = coordOf(spot, prov.n);
    renderStaticMap(spot, cc ? [cc[0], cc[1]] : null);
  });
  setupDescExpand();
  // 详细解说（程序化扩写 + 真实简介为底）
  // 标记 tpl=1：若稍后拿到真实历史长文，会把这段模板文案清掉
  const detailEl = $('#intro-detail');
  detailEl.textContent = expandDesc(spot.n, spot.t, desc);
  detailEl.hidden = false;
  detailEl.dataset.tpl = '1';
  // 历史沿革长介绍（异步补上，先显示短简介不阻塞）
  renderHistory(spot, prov.n, city.n, seq);
  // 网友热梗评价
  const memes = SPOT_MEMES[spot.t] || SPOT_MEMES.park;
  const picked = pickN(memes, Math.min(3, memes.length), seed);
  $('#intro-memes').innerHTML = picked.map(m => '<div class="meme-item">「' + m + '」</div>').join('');
  // 图集 3 张：取静态实景库（主图 + 补充图组），不够的格子用类型渐变占位
  const gal = $('#intro-gallery');
  const caps = ['一隅 · 此景', '二景 · 此处', '三瞥 · 此间'];
  const galImgs = [];
  // 图片是实景才可点：占位/失败图不该响应点击，也不该出现在 Tab 序列里
  const syncZoomable = (fig, url) => {
    const ok = !!url && !url.startsWith('data:');
    fig.classList.toggle('no-zoom', !ok);
    if (ok) {
      fig.setAttribute('role', 'button');
      fig.setAttribute('tabindex', '0');
    } else {
      fig.removeAttribute('role');
      fig.removeAttribute('tabindex');
    }
  };
  const buildGallery = () => {
    gal.innerHTML = '';
    galImgs.length = 0;
    const realImgs = getSpotImages(spot.n, prov.n, 3, spot.t, SPOT_KEY.get(spot));
    // 图集库到货后，凑不满的格子就是"真没有更多实景"了（占位图上也会这么写）；
    // 分片这次没下到也别再写「加载中」（那格不会自己变，下次打开景点才重试）。
    const exhausted = galleryReady(prov.n) || galleryFailed(prov.n);
    for (let i = 0; i < 3; i++) {
      const fig = document.createElement('figure');
      // 占位图不可点，就别挂"查看大图"这种按钮式名称 —— 屏幕阅读器会以为能点开。
      const isPh = !realImgs[i] || realImgs[i].startsWith('data:');
      fig.setAttribute('aria-label', isPh
        ? (exhausted ? '暂无更多实景图：' : '实景图加载中：') + caps[i]
        : '查看大图：' + caps[i]);
      // 键盘用户也要能打开灯箱：单靠 click 的话 Tab 永远到不了这里。
      // 是否可点由 syncZoomable() 按当前图片决定（补图后可能从占位变实景）。
      fig.addEventListener('keydown', e => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        if (fig.classList.contains('no-zoom')) return;
        e.preventDefault();
        fig.click();
      });
      // 图注已经写在旁边的 figcaption 里，img 再挂同一句 alt 会读两遍
      // （axe image-redundant-alt）；装饰性重复交给 figcaption，img 留空 alt。
      const full = realImgs[i];
      // 图集格只有 ~215 CSS px 宽（4:3），第一格的主图却一直整张下 800px 原图
      // （中位 76KB，2x 屏也只需 430 设备像素）。本地主图改走卡片变体
      // img/card/*.webp（320 / 640 两档按 devicePixelRatio 挑）；点开灯箱仍看原图，
      // 原图地址记在 data-full 上（灯箱用 data-full 而不是缩略图地址）。
      const view = isPh ? full : cardVariant(full);
      const useCard = view !== full;
      fig.innerHTML = '<img alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer"><figcaption>' + caps[i] + '</figcaption>';
      gal.appendChild(fig);
      syncZoomable(fig, full);
      const img = fig.querySelector('img');
      // 占位图是 data: URI，设 src 当帧就"加载完成"，加骨架微光只会闪一下白，
      // 真正等图的是下面的实景，所以只给实景图上骨架。
      if (!isPh) markLoading(img);
      img.setAttribute('data-full', full || '');
      img.setAttribute('data-src', view || '');
      img.src = view;
      if (useCard) {
        const set = srcsetOf(view);
        if (set) {
          img.setAttribute('srcset', set);
          img.setAttribute('sizes', GALLERY_SIZES);
        }
      } else if (!isPh) {
        // 第 2/3 格是 360 图床热链（/dr/720_720_/）：格子只有 215 CSS px，
        // 720 档中位 67KB 是纯浪费（40 张抽样最大 127KB）。给出 240/360/480/720
        // 四档让浏览器按屏挑（1x 取 240 档中位 12KB、2x 取 480 档 39KB）；
        // 点开灯箱仍按 data-full 取 720 档。
        const set = galleryCdnSrcset(view);
        if (set) {
          img.setAttribute('srcset', set);
          img.setAttribute('sizes', GALLERY_SIZES);
        }
      }
      robustImg(img, () => { fig.style.background = city.cover; img.style.display = 'none'; },
        useCard ? full : '');
      galImgs.push(img);
    }
  };
  buildGallery();
  // 图集库是异步加载的（本省分片，1~16KB）：加载完成后用补充图刷新
  // （原先 await 整个库，弹窗要卡近 1 秒；改成先出主图、库就绪后再补图集）
  if (!galleryReady(prov.n)) {
    ensureGallery(prov.n).then(() => {
      if (!$('#intro-gallery') || !$('#intro-gallery').contains(galImgs[0])) return;  // 已关闭详情
      buildGallery();
    });
  }
  // 点击图集进入灯箱大图（支持左右键切换、ESC 关闭）；占位图不可点。
  // 必须用事件委托挂在容器上：图集库就绪后 buildGallery() 会重建整个 DOM，
  // 逐个绑在旧 <img> 上的监听会随之消失，点新图就没反应。
  // （这个坑以前被"首页预加载图集库"掩盖了，改成按需加载后才暴露出来）
  if (!gal.dataset.zoomBound) {
    gal.dataset.zoomBound = '1';
    gal.addEventListener('click', e => {
      const fig = e.target.closest ? e.target.closest('figure') : null;
      if (!fig || !gal.contains(fig) || fig.classList.contains('no-zoom')) return;
      const imgs = [...gal.querySelectorAll('figure:not(.no-zoom) img')]
        .filter(i => i.src && !i.src.startsWith('data:'));
      const idx = imgs.indexOf(fig.querySelector('img'));
      if (idx >= 0) openLightbox(imgs.map(i => i.getAttribute('data-full') || i.src), idx);
    });
  }
  // 这里原本会再向 zh.wikipedia.org 要一次摘要。该域名在国内网络不可达
  // （请求挂到 8 秒超时才失败，控制台还会留一条网络错误），而本地简介库
  // 已覆盖 1687/1888，剩下的用 expandDesc 的模板文案就够了 —— 直接去掉。
  // meta
  $('#intro-meta').innerHTML = [
    ['所在', prov.n + ' ' + city.n],
    ['类型', typeInfo.label],
    ['3D 漫游', isPro ? '专属精游场景' : '类型化通用场景'],
    ['心绪贴士', '适合放空、记录、释放'],
  ].map(([k, v]) => '<div><b>' + k + '</b>' + v + '</div>').join('');
  // 同城相关推荐
  renderRelated(prov, city, spot);
  // 视频
  $('#intro-video').href = 'https://search.bilibili.com/all?keyword=' + encodeURIComponent(prov.n + city.n + spot.n);
  $('#intro-modal').hidden = false;
  // 3D 运行时从这一刻开始下（空闲时段 + 1.5s 让出带宽，见 three-loader.js）：
  // 「进入 3D 漫游」按钮就在这个弹窗里，之前翻卡片的那段时间它毫无用处，
  // 所以不再在进站时预下。没有 WebGL 的设备直接跳过——它永远点不进 3D。
  // 慢网下要先让本省简介分片落定（最多等 3s）：弹窗不再堵在简介之前后，
  // 若 1.5s 就开下 735KB 的 3D 运行时，会把眼前这段简介挤到十几秒后才到货
  // （500kbps 实测：简介 0.9s → 9.6s）。本省分片已在内存时不额外等待。
  const startWarm = () => warmUpThree({ webgl: hasWebGL() });
  if (descWait) {
    let warmTimer = null;
    const cap = new Promise(r => { warmTimer = setTimeout(r, 3000); });
    Promise.race([descWait, cap]).then(() => { clearTimeout(warmTimer); startWarm(); });
  } else {
    startWarm();
  }
  routeClosing = false;        // 新开一处：路由上次关弹窗的标记已经用掉了
  // 地址栏同步到具体景点，复制出去就是这一处的直达链接
  const h = spotHash(prov, city, spot);
  if (pushEntry) hashPush = true;
  // ownEntry/force：只有「我们自己压进来的那条」才打标记，
  // 分享链接直达时不留标记，否则关详情会当成站内跳转、一个 back 退出站外。
  // 同城翻下一处是替换同一条历史，fromSpot 沿用原值，关掉时仍能退回列表。
  commitHash(h, {
    spot: true,
    force: pushEntry || ownEntry,
    fromSpot: pushEntry ? ownEntry : !!(prevState && prevState.fromSpot),
  });
  document.title = spot.n + ' · 夜游神';   // 标签页/历史记录里能认出是哪一处
  // 同城「上一处 / 下一处」：看完一处顺势往下翻，不用退回列表。
  // 循环取模，走到头自动回到第一处；同城只有一处时按钮直接隐藏。
  const siblings = city.spots || [];
  const curIdx = Math.max(0, siblings.indexOf(spot));
  const step = d => {
    if (siblings.length < 2) return;
    const nxt = siblings[(curIdx + d + siblings.length) % siblings.length];
    if (!nxt || nxt.n === spot.n) return;
    openSpot(prov, city, nxt);
    const card = document.querySelector('#intro-modal .intro-card');
    if (card) card.scrollTop = 0;          // 新的一处，从开头读
  };
  const btnPrev = $('#intro-prev'), btnNext = $('#intro-next');
  const multi = siblings.length > 1;
  btnPrev.hidden = btnNext.hidden = !multi;
  if (multi) {
    btnPrev.onclick = () => step(-1);
    btnNext.onclick = () => step(1);
    btnPrev.setAttribute('aria-label', '上一处：' + siblings[(curIdx - 1 + siblings.length) % siblings.length].n);
    btnNext.setAttribute('aria-label', '下一处：' + siblings[(curIdx + 1) % siblings.length].n);
  }
  $('#intro-enter').onclick = () => {
    $('#intro-modal').hidden = true;
    // 预热是「打开详情后 1.5s + 空闲」才起步（见 three-loader.js），
    // 慢网下有人先点了按钮：弹窗已经关掉、3D 画面还没起来，静默一两秒会被当成没点动。
    // 这里只在这种时候补一句话，正常路径（引擎已就绪）一个字都不多说。
    if (!THREE) toast('3D 引擎加载中…', 1800);
    enterSpot(prov, city, spot);
  };
}

// ═══ 实景看板：把景点真实照片立进 3D 场景，走到跟前就看到真实样貌 ═══
let heroBillboard = null;
// 看板贴图是异步加载的（TextureLoader 请求 + 解码完才上传 GPU），
// 切时辰重建后 renderer.info.memory.textures 会先少 1、过几百毫秒才补上。
// 只读诊断钩子把它报出来，E2E 才能等到"真的传完"再比贴图总数，而不是把加载中当稳定。
let heroBillboardState = 'none';   // 'none' | 'loading' | 'ready' | 'failed'

// 看板的贴图与材质是**每次进入景点现做**的（不像场景材质那样走全局缓存），
// 所以必须显式释放：只 dispose 几何体的话，一张 1024×768 的 GPU 贴图会一直留着。
// 走「切换时辰」这条路时，每次切都会重建一次看板，不释放就是一次几 MB 的净增。
function disposeBillboard(mesh) {
  if (!mesh) return;
  mesh.traverse(o => {
    if (o.material) {
      if (o.material.map) o.material.map.dispose();
      o.material.dispose();
    }
    if (o.geometry) o.geometry.dispose();
  });
}

function addHeroBillboard(scene, url, spawn) {
  if (!url || url.startsWith('data:')) { heroBillboardState = 'none'; return null; }
  try {
    heroBillboardState = 'loading';
    const tex = new THREE.TextureLoader().load(url,
      () => { heroBillboardState = 'ready'; },
      undefined,
      () => { heroBillboardState = 'failed'; });
    tex.colorSpace = THREE.SRGBColorSpace;
    const mat = new THREE.MeshBasicMaterial({
      map: tex, transparent: true, side: THREE.DoubleSide, fog: false, toneMapped: false,
    });
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(5.4, 3.6), mat);
    const back = new THREE.Mesh(
      new THREE.PlaneGeometry(5.7, 3.9),
      new THREE.MeshBasicMaterial({ color: 0x0e1513, fog: false, toneMapped: false })
    );
    back.position.z = -0.03;
    mesh.add(back);
    // 金色边框
    const edge = new THREE.Mesh(
      new THREE.RingGeometry(0, 0, 4),
      new THREE.MeshBasicMaterial({ color: 0xd3b98a, fog: false, toneMapped: false })
    );
    edge.visible = false;
    mesh.add(edge);
    const sp = spawn || [0, 0, 0];
    mesh.position.set(sp[0] + 4.5, 2.3, sp[2] + 2.5);
    mesh.rotation.y = -0.5;
    mesh.renderOrder = 5;
    scene.add(mesh);
    return mesh;
  } catch (e) { heroBillboardState = 'failed'; return null; }
}

// ═════════ 3D 场景运行时 ═════════
let renderer = null, camera = null, roamer = null;
let built = null, clock = null, activeSpot = null, activeCtx = null;
let running = false;
let fpMarkers = [];
// 需要 THREE 存在才能构造 → 改为在 ensureRenderer 里随运行时一起创建
let raycaster = null;
let coverShotAt = 0;
let composer = null, bloomPass = null;
// 指针锁刚被释放的时刻（Esc 解锁），用来区分「松手」与「退出这一屏」
let lastUnlockAt = 0;

// 只读诊断钩子：E2E 用它核对「进出 3D / 切换时辰」有没有累积 GPU 资源
// （看板贴图是每次现做的，漏 dispose 时这里的 textures 只增不减）。
window.__nsMem = () => (renderer
  ? { textures: renderer.info.memory.textures, geometries: renderer.info.memory.geometries,
      billboard: heroBillboardState }
  : null);

// 只读诊断钩子：E2E 用它核对「键盘漫游真的让人动了」。
// 画布是 WebGL，而且相机位置没有别的可观察出口（DOM 上的准星永远是屏幕中心），
// 断言「方向键改变了朝向 / W 往前走了几米」只能读这几个数。
window.__nsCam = () => (roamer && camera
  ? {
    x: +camera.position.x.toFixed(3), y: +camera.position.y.toFixed(3), z: +camera.position.z.toFixed(3),
    yaw: +roamer.yaw.toFixed(4), pitch: +roamer.pitch.toFixed(4),
    locked: !!roamer.locked, kbd: !!roamer.keyboardMode, enabled: !!roamer.enabled,
    // 按住的键数 / 摇杆当前输入：E2E 守「失焦、系统取消触摸、离场时输入状态归零」
    keys: roamer.keys.size,
    mv: [+roamer.touchMove.x.toFixed(3), +roamer.touchMove.y.toFixed(3)],
  }
  : null);

// 3D 运行时加载态：并发去重（连点两次不会初始化两遍），失败后清空以便重试
let rendererPromise = null;

// 真正干活的初始化：注入 3D 运行时 → 建渲染器 / 相机 / 后期处理链。
// 单独拆出来是因为 ensureRenderer 还要负责去重与重试，两件事混在一起会很难读。
async function bootRenderer() {
  if (!THREE) {
    const rt = await loadThreeRuntime();
    THREE = rt.THREE;
    EffectComposer = rt.EffectComposer;
    RenderPass = rt.RenderPass;
    UnrealBloomPass = rt.UnrealBloomPass;
    buildScene = rt.buildScene;
    Roamer = rt.Roamer;
    raycaster = new THREE.Raycaster();
  }
  renderer = new THREE.WebGLRenderer({ canvas: $('#scene-canvas'), antialias: true, preserveDrawingBuffer: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  // 实时阴影 + 按设备选画质档位
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  setQuality(isMobile ? 'mid' : 'high');
  camera = new THREE.PerspectiveCamera(68, 1, 0.1, 900);
  roamer = new Roamer(camera, $('#scene-canvas'));
  roamer.onLockChange = locked => {
    // 记下「刚松手」的时刻：Esc 先被浏览器用来退出指针锁，若紧接着又派发一次
    // keydown，就不能顺手把人踢出整个场景（见 bind() 里的 Esc 分支）。
    if (!locked) lastUnlockAt = performance.now();
    syncRoamChrome();
  };
  composer = new EffectComposer(renderer);
  bloomPass = new UnrealBloomPass(new THREE.Vector2(innerWidth, innerHeight), 0.55, 0.5, 0.82);
  composer.addPass(new RenderPass(new THREE.Scene(), camera));
  composer.addPass(bloomPass);
  addEventListener('resize', resizeStage);
  resizeStage();
}

/**
 * 确保 3D 渲染器就绪。
 * - 并发安全：连点两次不会初始化两遍
 * - 失败可重试：three 走 CDN，网络抖动后再次点击能重新加载
 */
function ensureRenderer() {
  if (renderer) return Promise.resolve();
  if (!rendererPromise) {
    rendererPromise = bootRenderer().catch(err => {
      rendererPromise = null;
      throw err;
    });
  }
  return rendererPromise;
}

function resizeStage() {
  if (!renderer) return;
  renderer.setSize(innerWidth, innerHeight);
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  if (composer) composer.setSize(innerWidth, innerHeight);
}

// 把注意力交给 3D 屏：焦点 + 一句话播报。
// 为什么要两样：焦点决定「接下来的 Tab 从哪开始」，播报决定「读屏用户知道
// 自己到了哪、以及怎么退出去」—— canvas 是 aria-hidden，不播报就等于什么都没发生。
function focusStage(spotName) {
  const stage = $('#stage');
  stage.setAttribute('aria-label', '3D 漫游：' + spotName);
  stage.focus({ preventScroll: true });
  // 兜底：从详情弹窗进来时，背景的 inert 是 MutationObserver 异步解开的，
  // 极少数时序下这一下 focus() 会落在仍然 inert 的元素上（静默失效）。
  // 下一帧再校一次，焦点不在这一屏就重来一遍。
  if (document.activeElement !== stage) {
    requestAnimationFrame(() => { if (!stage.hidden) stage.focus({ preventScroll: true }); });
  }
  const live = $('#stage-status');
  if (live) live.textContent = '进入「' + spotName + '」的 3D 漫游。按 Esc 或 Tab 到「回到门口」离开。';
}

// ═════════ 键盘漫游 ═════════
// 这一屏的唯一入口原来是「点击画面」——一个不可聚焦的热区。指针锁又必须由一次
// 真实点击触发，于是纯键盘/读屏用户进来之后：Tab 只到页头三颗按钮，回车空格全无反应，
// 画布还是 aria-hidden 的。等于这一屏对他们完全不存在。
// 现在锁屏层里有一颗普通按钮：键盘敲它进 roam.keyboardMode（不锁指针也能走），
// 方向键环视、WASD 移动、Esc 退回锁屏层而不是直接踢出景点。
// 「在漫游中」的判定必须只有这一份：鼠标锁、移动端摇杆、键盘模式三种入口各自置位，
// 判断散在多处就会彼此打架（热点提示只在鼠标下出现之类）。
function roamActive() {
  return !!roamer && (roamer.locked || (isMobile && roamer.touchRunning) || roamer.keyboardMode);
}

function startKeyboardRoam() {
  if (!roamer || !running) return;
  roamer.keyboardMode = true;
  syncRoamChrome();
  const stage = $('#stage');
  if (stage && document.activeElement !== stage) stage.focus({ preventScroll: true });
  const live = $('#stage-status');
  if (live) {
    live.textContent = '进入漫游。方向键环视，W A S D 移动，按住 Shift 疾走，' +
      'E 留足迹，G 看解说，Esc 退出漫游。';
  }
}

function exitKeyboardRoam(focusBack = true) {
  if (!roamer || !roamer.keyboardMode) return;
  roamer.keyboardMode = false;
  syncRoamChrome();
  // 和指针锁的「松手」同一套时序：按住 Esc 会连发 keydown，先记下时刻，
  // 让紧随其后的那几次落在 400ms 宽限里，不至于一口气退出整个景点。
  lastUnlockAt = performance.now();
  // 退回锁屏层，而不是离开这一屏：Esc 在浏览器里本来就是「松手」的意思，
  // 键盘用户按它是想停下脚步，不是想走出这个景点。
  if (focusBack) $('#roam-start')?.focus({ preventScroll: true });
  const live = $('#stage-status');
  if (live) live.textContent = '已退出漫游，回到进入按钮。再按一次回车可以继续走，Tab 可到「回到门口」离开。';
}

// 锁屏层 / 准星 / 键盘提示三处的显隐，统一由「当前处于哪种漫游态」算出来，
// 免得三个入口各写一遍、漏掉一处就出现「进了漫游但提示层还挡着」。
function syncRoamChrome() {
  const active = roamActive();
  $('#lock-mask').hidden = active;
  $('#crosshair').style.display = active ? 'block' : 'none';
  const kbd = !!(roamer && roamer.keyboardMode);
  // 「方向键环视」只在键盘漫游里出现；Esc 在指针锁下是「松手」，键盘模式里没有
  // 指针可松，改成「退出漫游」——同一块底栏，别让两种说法同时挂在屏幕上。
  $('#hud-arrow').hidden = !kbd;
  $('#hud-esc-label').textContent = kbd ? '退出漫游' : '松手';
  if (!active) { $('#hotspot-tip').hidden = true; $('#fp-tip').hidden = true; }
  if (isMobile) $('#touch-controls').hidden = !active;
}

async function enterSpot(prov, city, spot, opts = {}) {
  try {
    await ensureRenderer();
  } catch (e) {
    // 两种失败要分开说：设备/浏览器压根不支持 WebGL 时重试多少次都一样，
    // 笼统报「请检查网络」会让用户反复点（老 IE 内核、禁用了硬件加速的浏览器都属这种）。
    if (!hasWebGL()) toast('当前浏览器不支持 WebGL，无法进入 3D 漫游', 3600);
    else toast('3D 引擎加载失败，请检查网络后重试', 3200);
    return;
  }
  activeSpot = { name: spot.n, tag: SPOT_TYPE[spot.t]?.label || '' };
  activeCtx = { prov: prov.n, city: city.n, spotName: spot.n, spotType: spot.t };
  store.visitSpot(prov.n + '|' + city.n + '|' + spot.n);

  const themeKey = resolveTheme(store.getTheme());
  const sceneKey = PRO_SCENES[city.n + '|' + spot.n] || (SPOT_TYPE[spot.t] || SPOT_TYPE.park).scene;
  const seed = spotSeed(spot.n);
  built = buildScene(sceneKey, themeKey, renderer, seed);
  // 真实照片看板：让程序化场景里也带着该景点的真实样貌
  heroBillboard = addHeroBillboard(built.scene, getSpotCover(spot.n, prov.n, spot.t, SPOT_KEY.get(spot)), built.spawn.pos);
  roamer.boundR = built.boundR;
  roamer.groundHeight = built.groundHeight;
  roamer.colliders = built.colliders || [];
  roamer.spawnAt(built.spawn.pos, built.spawn.yaw);
  // 上一场残留的按键/摇杆值不能带进新场景，否则一进来人物就自己走
  roamer.resetInput();
  resetTouchInput?.();
  roamer.enabled = true;

  composer.passes = [];
  composer.addPass(new RenderPass(built.scene, camera));
  const bs = { dawn: 0.5, day: 0.35, dusk: 0.75, night: 0.95 }[themeKey] || 0.55;
  bloomPass.strength = bs;
  composer.addPass(bloomPass);

  $('#hud-spot-name').textContent = activeSpot.name;
  $('#hud-spot-tag').textContent = prov.n + ' · ' + city.n + ' · ' + themeLabel(themeKey);
  $('#lock-title').textContent = '点击画面，进入' + activeSpot.name;

  fpMarkers = [];
  for (const f of store.footprintsOf(prov.n + '|' + city.n + '|' + spot.n)) addFpMarker(f);

  show('#stage');
  // 每次进场都从「还没开始走」算起：上次靠键盘离开时 keyboardMode 可能还是 true，
  // 带过来的话这一屏会一进来就处于漫游态、锁屏层不显示。
  roamer.keyboardMode = false;
  syncRoamChrome();
  // 换屏之后焦点必须跟着走。
  // 从详情弹窗进来时，「进入 3D 漫游」那颗按钮随弹窗一起被隐藏了，浏览器
  // 把焦点扔回 <body>（2026-12-10 实测 activeElement=BODY）：此刻键盘按什么
  // 都没反应，读屏软件也不知道已经换了一屏，画面（canvas）还是 aria-hidden 的。
  // 把焦点交给 #stage 本身（tabindex=-1 的区域，名称带景点名），读屏会先念
  // 「3D 漫游：拙政园」，再按一次 Tab 就到「回到门口」。
  //
  // 切时辰走的是「拆了重建同一屏」，那条路不该抢焦点（用户正停在自己的按钮上），
  // 由调用方传 moveFocus:false 跳过。
  if (opts.moveFocus !== false) focusStage(spot.n);
  if (isMobile) { roamer.touchRunning = false; $('#touch-controls').hidden = true; }
  clock = new THREE.Clock();
  running = true;
  coverShotAt = performance.now() + 2600;
  loop();
  // 免责提示
  setTimeout(() => toast('场景由程序实时生成，仅供娱乐参考，不代表实景', 3500), 800);
}

// 释放当前 3D 场景占用的 GPU 资源。
// 场景里的材质与贴图大多走全局缓存（matT / textures.js 的 memo），不能碰；
// 每次建场景现做、必须显式释放的是两样：实景看板（贴图 + 材质）和 PMREM 环境贴图。
// 它们都不在缓存里，漏 dispose 就是每次进出/切时辰净增几 MB 显存。
function releaseScene() {
  if (heroBillboard) {
    built && built.scene && built.scene.remove(heroBillboard);
    disposeBillboard(heroBillboard);
    heroBillboard = null;
    heroBillboardState = 'none';
  }
  if (built) {
    built.scene.traverse(o => {
      if (o.geometry) o.geometry.dispose();
      // 阴影贴图是首次渲染时按需创建的 render target（2048²），
      // 跟着几何体一起烂在显存里 —— 每次重建场景就多一张。
      if (o.isLight && o.shadow && o.shadow.map) {
        o.shadow.map.dispose();
        o.shadow.map = null;
      }
    });
    if (built.envRT) built.envRT.dispose();
    built = null;
  }
}

function leaveSpot() {
  running = false;
  roamer.enabled = false;
  roamer.touchRunning = false;
  roamer.keyboardMode = false;
  roamer.unlock();
  roamer.resetInput();
  resetTouchInput?.();
  if (isMobile) $('#touch-controls').hidden = true;
  releaseScene();
  fpMarkers = [];
  closeNote();
  closeSpotDetail(false);
  // 这一屏的播报位清空：同一处景点二次进入时，文本若和上次一模一样，
  // live region 不会重新播报。
  const live = $('#stage-status');
  if (live) live.textContent = '';
  // 焦点要跟着回列表，否则又掉回 <body>：从 3D 出来之后 Tab 得从头走一遍页头
  // 才碰得到卡片。回到的是「门口」（全国列表），所以落第一张省卡。
  // 顺序不能反：焦点落点写在 renderNav 里，而 focus() 对 hidden 容器里的元素
  // 是空操作 —— 必须先 show('#home') 再 renderHome()（同一帧内，不会闪）。
  navFocus = { key: null };
  show('#home');
  renderHome();
}

function loop() {
  if (!running || !built) return;
  requestAnimationFrame(loop);
  const dt = Math.min(clock.getDelta(), 0.05);
  const t = clock.elapsedTime;
  roamer.update(dt);
  built.update(dt, t);
  if (heroBillboard) heroBillboard.quaternion.copy(camera.quaternion);
  checkHotspot();
  checkFpAim();
  composer.render();
  if (coverShotAt && performance.now() > coverShotAt) { coverShotAt = 0; shootCover(); }
}

function shootCover() {
  try {
    // 场景是程序实时生成的（页面上也明写着"不代表实景"）。
    // 早先这里无条件把场景截图存成景点封面，结果「故宫」的封面变成一片
    // 通用地形灰底，真实照片被顶掉了。现在只在完全没有真实照片时兜底。
    if (store.getCover(activeCtx.prov + activeCtx.city + activeCtx.spotName)) return;
    const real = getSpotCover(activeCtx.spotName, activeCtx.prov, activeCtx.spotType,
      activeCtx.prov + '|' + activeCtx.city + '|' + activeCtx.spotName);
    if (real && !real.startsWith('data:')) return;
    const src = $('#scene-canvas');
    const c = document.createElement('canvas');
    c.width = 400; c.height = 240;
    c.getContext('2d').drawImage(src, 0, 0, src.width, src.height, 0, 0, 400, 240);
    const key = activeCtx.prov + activeCtx.city + activeCtx.spotName;
    // evict:false —— 这张是程序生成的兜底图，不值得为它扔掉用户自己选的照片。
    // 存不下就算了，下次进入再截一张，代价只是一次 canvas 拷贝。
    store.setCover(key, c.toDataURL('image/jpeg', 0.62), { evict: false });
  } catch (e) { /* 忽略 */ }
}

let nearHotspot = null;
function checkHotspot() {
  if (!roamActive()) return;
  const p = camera.position;
  nearHotspot = null;
  let best = 5.0;
  for (const h of built.hotspots) {
    const d = Math.hypot(p.x - h.pos[0], p.z - h.pos[2]);
    if (d < best) { best = d; nearHotspot = h; }
  }
  const tip = $('#hotspot-tip');
  if (nearHotspot) {
    tip.innerHTML = '<b>' + nearHotspot.name + '</b><span>' + nearHotspot.desc + ' — 按 E 留足迹 · 按 G 看解说</span>';
    tip.hidden = false;
  } else tip.hidden = true;
}

function addFpMarker(f) {
  const color = MOOD_COLOR[f.mood] || 0xd3b98a;
  const grp = new THREE.Group();
  const beam = new THREE.Mesh(
    new THREE.CylinderGeometry(0.16, 0.3, 3.2, 6, 1, true),
    new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.35, blending: THREE.AdditiveBlending, side: THREE.DoubleSide, depthWrite: false })
  );
  beam.position.y = 1.6;
  const orb = new THREE.Mesh(new THREE.IcosahedronGeometry(0.22, 1),
    new THREE.MeshStandardMaterial({ color, emissive: color, emissiveIntensity: 1.6 }));
  orb.position.y = 3.4;
  grp.add(beam, orb);
  const gy = built.groundHeight(f.pos[0], f.pos[2]);
  grp.position.set(f.pos[0], gy, f.pos[2]);
  built.scene.add(grp);
  fpMarkers.push({ hit: beam, grp, data: f });
  beam.userData.fp = f;
}

function checkFpAim() {
  const tip = $('#fp-tip');
  if (!roamActive() || !fpMarkers.length) { tip.hidden = true; return; }
  raycaster.setFromCamera({ x: 0, y: 0 }, camera);
  raycaster.far = 26;
  const hits = raycaster.intersectObjects(fpMarkers.map(m => m.hit), false);
  if (hits.length) {
    const f = hits[0].object.userData.fp;
    const d = new Date(f.ts);
    tip.innerHTML = '';
    const b = document.createElement('div');
    b.textContent = MOOD_EMOJI[f.mood] + ' ' + (f.text ? (f.text.length > 42 ? f.text.slice(0, 42) + '…' : f.text) : '（什么也没写）');
    const em = document.createElement('em');
    em.textContent = (d.getMonth() + 1) + '月' + d.getDate() + '日 · ' + f.score + '分 · ' + (f.place || '');
    tip.appendChild(b); tip.appendChild(em);
    tip.hidden = false;
  } else tip.hidden = true;
}

// 场景内标志地点图文解说（按 G）
// 和备注弹窗一样，关掉后要回到「刚才那种漫游」：鼠标用户锁指针，键盘用户把焦点
// 还给 3D 屏继续走。原来「继续漫游」按钮写死 requestPointerLock，键盘用户按下去
// 就被塞进指针锁（没有鼠标 = 动不了），和 returnToRoam 注释里修过的是同一个毛病。
// 另加一道序号闸：历史沿革/全景是异步取的，关掉弹窗或换了热点后迟到的回调不能再写进 DOM。
let detailSeq = 0;
function closeSpotDetail(resume = true) {
  const m = $('#spot-detail-modal');
  if (!m || m.hidden) return;
  detailSeq++;                 // 取消尚未返回的历史/全景回调
  m.hidden = true;
  if (resume) returnToRoam();
}

async function openSpotDetail() {
  const detailModal = $('#spot-detail-modal');
  if (!nearHotspot || !detailModal || !detailModal.hidden) return;
  const openProv = activeCtx.prov, openCity = activeCtx.city, openSpot = activeSpot;
  const seq = ++detailSeq;
  roamer.unlock();
  $('#detail-title').textContent = nearHotspot.name + ' · ' + openSpot.name;
  $('#detail-desc').textContent = nearHotspot.desc;
  // 通用解说扩写
  const extra = '这是「' + openSpot.name + '」里一处值得停下来的地方。' + nearHotspot.desc +
    '走近它，感受当下——风、光、声音，和你自己。在这里按 E 可以留下一枚专属足迹。';
  $('#detail-long').textContent = extra;
  $('#detail-img').src = getSpotCover(openSpot.name, openProv, openSpot.t,
    SPOT_KEY.get(openSpot));
  $('#detail-img').onerror = () => { $('#detail-img').style.display = 'none'; };
  $('#detail-img').style.display = 'block';
  const histBox = $('#detail-history');
  const histText = $('#detail-history-text');
  if (histBox) histBox.hidden = true;
  detailModal.hidden = false;

  // 真实历史来历（来自维基正文长介绍）
  if (histBox && histText) {
    try {
      // 与详情页同一套键：3D 里看的也是「这一处」，不能按裸名去取
      const key = spotDescKey(openProv, openCity, openSpot.name);
      const db = await loadLongChunk(longChunkIndex(openProv, openCity));
      if (seq !== detailSeq || detailModal.hidden) return;
      const real = db[key] || db[openSpot.name];
      if (real) {
        histText.textContent = real;
        histBox.hidden = false;
      }
    } catch (e) { /* 无长介绍则不显示 */ }
  }
  // 场景内也能直接看实景全景
  const pbtn = $('#detail-pano');
  if (pbtn) {
    pbtn.hidden = true;
    panoShardLoad(openProv).then(() => {
      if (seq !== detailSeq || detailModal.hidden) return;
      // 3D 里看的也是「这一处」，全景同样用分城键取（只下本省那片）
      const p = pickBySpotKey(k => panoShardGet(openProv, k),
        SPOT_KEY.get(openSpot), openSpot.name);
      if (p && p.url) {
        pbtn.hidden = false;
        pbtn.textContent = p.type === 'sphere' ? '🖐 360° 全景' : '🖐 宽幅全景';
        pbtn.onclick = () => openPano({ url: p.url, type: p.type, title: openSpot.name, w: p.w, h: p.h });
      }
    });
  }
}

// ═════════ 无障碍单选组 ═════════
// 站里有四组「从若干项里选一个」的按钮：足迹心情（5 个表情）、打分（10 颗星）、
// 档案心情（5 个表情）、问卷选项。改之前共同的毛病是：
//   · 名字只有 emoji 或「★」，读屏念出来是「星 按钮」，既不知道是第几分，也不知道怎么用；
//   · 选中只靠 .on 换个颜色（WCAG 1.4.1：状态不能只靠颜色传达）；
//   · 10 颗星要按 10 次 Tab，方向键完全没用。
// 这里统一补成 radiogroup：容器给组名，每项给「几分 / 哪种心情」的名字与 aria-checked，
// Tab 只停在选中那一项（roving tabindex），方向键 / Home / End 移动并选中。
// 点击仍走各按钮原本的监听——这一层只改语义与键盘，不接管业务状态。
function setupRadioGroup(box, label, labelOf) {
  const btns = [...box.querySelectorAll('button')];
  const api = {
    btns,
    // 选中下标（0 基）；-1 表示还没选
    select(i) {
      btns.forEach((b, k) => {
        b.setAttribute('aria-checked', String(k === i));
        b.tabIndex = k === i ? 0 : -1;
      });
      // 一个都没选时也得让组能被 Tab 进来，否则键盘用户根本到不了这里
      if (i < 0 && btns.length) btns[0].tabIndex = 0;
    },
  };
  box.setAttribute('role', 'radiogroup');
  box.setAttribute('aria-label', label);
  btns.forEach((b, i) => {
    b.setAttribute('role', 'radio');
    b.setAttribute('aria-label', labelOf(b, i));
    b.addEventListener('keydown', e => {
      const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
      let next = null;
      if (step) next = (i + step + btns.length) % btns.length;   // 首尾循环，和原生 radio 一致
      else if (e.key === 'Home') next = 0;
      else if (e.key === 'End') next = btns.length - 1;
      if (next === null) return;
      e.preventDefault();
      btns[next].click();     // 选中逻辑仍由各按钮自己的监听负责
      btns[next].focus();
    });
  });
  api.select(-1);
  return api;
}

// ═════════ 记录弹窗 ═════════
let noteMood = 4, noteScore = 8;
let noteStarGroup = null, noteMoodGroup = null, profileMoodGroup = null;
function openNote() {
  if (!roamActive()) return;
  roamer.unlock();
  const place = nearHotspot ? nearHotspot.name : '某处';
  $('#note-title').textContent = '此刻 · ' + activeSpot.name + ' · ' + place;
  $('#note-text').value = '';
  setNoteMood(4); setNoteScore(8);
  $('#note-modal').hidden = false;
  setTimeout(() => $('#note-text').focus(), 60);
}
function closeNote() { $('#note-modal').hidden = true; }

// 关掉备注弹窗后回到刚才那种漫游：鼠标用户接着锁指针环视，键盘用户原地继续走。
// 原来这里无条件 requestPointerLock，键盘模式下等于是把人家关进「已进入但动不了」的状态。
function returnToRoam() {
  if (roamer && roamer.keyboardMode) {
    const stage = $('#stage');
    if (stage) stage.focus({ preventScroll: true });
    return;
  }
  $('#scene-canvas').requestPointerLock?.();
}
function setNoteMood(v) {
  noteMood = v;
  document.querySelectorAll('#note-moods button').forEach(b => b.classList.toggle('on', +b.dataset.mood === v));
  noteMoodGroup?.select(v - 1);
}
function setNoteScore(v) {
  noteScore = v;
  $('#note-score-num').textContent = v;
  document.querySelectorAll('#note-stars button').forEach(b => b.classList.toggle('on', +b.dataset.v <= v));
  // 视觉上 1..v 颗都点亮（递进感），语义上「得分」只有一个，所以 aria-checked 只挂第 v 颗
  noteStarGroup?.select(v - 1);
}
function submitNote() {
  const p = camera.position;
  const spotKey = activeCtx.prov + '|' + activeCtx.city + '|' + activeCtx.spotName;
  const f = store.addFootprint({
    spot: spotKey,
    prov: activeCtx.prov, city: activeCtx.city, spotName: activeCtx.spotName,
    place: nearHotspot ? nearHotspot.name : '某处',
    pos: [p.x, p.y - 1.65, p.z],
    mood: noteMood, score: noteScore,
    text: $('#note-text').value.trim(),
  });
  addFpMarker(f);
  closeNote();
  // 没落盘就别报"足迹已留下"——重开页面这条会消失，用户会以为站点在骗人
  toast(store.lastSaveOk
    ? '足迹已留下 · ' + titleFor(store.data.footprints.length)
    : '本机存储已满，这条足迹没能存档', store.lastSaveOk ? 2600 : 3600);
  returnToRoam();
}

// ═════════ 心情鉴定 ═════════
// 画卡与文字版必须同时更新：卡面上有的（类型码、称号、判词、四项指标、宜忌、
// 幸运物、编号），#mood-alt 里也要有。否则读屏用户打开这张卡只会听到
// 「图像」，报告内容一个字都拿不到。两处入口（当天足迹 / 问卷）都走这里。
function showMoodCard(r) {
  drawMoodCard($('#mood-canvas'), r);
  $('#mood-alt').textContent = moodCardAlt(r);
  $('#mood-title').textContent = '今日心情鉴定 · ' + r.title;
}

function openMood() {
  const fps = store.todayFootprints();
  if (!fps.length) { openQuiz(); return; }
  roamer?.unlock?.();
  const r = analyzeToday(fps, store.data.user?.name);
  showMoodCard(r);
  $('#mood-modal').hidden = false;
}

// ═════════ 心情问卷（无足迹时替代方案） ═════════
const QUIZ_POOL = [
  { q: '现在的你，更接近哪种状态？', opts: [
    { text: '充满电了，想搞点事', mood: 5, keywords: '开心 快乐 爽 棒' },
    { text: '还行，平平淡淡才是真', mood: 3, keywords: '平静 安静 放松 自在' },
    { text: '有点累，想躺平', mood: 2, keywords: '累 疲惫 丧 低落' },
    { text: '碎掉了，别碰我', mood: 1, keywords: '难过 崩溃 想哭 撑不住' },
  ]},
  { q: '如果现在给你一天假，你会？', opts: [
    { text: '冲出去浪！', mood: 5, keywords: '开心 快乐 惊喜 浪漫' },
    { text: '找个安静的地方待着', mood: 3, keywords: '安静 平静 放空 慢慢' },
    { text: '睡到自然醒，谁也别找我', mood: 2, keywords: '累 疲惫 孤独 空虚' },
    { text: '大概也提不起劲', mood: 1, keywords: '难过 丧 失落 撑不住' },
  ]},
  { q: '最近脑子里循环播放的是？', opts: [
    { text: '哈哈哈今天也好开心', mood: 5, keywords: '哈哈 开心 高兴 嘻嘻' },
    { text: '一些不确定的事，纠结', mood: 2, keywords: '为什么 如果 怎么办 纠结 犹豫 后悔' },
    { text: '算了，想通了，无所谓', mood: 4, keywords: '想通 算了 没事 放下 释然 接受' },
    { text: '气死我了！！', mood: 2, keywords: '气 烦死 讨厌 怒 离谱 无语 爆炸' },
  ]},
  { q: '此刻窗外的天气，像你的心情吗？', opts: [
    { text: '像，晴空万里', mood: 5, keywords: '开心 美好 幸福 阳光' },
    { text: '像，阴沉沉的', mood: 2, keywords: '难过 郁闷 低落 空虚' },
    { text: '不像，我内心比天气复杂', mood: 3, keywords: '纠结 矛盾 想不通 犹豫' },
    { text: '没注意窗外，沉浸在自己的世界', mood: 3, keywords: '安静 发呆 放空 平静' },
  ]},
  { q: '用一道菜形容今天的自己？', opts: [
    { text: '火锅——热辣滚烫，活力满满', mood: 5, keywords: '开心 爽 快乐 棒' },
    { text: '白粥——平平淡淡，没啥味道', mood: 3, keywords: '平静 安静 放松 无所谓' },
    { text: '苦瓜——苦，但得咽下去', mood: 2, keywords: '累 烦 焦虑 压力 熬' },
    { text: '碎掉的饼干——拼不回去了', mood: 1, keywords: '难过 心碎 崩溃 想哭' },
  ]},
  { q: '如果情绪有重量，你现在背着多少？', opts: [
    { text: '轻飘飘的，快飞起来了', mood: 5, keywords: '开心 快乐 幸福 美好 惊喜' },
    { text: '正常负重，还撑得住', mood: 3, keywords: '平静 放松 自在 还好' },
    { text: '有点沉，步子慢了', mood: 2, keywords: '累 疲惫 压力 焦虑 丧' },
    { text: '快被压垮了', mood: 1, keywords: '崩溃 撑不住 难过 想哭 空虚' },
  ]},
  { q: '此刻最想对世界说一句？', opts: [
    { text: '今天也是元气满满的一天！', mood: 5, keywords: '开心 快乐 哈哈 棒 感动' },
    { text: '别来烦我，我想静静', mood: 2, keywords: '烦 安静 平静 放空 独处' },
    { text: '算了，都这样了', mood: 3, keywords: '算了 想通 放下 无所谓 释然' },
    { text: '为什么偏偏是我', mood: 1, keywords: '为什么 难过 委屈 不公 想哭' },
  ]},
  { q: '今晚睡前你会？', opts: [
    { text: '带着笑意入睡', mood: 5, keywords: '开心 幸福 满足 快乐 温柔' },
    { text: '刷会儿手机就睡了', mood: 3, keywords: '平静 放松 安静 无所谓' },
    { text: '翻来覆去想事情', mood: 2, keywords: '纠结 犹豫 后悔 如果 怎么办 想不通' },
    { text: '可能又睡不着了', mood: 1, keywords: '焦虑 难过 累 撑不住 空虚 孤独' },
  ]},
];

let quizAnswers = [];

function openQuiz() {
  roamer?.unlock?.();
  quizAnswers = [];
  // 随机抽 4 题
  const shuffled = [...QUIZ_POOL].sort(() => Math.random() - 0.5);
  const picked = shuffled.slice(0, 4);
  const body = $('#quiz-body');
  body.innerHTML = '';
  picked.forEach((item, qi) => {
    const div = document.createElement('div');
    div.className = 'quiz-item';
    div.innerHTML = '<p class="quiz-q">' + (qi + 1) + '. ' + item.q + '</p><div class="quiz-opts"></div>';
    const optsDiv = div.querySelector('.quiz-opts');
    const group = { ref: null };
    item.opts.forEach((opt, oi) => {
      const btn = document.createElement('button');
      btn.className = 'quiz-opt';
      btn.textContent = opt.text;
      btn.addEventListener('click', () => {
        optsDiv.querySelectorAll('.quiz-opt').forEach(b => b.classList.remove('on'));
        btn.classList.add('on');
        group.ref?.select(oi);
        quizAnswers[qi] = opt;
        checkQuizReady(picked.length);
      });
      optsDiv.appendChild(btn);
    });
    // 一组选项就是一道单选题：组名用题干，否则读屏只会连着念四个选项，
    // 听不出它们在答哪一问。
    group.ref = setupRadioGroup(optsDiv, '第 ' + (qi + 1) + ' 题：' + item.q, b => b.textContent);
    body.appendChild(div);
  });
  $('#quiz-submit').disabled = true;
  $('#quiz-modal').hidden = false;
}

function checkQuizReady(total) {
  const answered = quizAnswers.filter(Boolean).length;
  $('#quiz-submit').disabled = answered < total;
}

function submitQuiz() {
  // 将问卷答案转换为虚拟足迹数据，喂给 analyzeToday
  const fakeFps = quizAnswers.filter(Boolean).map((opt, i) => ({
    mood: opt.mood,
    score: opt.mood * 2,
    text: opt.keywords,
    ts: Date.now() - i * 60000,
  }));
  $('#quiz-modal').hidden = true;
  const r = analyzeToday(fakeFps, store.data.user?.name);
  showMoodCard(r);
  $('#mood-modal').hidden = false;
}

// ═════════ 每日一签 ═════════
const FORTUNE_LEVELS = ['上上签 · 万事可期', '上签 · 好事将近', '中签 · 稳中向好', '上签 · 否极泰来'];
const FORTUNE_YI = ['宜发呆', '宜散步', '宜吃好的', '宜早睡', '宜放空', '宜见想见的人', '宜不解释', '宜绕路走'];
const FORTUNE_JI = ['忌内耗', '忌复盘', '忌已读不回', '忌自我审判', '忌翻旧账', '忌硬撑', '忌解释', '忌卷'];

function openFortune() {
  const key = new Date().toISOString().slice(0, 10);
  let idx = store.getFortune(key);
  if (idx === undefined) { idx = Math.floor(Math.random() * FORTUNES.length); store.setFortune(key, idx); }
  const [main, sub] = FORTUNES[idx];
  // 签文编号（日期+序号，增加收藏感）
  const serial = '第 ' + String(idx + 1).padStart(2, '0') + ' 签 · ' + key.replace(/-/g, '.');
  // 签文等级（基于 idx 确定性分配，同一天不变）
  const level = FORTUNE_LEVELS[idx % FORTUNE_LEVELS.length];
  // 宜忌
  const yi = FORTUNE_YI[idx % FORTUNE_YI.length];
  const ji = FORTUNE_JI[(idx + 3) % FORTUNE_JI.length];
  $('#fortune-serial').textContent = serial;
  $('#fortune-level').textContent = level;
  $('#fortune-text').textContent = main;
  $('#fortune-sub').textContent = sub;
  $('#fortune-yiji').textContent = yi + '  /  ' + ji;
  $('#fortune-modal').hidden = false;
}

// ═════════ 事件绑定 ═════════
function bind() {
  // 跳过导航：键盘用户进站后要按 5 次 Tab 才过得了头部那排按钮（摇一签/碎碎平安/
  // 鉴定/我的/收工）。这个按钮平时藏在视口上方，聚焦时才滑进来，激活即落到列表
  // 第一张卡 —— 没有卡（空列表/还没渲染完）就落到容器本身。
  const skip = $('#skip-link');
  if (skip) skip.addEventListener('click', () => {
    const first = document.querySelector('#spot-grid .spot-card');
    if (first) { first.focus(); return; }
    const grid = $('#spot-grid');
    grid.tabIndex = -1;
    grid.focus();
  });

  $('#intro-x').addEventListener('click', () => { $('#intro-modal').hidden = true; });
  $('#intro-modal').addEventListener('click', e => { if (e.target.id === 'intro-modal') $('#intro-modal').hidden = true; });

  // 搜索
  $('#search-btn').addEventListener('click', doSearch);
  // 实时搜索：输入即搜（防抖 220ms），回车立即搜
  // 输入法组字期间不动：拼音/候选串不是最终关键词，等 compositionend 再按定稿搜一次
  // （Chrome 的定稿 input 事件在 compositionend 之前、且带 isComposing=true，不能靠它兜底）
  const si = $('#search-input');
  // 聚焦搜索框就开始预取完整景点表：打字的这一两秒正好盖住下载，
  // 真正敲下去时名称命中不用等（点进某座城市那条路也有自己的 ensureSpots）。
  si.addEventListener('focus', () => {
    if (!spotsReady) ensureSpots().catch(() => {});
  });
  let searchComposing = false;
  si.addEventListener('compositionstart', () => {
    searchComposing = true;
    clearTimeout(searchTimer);
  });
  si.addEventListener('compositionend', () => {
    searchComposing = false;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => doSearch(), 220);
  });
  si.addEventListener('blur', () => { searchComposing = false; });
  si.addEventListener('input', e => {
    if (searchComposing || (e && e.isComposing)) return;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => doSearch(), 220);
  });
  si.addEventListener('keydown', e => {
    // 组字中的 Enter/Esc/↓ 都归输入法（选字、撤候选、翻候选）
    if (searchComposing || isImeKey(e)) return;
    if (e.key === 'Enter') { clearTimeout(searchTimer); doSearch(); }
    // 输入框里按 ↓ 直接落到第一条结果，不用再摸鼠标
    else if (e.key === 'ArrowDown') {
      const first = document.querySelector('#search-results.show .sr-item');
      if (first) { e.preventDefault(); first.focus(); }
    }
    else if (e.key === 'Escape') { si.value = ''; doSearch(); si.blur(); }
  });
  // 快捷键：/ 聚焦搜索框，Esc 关闭结果面板
  document.addEventListener('keydown', e => {
    if (isImeKey(e)) return;
    const tag = (e.target && e.target.tagName || '').toLowerCase();
    const typing = tag === 'input' || tag === 'textarea';
    if (e.key === '/' && !typing) { e.preventDefault(); si.focus(); si.select(); }
    else if (e.key === 'Escape' && $('#search-results').classList.contains('show')) {
      $('#search-results').classList.remove('show');
    }
  });

  let entering = false;
  const tryEnter = async () => {
    if (entering) return;
    entering = true;
    const name = $('#gate-name').value.trim() || '无名氏';
    // 进来时带的链接要先记下来：renderHome 会把层级重置、地址改写成 #/
    const wish = hashParts();
    // 地区数据按需加载（见 china-data-lite.js）：刚在欢迎页里敲完名字的，
    // 多半在 focus 输入框时就已经下好了省/市目录；没下好就在这里等一下再渲染，
    // 绝不能拿空 PROVINCES 去 renderHome（会出现一张卡都没有的空网格）。
    // 带着「市/景点」层级的链接进来时再多等一步完整景点表（loadSpots）。
    try {
      await ensureData();
      if (needsSpots(wish)) await ensureSpots();
    } catch (e) {
      entering = false;
      toast('山河数据没加载下来，检查一下网络再点一次。', 4000);
      return;
    }
    store.setUser(name);
    renderHome();
    // 分享链接（#/省、#/省/市、#/省/市/景点）进来的人还没进过站，
    // renderHome 会把层级重置掉，这里再按刚才记下的地址定位一次，
    // 免得"点开链接却回到全国列表"
    if (applyLocation(wish.length ? wish : undefined)) {
      renderNav();
      openPendingSpot();
    }
    show('#home');
    toast('欢迎，' + name + '。夜游神已上线，山河等你。');
    entering = false;
    // 进站落在省网格：这里连「景点图库」也不预热（见 renderNav 的城市层分支）。
    // 省卡封面走 img/cover/，图库（122KB）要等进到城市层才用得上。
    // 3D 运行时不在这里下——它的入口只长在景点详情里，见 openSpot()。
  };
  $('#gate-enter').addEventListener('click', tryEnter);
  $('#gate-name').addEventListener('keydown', e => {
    // 组字中的回车是给输入法「选字」的，不能拿半截拼音去进站
    if (isImeKey(e)) return;
    if (e.key === 'Enter') tryEnter();
  });
  // 一聚焦输入框就开始在后台下地区数据（9 个文件 46KB gzip）：
  // 打字这几秒正好盖住下载时间，点进站时通常已经就绪，不让人干等。
  $('#gate-name').addEventListener('focus', () => {
    if (!dataReady) loadProvinces().catch(() => {});
  }, { once: true });

  $('#btn-logout').addEventListener('click', () => {
    store.clearUser();
    $('#gate-name').value = '';
    show('#gate');
    startGateParticles();
  });
  $('#btn-fortune').addEventListener('click', openFortune);
  $('#btn-mood-home').addEventListener('click', openMood);
  $('#btn-shredder').addEventListener('click', () => {
    $('#shred-text').value = '';
    $('#shredder-modal').hidden = false;
    $('#shredder-modal .modal-card').classList.remove('shredding');
    const cnt = store.data.shredCount || 0;
    $('#shred-count').textContent = cnt > 0 ? '你已亲手粉碎 ' + cnt + ' 段烦恼，它们再也回不来了。' : '第一次来？写点什么，然后让它消失。';
  });
  $('#shred-close').addEventListener('click', () => { $('#shredder-modal').hidden = true; });
  $('#shred-go').addEventListener('click', () => {
    const txt = $('#shred-text').value.trim();
    if (!txt) { toast('先写点什么再粉'); return; }
    const card = $('#shredder-modal .modal-card');
    card.classList.add('shredding');
    setTimeout(() => {
      $('#shredder-modal').hidden = true;
      card.classList.remove('shredding');
      $('#shred-text').value = '';
      // 累计粉碎计数
      store.data.shredCount = (store.data.shredCount || 0) + 1;
      try { localStorage.setItem('other-side-wuxi-v1', JSON.stringify(store.data)); } catch(e) {}
      const blessings = [
        '已粉碎 · 尘归尘，土归土，烦恼归山河',
        '已粉碎 · 碎碎平安，岁岁平安',
        '已粉碎 · 风会替你把它们吹散',
        '已粉碎 · 今晚的月亮不记得这些',
        '已粉碎 · 明天又是新的一天，谁还认识它',
      ];
      toast(blessings[Math.floor(Math.random() * blessings.length)]);
    }, 1150);
  });
  $('#fortune-close').addEventListener('click', () => { $('#fortune-modal').hidden = true; });
  $('#quiz-close').addEventListener('click', () => { $('#quiz-modal').hidden = true; });
  $('#quiz-submit').addEventListener('click', submitQuiz);

  $('#lock-mask').addEventListener('click', () => {
    if (isMobile) {
      roamer.touchRunning = true;
      syncRoamChrome();
    } else {
      roamer.lock();
    }
  });
  // 锁屏层里那颗按钮：鼠标点它 = 和点画面一样（锁指针、鼠标环视）；
  // 键盘回车/空格走键盘漫游 —— 指针锁对没有鼠标的人毫无意义，反而会把画面
  // 变成「已进入但动不了」。这里显式拦 keydown 而不是靠 click 的 detail===0：
  // 合成按键（包括自动化里的 Input.dispatchKeyEvent）不一定会派发那次 click，
  // 拦 keydown 才能保证「按了就进得去」。preventDefault 顺带砍掉浏览器的重复激活。
  $('#roam-start').addEventListener('keydown', e => {
    if (e.code !== 'Enter' && e.code !== 'Space') return;
    e.preventDefault();
    if (isMobile) { roamer.touchRunning = true; syncRoamChrome(); return; }
    startKeyboardRoam();
  });
  $('#roam-start').addEventListener('click', e => {
    // 按钮在锁屏层里，冒泡上去会再触发一次「点画面」，那会把键盘用户又拽回指针锁
    e.stopPropagation();
    if (roamer.keyboardMode) return;      // 键盘那条路已经在 keydown 里进过了
    if (isMobile) { roamer.touchRunning = true; syncRoamChrome(); return; }
    if (e.detail === 0) startKeyboardRoam();   // 读屏/辅助技术直接 activate 的情况
    else roamer.lock();
  });
  $('#btn-back').addEventListener('click', leaveSpot);
  $('#btn-theme').addEventListener('click', () => {
    const cur = resolveTheme(store.getTheme());
    const next = THEME_ORDER[(THEME_ORDER.indexOf(cur) + 1) % THEME_ORDER.length];
    store.setTheme(next);
    if (activeCtx) {
      const ctx = activeCtx;
      leaveSpotSilent();
      // 重新进入同一景点
      const prov = PROVINCES.find(p => p.n === ctx.prov);
      const city = prov.cities.find(c => c.n === ctx.city);
      const spot = city.spots.find(s => s.n === ctx.spotName);
      // 同一屏重建，不抢焦点：用户刚点的「时辰」按钮还在原地，焦点该留在那儿
      enterSpot(prov, city, spot, { moveFocus: false });
      toast('时辰切换 · ' + themeLabel(next));
    }
  });
  $('#btn-mood-scene').addEventListener('click', openMood);

  document.addEventListener('keydown', e => {
    if ($('#stage').hidden || !running) return;
    if (!$('#note-modal').hidden) return;
    // 解说等弹窗盖在 3D 屏上时，整屏被 dialog.js 设为 inert：这时按键属于弹窗，
    // 不能再触发漫游热键（否则按 E 会在解说之上再叠一个足迹弹窗）。
    if ($('#stage').inert) return;
    const active = roamActive();
    // Esc = 离开这一屏。键盘用户没有鼠标去点「回到门口」，而这一屏又是全屏的，
    // Esc 是他们唯一会先试的键（底部的快捷键提示也写着 Esc）。
    // 但**锁着指针时 Esc 是浏览器用来「松手」的**：那一下不能再顺手把人踢出场景，
    // 所以只在未锁定时认；刚松手 400ms 内派发的那次也放过（部分浏览器会补发）。
    // 键盘漫游里 Esc 只退到锁屏层（和指针锁的「松手」同一个语义），再按才离开。
    if (e.code === 'Escape') {
      if (roamer.keyboardMode) { e.preventDefault(); exitKeyboardRoam(); return; }
      if (!active && performance.now() - lastUnlockAt > 400) { e.preventDefault(); leaveSpot(); }
      return;
    }
    // 漫游键不能再顺带滚动页面 / 触发焦点所在按钮的默认行为：
    // 方向键会把整屏顶上去，空格会「点」一次当前聚焦的按钮（例如后退键）。
    if (roamer.keyboardMode && /^(Arrow(Up|Down|Left|Right)|Key[WASD]|Space)$/.test(e.code)) {
      e.preventDefault();
    }
    if (e.code === 'KeyE' && active) openNote();
    if (e.code === 'KeyG' && active) openSpotDetail();
    if (e.code === 'KeyF' && active) { roamer.unlock(); openMood(); }
  });

  document.querySelectorAll('#note-moods button').forEach(b =>
    b.addEventListener('click', () => setNoteMood(+b.dataset.mood)));
  noteMoodGroup = setupRadioGroup($('#note-moods'), '此刻的心情', b => b.getAttribute('aria-label'));
  const stars = $('#note-stars');
  for (let i = 1; i <= 10; i++) {
    const b = document.createElement('button');
    b.dataset.v = i; b.textContent = '★';
    b.addEventListener('click', () => setNoteScore(i));
    stars.appendChild(b);
  }
  noteStarGroup = setupRadioGroup(stars, '给这个地方打个分，满分 10 分', (b, i) => (i + 1) + ' 分');
  profileMoodGroup = setupRadioGroup($('#profile-moods'), '夜游心情', b => b.getAttribute('aria-label'));
  // 和 openNote() 的默认值保持一致：控件初始状态就该是「还可以 + 8 分」，
  // 否则「视觉上亮着第 4 个心情、语义上一个都没选」这种错位会一直躺在那儿。
  setNoteMood(4);
  setNoteScore(8);
  $('#note-cancel').addEventListener('click', () => { closeNote(); returnToRoam(); });
  // 解说弹窗的两颗按钮（原来写在 onclick 里，模块作用域里的 returnToRoam 调不到）
  $('#detail-x')?.addEventListener('click', () => closeSpotDetail());
  $('#detail-continue')?.addEventListener('click', () => closeSpotDetail());
  $('#note-submit').addEventListener('click', submitNote);

  $('#mood-close').addEventListener('click', () => { $('#mood-modal').hidden = true; });
  $('#mood-download').addEventListener('click', () => {
    const a = document.createElement('a');
    a.download = '精神状态鉴定_' + new Date().toISOString().slice(0, 10) + '.png';
    a.href = $('#mood-canvas').toDataURL('image/png');
    a.click();
    toast('卡片已下载，拿去朋友圈抽象吧');
  });

  // ═════════ 移动端触摸控制 ═════════
  if (isMobile) document.body.classList.add('is-mobile');
  initTouchControls();

  // ═════════ 个人主页 ═════════
  $('#btn-profile').addEventListener('click', openProfile);
  $('#profile-close').addEventListener('click', () => { $('#profile-modal').hidden = true; });
  $('#profile-save').addEventListener('click', saveProfile);
  document.querySelectorAll('.pmood').forEach((b, i) => {
    b.addEventListener('click', () => {
      document.querySelectorAll('.pmood').forEach(x => x.classList.remove('on'));
      b.classList.add('on');
      profileMoodGroup?.select(i);
    });
  });
}

// ═════════ 触摸控制初始化 ═════════
// 清掉摇杆/环视的触摸状态（含旋钮视觉位置）。触控被系统打断、切后台、
// 离开场景时都调用，保证下次进来不会带着上一次的推杆值。
let resetTouchInput = null;

function initTouchControls() {
  const base = $('#joystick-base');
  const knob = $('#joystick-knob');
  const lookZone = $('#touch-look-zone');
  if (!base || !lookZone) return;

  let joyId = null, joyCX = 0, joyCY = 0;
  let lookId = null, lookLX = 0, lookLY = 0;
  const maxR = 38;
  const releaseJoy = () => {
    joyId = null;
    knob.style.transform = 'translate(0,0)';
    roamer.touchMove.x = 0;
    roamer.touchMove.y = 0;
  };
  resetTouchInput = () => {
    releaseJoy();
    lookId = null;
    roamer.touchLook.x = 0;
    roamer.touchLook.y = 0;
  };
  window.addEventListener('blur', () => resetTouchInput());
  document.addEventListener('visibilitychange', () => { if (document.hidden) resetTouchInput(); });

  base.addEventListener('touchstart', e => {
    e.preventDefault();
    const t = e.changedTouches[0];
    joyId = t.identifier;
    const rect = base.getBoundingClientRect();
    joyCX = rect.left + rect.width / 2;
    joyCY = rect.top + rect.height / 2;
  }, { passive: false });

  document.addEventListener('touchmove', e => {
    for (const t of e.changedTouches) {
      if (t.identifier === joyId) {
        let dx = t.clientX - joyCX, dy = t.clientY - joyCY;
        const dist = Math.hypot(dx, dy);
        if (dist > maxR) { dx *= maxR / dist; dy *= maxR / dist; }
        knob.style.transform = 'translate(' + dx + 'px,' + dy + 'px)';
        roamer.touchMove.x = dx / maxR;
        roamer.touchMove.y = dy / maxR;
      }
    }
  }, { passive: false });

  const endJoy = e => {
    for (const t of e.changedTouches) {
      if (t.identifier === joyId) releaseJoy();
    }
  };
  document.addEventListener('touchend', endJoy);
  // 系统打断（来电、通知栏下拉、边缘手势）只发 touchcancel 不发 touchend
  document.addEventListener('touchcancel', endJoy);

  // 右侧滑动环视
  lookZone.addEventListener('touchstart', e => {
    e.preventDefault();
    const t = e.changedTouches[0];
    lookId = t.identifier;
    lookLX = t.clientX; lookLY = t.clientY;
  }, { passive: false });

  lookZone.addEventListener('touchmove', e => {
    e.preventDefault();
    for (const t of e.changedTouches) {
      if (t.identifier === lookId) {
        roamer.touchLook.x += (t.clientX - lookLX) * 1.2;
        roamer.touchLook.y += (t.clientY - lookLY) * 1.2;
        lookLX = t.clientX; lookLY = t.clientY;
      }
    }
  }, { passive: false });

  lookZone.addEventListener('touchend', e => {
    for (const t of e.changedTouches) {
      if (t.identifier === lookId) lookId = null;
    }
  });
  lookZone.addEventListener('touchcancel', e => {
    for (const t of e.changedTouches) {
      if (t.identifier === lookId) lookId = null;
    }
  });

  // 触摸按钮
  $('#touch-fp')?.addEventListener('click', () => { if (roamer.touchRunning) openNote(); });
  $('#touch-info')?.addEventListener('click', () => { if (roamer.touchRunning) openSpotDetail(); });
}

// ═════════ 个人主页逻辑 ═════════
function openProfile() {
  const p = store.data.profile || {};
  $('#profile-name').value = store.data.user?.name || '';
  $('#profile-bio').value = p.bio || '';
  $('#profile-city').value = p.city || '';
  $('#profile-avatar').textContent = (store.data.user?.name || '游')[0];
  // 心情选中（语义与视觉一起同步：只看颜色的话读屏用户不知道选的是哪个）
  document.querySelectorAll('.pmood').forEach(b => {
    b.classList.toggle('on', b.dataset.m === p.mood);
  });
  profileMoodGroup?.select(p.mood ? profileMoodGroup.btns.findIndex(b => b.dataset.m === p.mood) : -1);
  // 统计
  const fpCount = store.data.footprints.length;
  const spotCount = Object.keys(store.data.visits).length;
  const shredCount = store.data.shredCount || 0;
  $('#profile-stats').innerHTML =
    '足迹留言：<b>' + fpCount + '</b> 条<br>' +
    '到访景点：<b>' + spotCount + '</b> 个<br>' +
    '粉碎烦恼：<b>' + shredCount + '</b> 段<br>' +
    '当前称号：<b>' + titleFor(fpCount) + '</b>';
  $('#profile-modal').hidden = false;
}

function saveProfile() {
  const name = $('#profile-name').value.trim() || '无名氏';
  const moodBtn = document.querySelector('.pmood.on');
  store.data.profile = {
    bio: $('#profile-bio').value.trim(),
    city: $('#profile-city').value.trim(),
    mood: moodBtn ? moodBtn.dataset.m : '',
  };
  if (store.data.user) store.data.user.name = name;
  try { localStorage.setItem('other-side-wuxi-v1', JSON.stringify(store.data)); } catch(e) {}
  $('#user-name').textContent = name;
  $('#profile-modal').hidden = true;
  toast('档案已保存，继续夜游吧');
}

function leaveSpotSilent() {
  running = false;
  releaseScene();
  roamer.enabled = false;
  fpMarkers = [];
  closeSpotDetail(false);
}

// ═══ 路由：hash 同步 + 记忆上次位置 ═══
// #/江苏        → 江苏省内城市列表
// #/江苏/无锡   → 无锡景点列表
// #/江苏/无锡/鼋头渚 → 直接打开这处景点（分享出去能直达）
function spotHash(prov, city, spot) {
  return '#/' + [prov.n, city.n, spot.n].map(encodeURIComponent).join('/');
}

// 写地址栏。两种写法在这里分流：
//   pushState    —— 用户主动跳转（点卡片、点搜索结果、点相关推荐）。多一条历史，
//                   于是手机上的「后退」是退回上一层，而不是直接离开站点。
//   replaceState —— 程序化回写（首次定位、关详情后把地址收回城市层）。
// 以前一律 replaceState，历史里永远只有进站那一条：看三级页面时误触一次后退，
// 整站就没了，回来还得从头点。
function commitHash(h, mode) {
  if (location.hash === h) { hashPush = false; return; }
  // force：这次替换也要带上「站内条目」标记（同城上一处/下一处复用同一条历史）
  if (hashPush) {
    const st = mode && mode.spot ? { nr: 1, spot: 1, fromSpot: !!mode.fromSpot } : { nr: 1 };
    history.pushState(st, '', h);
  } else if (mode && mode.force) {
    history.replaceState({ nr: 1, spot: 1, fromSpot: !!mode.fromSpot }, '', h);
  } else {
    // 保留当前条目的 state：直达链接（没有标记）关详情时不至于误退到站外
    history.replaceState(history.state, '', h);
  }
  lastLocHash = location.hash;      // 记下已写入的地址，配合后退去重
  hashPush = false;
}

function syncHash() {
  let h = '#/';
  if (nav.level === 'city' && nav.prov) h = '#/' + encodeURIComponent(nav.prov.n);
  else if (nav.level === 'spot' && nav.prov && nav.city) {
    h = '#/' + encodeURIComponent(nav.prov.n) + '/' + encodeURIComponent(nav.city.n);
  }
  commitHash(h);
  try {
    localStorage.setItem('nr_last_nav', JSON.stringify({
      level: nav.level, p: nav.prov && nav.prov.n, c: nav.city && nav.city.n,
    }));
  } catch (e) { /* 隐私模式忽略 */ }
}

// 消费 pendingSpot：地址里指定的景点在对应层级渲染完后弹出来
function openPendingSpot() {
  if (!pendingSpot || nav.level !== 'spot' || !nav.prov || !nav.city) return;
  const s = pendingSpot;
  pendingSpot = null;
  openSpot(nav.prov, nav.city, s);
}

// 地址里的中文是百分号编码的（#/%E5%8C%97%E4%BA%AC/...），跟省名/市名比对前必须先解码。
// 三处路由解析（applyLocation / parseDeepSpot / applyRoute）共用这一份，别再各写一遍。
function hashParts() {
  return (location.hash || '').replace(/^#\/?/, '').split('/').filter(Boolean)
    .map(x => { try { return decodeURIComponent(x); } catch (e) { return x; } });
}

// 上次浏览位置是不是景点层（nr_last_nav 里有市名 = 当时在景点列表/详情）。
function lastNavHasSpot() {
  try {
    const last = JSON.parse(localStorage.getItem('nr_last_nav') || 'null');
    return !!(last && last.p && last.c);
  } catch (e) { return false; }
}

// 这个地址（或没有地址时的「上次位置」）要落到景点层吗？
// 只有景点层才需要完整景点表：一级（#/省）是城市网格、空地址落在全国/城市层，
// 用省/市目录就够。三级地址要查景点名，二级地址是某市景点列表，都要 loadSpots。
// 调用前 PROVINCES 必须已加载（ensureData 之后）。
function needsSpots(parts) {
  if (parts && parts.length) {
    const p = PROVINCES.find(x => x.n === parts[0]);
    if (!p) return lastNavHasSpot();      // 地址无效 → applyLocation 退回上次位置
    if (parts.length === 1) return false;
    return !!p.cities.find(x => x.n === parts[1]);
  }
  return lastNavHasSpot();
}

// parts 可显式传入：启动阶段 renderHome() 会把地址改写成 #/，
// 调用方必须在它之前先把链接取下来，事后用这份快照定位。
function applyLocation(parts = hashParts()) {
  // 1) hash 优先（分享链接可直达）
  if (parts.length) {
    const p = PROVINCES.find(x => x.n === parts[0]);
    if (p) {
      if (parts.length === 1) { nav = { level: 'city', prov: p }; return true; }
      const c = p.cities.find(x => x.n === parts[1]);
      if (parts.length >= 3 && c) {
        const s = c.spots.find(x => x.n === parts[2]);
        if (s) {
          nav = { level: 'spot', prov: p, city: c };
          pendingSpot = s;
          return true;
        }
      }
      nav = c ? { level: 'spot', prov: p, city: c } : { level: 'city', prov: p };
      return true;
    }
  }
  // 2) 退回上次浏览位置
  try {
    const last = JSON.parse(localStorage.getItem('nr_last_nav') || 'null');
    if (last && last.p) {
      const p = PROVINCES.find(x => x.n === last.p);
      if (p) {
        const c = last.c ? p.cities.find(x => x.n === last.c) : null;
        nav = c ? { level: 'spot', prov: p, city: c } : { level: 'city', prov: p };
        return true;
      }
    }
  } catch (e) { /* 忽略 */ }
  return false;
}
// 地址栏被动变化：浏览器后退/前进，或用户手改 hash（粘贴直达）。
// 后退一个站内条目时 Chrome 会同时发 popstate 与 hashchange，地址没变就说明是
// 同一个动作的第二个事件，丢掉即可（不能用时间窗口：连着跳两层可能只隔几十毫秒）。
// 这里必须同步处理：异步排队会让「换城市后立刻读列表」的调用方读到上一座城市的旧卡片。
function onLocationChange() {
  // 地区数据还没到（停在欢迎页）：没有可路由的层级，也不要抢先把地址改写掉
  if (!dataReady) return;
  hashPush = false;                    // 地址栏来的变化绝不能再压一条历史
  const h = location.hash || '';
  if (h === lastLocHash) return;
  lastLocHash = h;
  // 目标落在景点层但完整景点表还没下（浏览器后退到景点层、或手改地址到某市/
  // 某景点）：先下完再路由。期间地址又变了（h 对不上）就作废，交给新的那次。
  if (!spotsReady && needsSpots(hashParts())) {
    ensureSpots().then(() => {
      if ((location.hash || '') === h) applyRoute();
    }).catch(() => {
      if (lastLocHash === h) lastLocHash = '';
      toast('景点数据没加载下来，检查一下网络再试。', 4000);
    });
    return;
  }
  applyRoute();
}
function viewKey() {
  return nav.level + '|' + (nav.prov ? nav.prov.n : '') + '|' + (nav.city ? nav.city.n : '');
}
// 路由主动关详情时置位（见文件顶部 routeClosing）：dialog:close 看到它就知道
// 这次关闭是「换层」的副产物，不要再回写地址、也不要再退一条历史，否则会跟路由打架。
function applyRoute() {
  const parts = hashParts();
  // 后退/前进前先记下当时在哪一层：回来时要落回「刚才那个视图」的那张卡，
  // 而不是把人扔到新列表第一张（那是下钻的落点）。
  const prevNav = { level: nav.level, prov: nav.prov && nav.prov.n, city: nav.city && nav.city.n };
  const modal = $('#intro-modal');
  const modalOpen = !!(modal && !modal.hidden);
  if (modalOpen) {
    // 同城收回地址（后退关详情）：只关弹窗，不重绘列表 ——
    // 重绘会换掉整格 DOM，dialog.js 就没法把焦点还给刚才那张卡片了。
    const sameCity = parts.length === 2 && nav.level === 'spot' && nav.prov && nav.city
      && nav.prov.n === parts[0] && nav.city.n === parts[1];
    routeClosing = true;
    modal.hidden = true;
    if (sameCity) return;
    // 换城市/换省：关掉详情后还要继续往下走，否则列表停在上一座城市
  }
  // 空 hash 就是首页。这里不能再走 applyLocation 的「记忆上次位置」，
  // 否则从市层退到 #/ 会原地不动，地址和画面对不上。
  if (!parts.length) {
    if (nav.level !== 'prov') {
      navFocus = { key: focusKeyFor(prevNav, { level: 'prov' }) };
      nav = { level: 'prov' };
      renderNav();
    }
    return;
  }
  const before = viewKey();
  if (!applyLocation()) return;
  if (viewKey() !== before) {
    navFocus = { key: focusKeyFor(prevNav,
      { level: nav.level, prov: nav.prov && nav.prov.n, city: nav.city && nav.city.n }) };
    renderNav();                           // 同一层级只换了景点时不必重绘
  }
  openPendingSpot();
}
window.addEventListener('hashchange', onLocationChange);
window.addEventListener('popstate', onLocationChange);

bind();
enhanceDialogs();          // 8 个弹窗统一补 dialog 语义 / 焦点管理 / Esc（见 dialog.js）
// 关掉详情弹窗后把地址栏退回城市级（开着详情时地址是 #/省/市/景点）
document.addEventListener('dialog:close', e => {
  if (e.detail && e.detail.id === 'intro-modal') {
    document.title = '夜游神 · 山河漫游';
    // 刚才那次关闭是路由换层顺手关的（地址已经指向新层级），别插手历史
    if (routeClosing) { routeClosing = false; return; }
    // 用户自己关掉的详情：在途的渲染一律作废（见 openSpot 顶部的 introSeq），
    // 否则分片晚到会把正文写进已经关掉的 DOM，甚至借 openSpot 的尾巴把弹窗弹回来。
    // 换层顺手关的那一次不能作废 —— 紧接着就要开新的一处，作废了新的就打不开了。
    introSeq++;
    // 这条详情历史是我们压进来的：关它就是「退回上一步」，历史也一起退，
    // 不然每看一处景点都留一条已经关掉的地址，之后要按两次后退才退得出一层。
    // fromSpot（从另一处详情翻过来的）不退：退了会弹回上一处，看着像关不掉。
    const st = history.state;
    if (st && st.spot && !st.fromSpot) history.back();
    else syncHash();
  }
});
// 解析地址里的「某处景点」（#/省/市/景点）
// 注意要在 renderHome() 之前取：renderHome 会把 nav 重置到省份级并
// 通过 syncHash 把地址改写成 #/，事后再读 hash 就读不到了。
function parseDeepSpot() {
  const parts = hashParts();
  if (parts.length < 3) return null;
  const p = PROVINCES.find(x => x.n === parts[0]);
  const c = p && p.cities.find(x => x.n === parts[1]);
  const s = c && c.spots.find(x => x.n === parts[2]);
  return s ? { prov: p, city: c, spot: s } : null;
}
// 渲染到该景点所在层级并弹出详情
function openDeepSpot(d) {
  nav = { level: 'spot', prov: d.prov, city: d.city };
  pendingSpot = d.spot;
  renderNav();
  openPendingSpot();
}

// 启动：先判断这次该显示欢迎页还是直接进站，再决定要不要地区数据。
// 首次访客且不是景点直达链接 —— 欢迎页跟省市/景点数据没有半点关系，
// 直接显示并启动星空，9 个数据文件等用户聚焦输入框或点「出门夜游」时再下。
async function boot() {
  // 省/市两级链接（#/广东、#/广东/清远）也要落地。必须在 renderHome() 之前取：
  // 它会把层级重置成省份级并通过 syncHash 把地址改写成 #/，事后再读就读不到了。
  const startParts = hashParts();
  const returning = !!store.data.user;
  const maybeDeep = startParts.length >= 3;
  if (!returning && !maybeDeep) { show('#gate'); startGateParticles(); return; }
  try {
    await ensureData();
    // 上次停在景点层 / 三段式景点链接：落点要用到完整景点表，进站前先备好；
    // 只停在全国/城市层就只用省/市目录（43KB），不白下 183KB 景点表。
    if (needsSpots(startParts)) await ensureSpots();
  } catch (e) {
    // 数据没下来：对首次访客退回欢迎页，再点一次会重试（china-data-lite 失败不入缓存）
    show('#gate');
    startGateParticles();
    toast('山河数据没加载下来，检查一下网络再点一次。', 4000);
    return;
  }
  const deep = parseDeepSpot();
  applyLocation(startParts);
  // 首次访客会先看到欢迎页（只问一句「怎么称呼你」），这里不能 renderNav：
  // 省份网格一渲染就会连锁拉简介库 615KB / 省卡封面图，而这些在欢迎页上
  // 一个像素都用不到。真正进站时 renderHome() 内部会自己渲染一次。
  // （曾经的写法是无条件 renderNav()，等于让每个新访客在"登录屏"上白下 1MB。）
  if (returning || deep) renderNav();
  if (returning) {
    renderHome();                     // 内部会把 nav 重置到省份层级
    if (deep) openDeepSpot(deep);     // 带着分享链接进来时，别被默认定位覆盖
    else if (startParts.length && applyLocation(startParts)) {
      // 只有三段式景点链接曾经能直达；「#/广东/清远」这种省/市链接，以及
      // 停在市层按刷新、从收藏夹进来，都会被重置回全国列表，地址还被改成 #/。
      // 这里补上另外两级（applyLocation 会顺带重写地址，renderNav 里再 syncHash）。
      renderNav();
    }
    show('#home');
  } else if (deep) {
    // 分享链接最常见的场景就是发给没来过的人。原来这类访客会先撞上
    // "怎么称呼你"的欢迎页，根本看不到朋友分享的那处景点。
    // 这里直接以游客身份进站，称呼之后可以在「我的」里改。
    store.setUser('旅人');
    renderHome();
    openDeepSpot(deep);
    show('#home');
    toast('已按链接直达。称呼用的是「旅人」，可在「我的」里修改。', 4000);
  } else { show('#gate'); startGateParticles(); }

  // 分享链接直达景点：这一屏马上就要主图，空闲时先把图库（122KB）预热上。
  // 其余情况（进站停在省网格、从欢迎页进站）都不在这里下 —— 图库的预热点
  // 在 renderNav 的「进入城市层」分支，省网格上这 122KB 一个像素都用不到。
  //
  // 3D 运行时（gzip 约 194KB）**也不在这里**：它唯一的入口是景点详情弹窗里的
  // 「进入 3D 漫游」，停在省市/城市列表上的访客一次都用不到。原先进站就预下，
  // 等于让每个只是翻翻卡片的人都替一个不会被点的按钮付 777KB（实测主页空闲
  // 6s：54 个请求 1713KB，其中 3D 运行时 10 个文件 777KB）。现在挪到
  // openSpot() —— 详情打开的那一刻开始下，读完简介再点按钮仍然来得及。
  if (deep) {
    warmUpSpotImages(deep.prov.n);
  }
}
boot();
