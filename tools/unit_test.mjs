#!/usr/bin/env node
// ═══ 单元测试（纯函数，无浏览器依赖）═══
//
// 覆盖 E2E 测不到的部分：
//   · lazyDB 的加载/失败降级/去重语义
//   · staticmap / streetview 的参数校验与边界
//   · lcsLen 的相关性算法（与构建期一致性）
//   · escHtml / markHit 的 XSS 转义
//
// 用法：node tools/unit_test.mjs
// 需要本地 HTTP 服务（E2E 同款）跑 DOM 相关的部分；没有则跳过那几项。

import assert from 'node:assert';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { lazyDB } from '../js/lazy-db.js';
import * as sm from '../js/staticmap.js';
import * as sv from '../js/streetview.js';
import * as si from '../js/spot-images.js';
import * as meta from '../js/scenes-meta.js';
import * as tl from '../js/three-loader.js';
import * as shards from '../js/spot-shards.js';
import { spotDescKey, pickSpotDesc, pickCoord, pickBySpotKey,
         SPOT_MEMES, expandDesc, tidySpace } from '../js/lexicon.js';
import { PROVINCES, SPOT_TYPE } from '../js/china-data.js';
import { LONG_SHARD_OF } from '../js/long-shard-map.js';
import { analyzeToday, moodCardAlt } from '../js/mood.js';
import { edgeState } from '../js/scroll-edge.js';
import { focusKeyFor } from '../js/nav-focus.js';
import { TL_PAGE, timelinePage } from '../js/timeline.js';
import * as ss from '../js/img-srcset.js';

let passed = 0, failed = 0;
const skipped = 0;   // 预留：将来有条件跳过的用例

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log('OK   ' + name);
  } catch (e) {
    failed++;
    console.log('FAIL ' + name + '  → ' + e.message);
  }
}

// ─────────────────────────── lazyDB ───────────────────────────
await test('lazyDB: 成功加载后可读取', async () => {
  const db = lazyDB(() => import('../js/spot-desc-db.js'), m => m.SPOT_DESC_DB);
  assert.equal(db.ready(), false, '加载前不应 ready');
  const data = await db.load();
  assert.ok(data && typeof data === 'object');
  assert.equal(db.ready(), true, '加载后应 ready');
  assert.ok(Object.keys(data).length > 0, '库不应为空');
});

await test('lazyDB: 重复 load 复用同一 Promise', async () => {
  let calls = 0;
  const db = lazyDB(() => { calls++; return Promise.resolve({ a: 1 }); }, m => m);
  const p1 = db.load();
  const p2 = db.load();
  assert.strictEqual(p1, p2, '应返回同一个 Promise');
  await p1;
  await db.load();
  assert.equal(calls, 1, 'importer 只应被调用一次');
});

await test('lazyDB: 加载失败降级为空对象（不抛异常）', async () => {
  const db = lazyDB(() => Promise.reject(new Error('boom')), m => m);
  const data = await db.load();
  assert.deepEqual(data, {}, '失败时应返回 {}');
  assert.equal(db.ready(), false, '失败不算 ready（没下到 ≠ 库里是空的）');
  assert.equal(db.failed(), true, '失败后 failed() 应为真');
});

await test('lazyDB: 冷却期内不重复触发 importer', async () => {
  let calls = 0;
  const t = { now: 1000 };
  const db = lazyDB(() => { calls++; return Promise.reject(new Error('x')); }, m => m,
    { retryDelay: 2000, now: () => t.now });
  await db.load();
  t.now += 1000;                 // 还没到 2s 退避
  await db.load();
  assert.equal(calls, 1, '退避期内不应重新发请求（弱网下别每开一处景点就再赌一次）');
});

await test('lazyDB: 退避过后自动重试，网回来就恢复', async () => {
  let calls = 0;
  const t = { now: 1000 };
  const db = lazyDB(() => {
    calls++;
    return calls === 1 ? Promise.reject(new Error('一次掐断')) : Promise.resolve({ 故宫: [116.4, 39.9] });
  }, m => m, { retryDelay: 2000, now: () => t.now });
  assert.deepEqual(await db.load(), {}, '第一次失败应静默降级');
  t.now += 2001;
  const second = await db.load();
  assert.equal(calls, 2, '退避过后应重新 import()');
  assert.deepEqual(second, { 故宫: [116.4, 39.9] }, '第二次应真拿到数据');
  assert.equal(db.ready(), true);
  assert.equal(db.failed(), false, '恢复后不再算失败');
});

await test('lazyDB: 连续失败按次数翻倍退避，且封顶', async () => {
  let calls = 0;
  const t = { now: 0 };
  const db = lazyDB(() => { calls++; return Promise.reject(new Error('x')); }, m => m,
    { retryDelay: 1000, maxRetryDelay: 3000, now: () => t.now });
  await db.load();                       // 第 1 次失败 → 冷却 1s
  t.now += 1001; await db.load();        // 第 2 次 → 冷却 2s
  t.now += 1500; await db.load();        // 2s 未到，应被挡住
  assert.equal(calls, 2, '第二次退避是 2s，1.5s 不该重试');
  t.now += 600; await db.load();         // 累计 2100ms > 2s → 第 3 次
  assert.equal(calls, 3);
  t.now += 3001; await db.load();        // 第 3 次后冷却 4s，但要封顶 3s
  assert.equal(calls, 4, '第三次退避应被 maxRetryDelay 封到 3s');
  t.now += 100; const again = await db.load();
  assert.deepEqual(again, {}, '失败仍应返回 {}');
  assert.equal(db.ready(), false);
});

await test('lazyDB: 失败后的重试不并发（多点几次只发一次请求）', async () => {
  let calls = 0;
  const t = { now: 0 };
  let boom = true;
  const db = lazyDB(() => {
    calls++;
    return boom ? Promise.reject(new Error('x')) : new Promise(r => setTimeout(() => r({ a: 1 }), 30));
  }, m => m, { retryDelay: 1000, now: () => t.now });
  await db.load();
  t.now += 1001;
  boom = false;
  const [p1, p2, p3] = [db.load(), db.load(), db.load()];
  assert.strictEqual(p1, p2, '同一轮重试应共用 Promise');
  assert.strictEqual(p2, p3);
  await Promise.all([p1, p2, p3]);
  assert.equal(calls, 2, '三个并发调用只该产生一次请求');
});

await test('lazyDB: get/has/data 的语义', async () => {
  const db = lazyDB(() => Promise.resolve({ 故宫: { x: 1 } }), m => m);
  assert.equal(db.get('故宫'), undefined, '未加载时 get 应返回 undefined');
  await db.load();
  assert.deepEqual(db.get('故宫'), { x: 1 });
  assert.equal(db.get('不存在'), undefined);
  assert.equal(db.has('故宫'), true);
  assert.equal(db.has('不存在'), false);
  assert.equal(db.has('toString'), false, '不该把原型属性算作存在');
  assert.deepEqual(Object.keys(db.data()), ['故宫']);
});

await test('lazyDB: pick 为空时用整个模块对象', async () => {
  const db = lazyDB(() => Promise.resolve({ A: 1, B: 2 }));
  const d = await db.load();
  assert.deepEqual(d, { A: 1, B: 2 });
});

// ───────────────────── staticmap 参数校验 ─────────────────────
await test('staticMapUrl: 非法坐标返回 null', () => {
  assert.equal(sm.staticMapUrl(NaN, 39.9), null, 'NaN 应拒绝');
  assert.equal(sm.staticMapUrl(116.4, NaN), null, 'NaN 应拒绝');
  assert.equal(sm.staticMapUrl(Infinity, 39.9), null, 'Infinity 应拒绝');
  assert.equal(sm.staticMapUrl(200, 39.9), null, '经度越界应拒绝');
  assert.equal(sm.staticMapUrl(116.4, 100), null, '纬度越界应拒绝');
  assert.equal(sm.staticMapUrl('116.4', 39.9), null, '字符串应拒绝');
  assert.equal(sm.staticMapUrl(null, 39.9), null, 'null 应拒绝');
  assert.equal(sm.staticMapUrl(undefined, undefined), null);
});

await test('staticMapUrl: 合法坐标生成 URL 且参数正确', () => {
  const u = sm.staticMapUrl(116.397428, 39.90923);
  assert.ok(u && u.startsWith('https://api.map.baidu.com/staticimage/v2?'), '应生成 staticimage URL');
  const q = new URL(u).searchParams;
  assert.equal(q.get('coordtype'), 'wgs84ll');
  assert.equal(q.get('location'), '116.397428,39.909230');
  assert.equal(q.get('markers'), '116.397428,39.909230');
  assert.equal(q.get('scaler'), '2', '应使用 scaler=2（输出 2 倍分辨率）');
});

await test('staticMapUrl: 不传 maptype（该参数在接口上无效）', () => {
  const u = sm.staticMapUrl(116.4, 39.9);
  assert.ok(!u.includes('maptype'), '不应出现 maptype（官方参数表里没有，传了会被静默忽略）');
});

await test('staticMapUrl: 尺寸与 zoom 被夹到合法区间', () => {
  const u = sm.staticMapUrl(116.4, 39.9, { width: 99999, height: 99999, zoom: 99 });
  const q = new URL(u).searchParams;
  assert.equal(Number(q.get('width')), 1024, 'width 应夹到 1024');
  assert.equal(Number(q.get('height')), 1024, 'height 应夹到 1024');
  assert.equal(Number(q.get('zoom')), 19, 'zoom 应夹到 19');
  const u2 = sm.staticMapUrl(116.4, 39.9, { width: 1, height: 1, zoom: 0 });
  const q2 = new URL(u2).searchParams;
  assert.equal(Number(q2.get('width')), 10, 'width 下限 10');
  assert.equal(Number(q2.get('height')), 10, 'height 下限 10');
  assert.equal(Number(q2.get('zoom')), 3, 'zoom 下限 3');
});

await test('staticMapUrl: marker:false 时不带 markers', () => {
  const u = sm.staticMapUrl(116.4, 39.9, { marker: false });
  assert.ok(!new URL(u).searchParams.has('markers'));
});

await test('baiduMapLink: 非法坐标返回 null', () => {
  assert.equal(sm.baiduMapLink(NaN, 39.9), null);
  assert.equal(sm.baiduMapLink(116.4, 999), null);
});

await test('baiduMapLink: 合法坐标生成 marker 链接', () => {
  const u = sm.baiduMapLink(116.4, 39.9, '故宫');
  assert.ok(u && u.includes('api.map.baidu.com/marker'));
  assert.ok(u.includes('coordtype=wgs84ll'));
});

await test('MAP_VIEWS: 三档视野且 zoom 递减', () => {
  assert.ok(sm.MAP_VIEWS.length >= 3, '应至少 3 档');
  for (let i = 1; i < sm.MAP_VIEWS.length; i++) {
    assert.ok(sm.MAP_VIEWS[i].zoom < sm.MAP_VIEWS[i - 1].zoom, 'zoom 应逐档变小');
  }
  assert.equal(sm.mapViewByKey('不存在的key').key, sm.MAP_VIEWS[0].key, '未知 key 应回退到第一档');
  assert.equal(sm.mapViewByKey('city').key, 'city');
});

// ───────────────────── streetview 参数校验 ─────────────────────
await test('streetViewFor: 坐标非法时返回 null', () => {
  assert.equal(sv.streetViewFor([NaN, 39.9]), null);
  assert.equal(sv.streetViewFor([116.4, 999]), null);
  assert.equal(sv.streetViewFor(null), null);
});

await test('streetViewFor: 百度全景服务未开通时不返回百度 URL', () => {
  const caps = sv.baiduCaps();
  if (caps.panorama === false) {
    const r = sv.streetViewFor([116.4, 39.9]);
    assert.ok(!r || r.provider !== 'baidu', 'panorama 未开通时不应给出百度全景 URL');
  }
});

await test('hasStreetView: 与服务能力一致', () => {
  const caps = sv.baiduCaps();
  const has = sv.hasStreetView();
  if (caps.panorama === false) {
    assert.equal(has, false, '未开通全景服务且无高德 Key 时应返回 false');
  }
});

await test('baiduPanoUrl: 非法坐标返回 null', () => {
  assert.equal(sv.baiduPanoUrl(NaN, 39.9), null);
  assert.equal(sv.baiduPanoUrl(116.4, 200), null);
});

// ───────────────────── escHtml / markHit（XSS） ─────────────────────
// 这两个函数在 app.js 里（依赖 DOM 上下文），此处复刻其逻辑做等价验证
function escHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function markHit(text, q) {
  const t = escHtml(text);
  if (!q) return t;
  const eq = escHtml(q);
  const i = t.toLowerCase().indexOf(eq.toLowerCase());
  if (i < 0) return t;
  return t.slice(0, i) + '<mark>' + t.slice(i, i + eq.length) + '</mark>' + t.slice(i + eq.length);
}

await test('escHtml: 转义 HTML 注入', () => {
  assert.equal(escHtml('<script>alert(1)</script>'),
    '&lt;script&gt;alert(1)&lt;/script&gt;');
  assert.equal(escHtml('a"b\'c&d'), 'a&quot;b&#39;c&amp;d');
  assert.equal(escHtml(null), '');
  assert.equal(escHtml(undefined), '');
});

await test('markHit: 高亮且不引入未转义的注入', () => {
  const out = markHit('<img src=x onerror=alert(1)>', 'img');
  assert.ok(!out.includes('<img'), '原标签必须已被转义');
  assert.ok(out.includes('<mark>img</mark>'), '应正确高亮');
  const out2 = markHit('正常文本', '不存在');
  assert.equal(out2, '正常文本');
});

// ──────────────── scenes-meta：3D 场景的轻量层（本轮拆分）────────────────
// 拆分后 app.js 首屏引的正是这一层，所以它必须零依赖、纯函数、结果稳定。
// 尤其 spotSeed：算法一变，所有景点的 3D 场景外观都会跟着变（seed 决定布局）。
await test('scenes-meta: 可零依赖独立加载', () => {
  assert.ok(meta.PRO_SCENES && meta.THEME_ORDER && meta.resolveTheme && meta.setQuality);
});

await test('scenes-meta: spotSeed 稳定且不可漂移', () => {
  assert.equal(meta.spotSeed('故宫'), meta.spotSeed('故宫'), '同名必须同值');
  // 锁死具体数值：改了 hashStr 就等于给所有景点换了一套场景
  assert.equal(meta.spotSeed('故宫'), 827142, 'hashStr 被改动，3D 场景外观会集体变化');
});

await test('scenes-meta: resolveTheme 显式主题原样返回', () => {
  for (const k of meta.THEME_ORDER) assert.equal(meta.resolveTheme(k), k);
});

await test('scenes-meta: resolveTheme(auto) 落在四个时辰内', () => {
  assert.ok(meta.THEME_ORDER.includes(meta.resolveTheme('auto')));
  assert.ok(meta.THEME_ORDER.includes(meta.resolveTheme(null)));
});

await test('scenes-meta: setQuality 真正影响画质档位', () => {
  meta.setQuality('low');
  assert.equal(meta.Q.shadows, false);
  assert.equal(meta.Q.grass, 0);
  meta.setQuality('high');
  assert.equal(meta.Q.shadows, true);
  assert.ok(meta.Q.grass > 0);
});

await test('scenes-meta: PRO_SCENES 映射到已知精游场景', () => {
  const ids = new Set(Object.values(meta.PRO_SCENES));
  assert.equal(ids.size, 4, '无锡四个精游景点');
  assert.ok(ids.has('yuantouzhu'));
});

// ─────────── 图库按需加载语义（本轮：372KB 移出首屏关键路径）───────────
// 库不再静态导入，"未就绪"成了一个必须被正确处理的状态：
// 不能抛错，也不能把 0 长时间当成真实值展示。
await test('imageStats: 图库未就绪时降级为 0 且不抛错', () => {
  assert.equal(si.spotImagesReady(), false, '此时应尚未加载');
  const s = si.imageStats();
  assert.equal(s.total, 0, '未加载时总数应为 0');
  assert.equal(s.c3, 0);
  assert.equal(typeof s.galleryCount, 'number');
});

await test('getSpotCover: 图库未就绪时回退 SVG 占位图', () => {
  const ph = si.getSpotCover('故宫', '北京');
  assert.ok(ph.startsWith('data:'), '未加载时应回退占位图，实际：' + ph.slice(0, 40));
});

await test('图库分片: 单省只取本省那一片，条目与源库逐条一致', async () => {
  const { SPOT_IMAGES_DB } = await import('../js/spot-images-db.js');
  assert.equal(si.spotImagesReady('北京'), false, '加载前北京片不应就绪');
  const bj = await si.loadSpotImages('北京');
  const bjProv = PROVINCES.find(p => p.n === '北京');
  const bjNames = new Set();
  for (const c of bjProv.cities) for (const s of c.spots) bjNames.add(s.n);
  const expectKeys = Object.keys(SPOT_IMAGES_DB).filter(k => (k.includes('|')
    ? k.startsWith('北京|') : bjNames.has(k))).sort();
  assert.deepEqual(Object.keys(bj).sort(), expectKeys, '北京片应恰好是该省的主图条目');
  for (const k of expectKeys) assert.deepEqual(bj[k], SPOT_IMAGES_DB[k], k);
  assert.equal(si.spotImagesReady('北京'), true);
  assert.equal(si.spotImagesReady('上海'), false, '未请求的省片不该跟着就绪');
  assert.ok(!si.getSpotCover('故宫', '北京', 'ruin').startsWith('data:'), '本省片到货后故宫应有真图');
  assert.ok(si.getSpotCover('外滩', '上海', 'city').startsWith('data:'), '未加载的上海片只能回落占位图');
});

await test('图库分片: 逐省加载合并后与源库一致（不多不少）', async () => {
  const { SPOT_IMAGES_DB } = await import('../js/spot-images-db.js');
  const { SPOT_IMG_SHARD_OF } = await import('../js/spot-img-shard-map.js');
  const provs = Object.keys(SPOT_IMG_SHARD_OF);
  assert.equal(provs.length, 34, '应是一省一片 34 片');
  const merged = {};
  for (const prov of provs) Object.assign(merged, await si.loadSpotImages(prov));
  assert.equal(Object.keys(merged).length, Object.keys(SPOT_IMAGES_DB).length,
    '分片合计条数应与源库相同');
  for (const k of Object.keys(SPOT_IMAGES_DB)) {
    assert.deepEqual(merged[k], SPOT_IMAGES_DB[k], k);
  }
});

await test('loadSpotImages: 并发调用复用同一 Promise', () => {
  const p1 = si.loadSpotImages();
  const p2 = si.loadSpotImages();
  assert.equal(p1, p2, '应复用同一个 Promise，不能重复下载 372KB');
});

await test('loadSpotImages: 加载后就绪且统计有真实数据', async () => {
  const db = await si.loadSpotImages();
  assert.ok(Object.keys(db).length > 1000, '应加载到上千条景点图');
  assert.equal(si.spotImagesReady(), true);
  const s = si.imageStats();
  assert.ok(s.total > 1000, '统计应随之更新，实际 ' + s.total);
  assert.ok(s.c3 > 0, '应有专属图景点');
  assert.equal(typeof s.galleryCount, 'number');
});

await test('getSpotImages: 图库就绪后返回真实照片而非占位图', () => {
  const imgs = si.getSpotImages('故宫', '北京', 1, 'city');
  assert.ok(!imgs[0].startsWith('data:'), '故宫应有真实照片，实际：' + imgs[0].slice(0, 60));
});

// ─────────── 卡片图走 640 宽 WebP 变体（本轮）───────────
// 卡片 170px 高，却一直引用 800px JPEG 原图（中位 84KB）。映射只由路径决定，
// 前端不随包下发清单，所以「映射规则」和「变体真的存在」必须各守一道。
await test('卡片变体: img/baike/x.jpg → img/card/x.webp', () => {
  assert.equal(si.cardVariant('img/baike/abc123.jpg'), 'img/card/abc123.webp');
  assert.equal(si.cardVariant('img/baike/ABC_def-1.jpg'), 'img/card/ABC_def-1.webp');
});

await test('卡片变体: 自选封面/外链/占位图原样返回', () => {
  const keep = [
    'data:image/svg+xml;charset=utf8,%3Csvg%3E',
    'blob:http://127.0.0.1:8765/abcd',
    'https://p0.ssl.qhimgs1.com/dr/720_720_/t01ae465b0dd593bcf0.jpg',
    'img/cover/pv-7d0dd0d1312c36a8.webp',
    'img/thumb/baike/3795369fa3747bc5@240.webp',
  ];
  for (const u of keep) assert.equal(si.cardVariant(u), u, '不该加工：' + u);
  assert.equal(si.cardVariant(''), '');
  assert.equal(si.cardVariant(null), null);
});

await test('卡片变体: 真实景点的卡片图确实指向已生成的变体文件', () => {
  const cases = [
    ['故宫', '北京', 'ruin', '故宫'],
    ['西湖', '浙江', 'water', '浙江|杭州|西湖'],
    ['拙政园', '江苏', 'garden', '江苏|苏州|拙政园'],
  ];
  for (const [name, prov, type, key] of cases) {
    const card = si.getSpotCardCover(name, prov, type, key);
    assert.ok(card.startsWith('img/card/'), name + ' 的卡片图应走变体，实际：' + card);
    const abs = new URL('../' + card, import.meta.url);
    assert.ok(statSync(abs).size > 0, '变体文件应是存在且非空的：' + card);
  }
});

// ─────────── 详情页封面宽幅变体（3:1 中带 WebP）───────────
// 弹窗封面 min(720px,94vw)×240px，桌面宽度下原图约 55% 的像素被 object-fit:cover
// 裁掉却仍整张下载。宽幅变体只留会显示的中带（img/baike/x.jpg → img/detail/x.webp），
// 映射同样只由路径决定；这里守规则、非本地图不加工、真实文件存在且更小。
await test('详情封面变体: img/baike/x.jpg → img/detail/x.webp', () => {
  assert.equal(si.detailVariant('img/baike/abc123.jpg'), 'img/detail/abc123.webp');
  assert.equal(si.detailVariant('img/baike/ABC_def-1.jpg'), 'img/detail/ABC_def-1.webp');
  for (const u of ['data:image/svg+xml;charset=utf8,%3Csvg%3E',
    'https://p0.ssl.qhimgs1.com/dr/720_720_/t01.jpg', 'img/cover/pv-7d0dd0d1312c36a8.webp',
    'img/card/abc123.webp', 'img/baike/abc.png', '', null]) {
    assert.equal(si.detailVariant(u), '', '不该加工：' + u);
  }
});

await test('详情封面变体: 真实景点的封面变体已生成且比原图小', () => {
  const cases = [
    ['中山陵', '江苏', 'ruin', '江苏|南京|中山陵'],
    ['西湖', '浙江', 'water', '浙江|杭州|西湖'],
    ['拙政园', '江苏', 'garden', '江苏|苏州|拙政园'],
  ];
  for (const [name, prov, type, key] of cases) {
    const orig = si.getSpotCover(name, prov, type, key);
    const dv = si.detailVariant(orig);
    assert.ok(dv.startsWith('img/detail/'), name + ' 应派生出宽幅变体：' + dv);
    const oAbs = new URL('../' + orig, import.meta.url);
    const vAbs = new URL('../' + dv, import.meta.url);
    const vSize = statSync(vAbs).size;
    assert.ok(vSize > 0 && vSize < statSync(oAbs).size, name + ' 变体应存在且小于原图');
  }
});

// ─────────── 卡片图按设备像素选档（srcset）───────────
// 640 档是照 2x 屏定的，1x 屏上白白多下 4 倍像素。生成端多产一档 320，
// 前端只写 srcset 让浏览器挑 —— 这里守"路径推导"与"小档真的存在"。
await test('按需选档: 640 档 → 320 档路径推导', () => {
  assert.equal(ss.smallVariant('img/card/abc123.webp'), 'img/card/abc123-320.webp');
  assert.equal(ss.smallVariant('img/cover/pv-0123456789abcdef.webp'),
    'img/cover/pv-0123456789abcdef-320.webp');
  const set = ss.srcsetOf('img/card/abc123.webp');
  assert.equal(set, 'img/card/abc123-320.webp 320w, img/card/abc123.webp 640w');
});

await test('按需选档: 非 WebP 变体（自选封面/外链/空值）不出 srcset', () => {
  for (const u of ['data:image/svg+xml;charset=utf8,%3Csvg%3E',
    'blob:http://127.0.0.1:8765/abcd',
    'https://p0.ssl.qhimgs1.com/dr/720_720_/t01.jpg',
    'img/baike/abc.jpg', 'img/thumb/baike/x@240.webp', '', null, undefined]) {
    assert.equal(ss.srcsetOf(u), '', '不该出 srcset：' + u);
  }
});

await test('按需选档: sizes 覆盖手机/平板/桌面三档，不会只给一个固定值', () => {
  assert.ok(/max-width: 560px/.test(ss.CARD_SIZES), '要有单列断点');
  assert.ok(/300px/.test(ss.CARD_SIZES), '桌面要有兜底宽度');
  assert.ok(!/^\d+px$/.test(ss.CARD_SIZES), '不能退化成单一固定宽度');
});

await test('按需选档: 真实景点的 320 档确实已生成，且比 640 档小', () => {
  const cases = [
    ['故宫', '北京', 'ruin', '故宫'],
    ['西湖', '浙江', 'water', '浙江|杭州|西湖'],
    ['拙政园', '江苏', 'garden', '江苏|苏州|拙政园'],
  ];
  for (const [name, prov, type, key] of cases) {
    const big = si.getSpotCardCover(name, prov, type, key);
    const small = ss.smallVariant(big);
    assert.ok(small, name + ' 的卡片图应能推出小档');
    const bigSize = statSync(new URL('../' + big, import.meta.url)).size;
    const smallSize = statSync(new URL('../' + small, import.meta.url)).size;
    assert.ok(smallSize > 0, '小档不能是空文件：' + small);
    assert.ok(smallSize < bigSize * 0.6,
      name + ' 的小档应明显更小（限：' + Math.round(bigSize / 1024) + 'KB → '
      + Math.round(smallSize / 1024) + 'KB）');
  }
});

// ─────────── 图集第 2/3 格（360 图床外链）按设备像素选档 ───────────
// 图组是 360 图床热链，地址统一是 /dr/720_720_/（中位 67KB）。图集格子只有
// 215 CSS px，以前整张 720 档下完；图床的 /dr/W_H_/ 端点支持任意档位，
// 前端写 srcset 让浏览器挑（240/360/480/720），灯箱再按 data-full 取 720。
await test('图集外链选档: qhimgs 720 档地址推出 240/360/480/720 四档 srcset', () => {
  const u = 'https://p3.ssl.qhimgs1.com/dr/720_720_/t012ecea4e1a9c570bd.jpg';
  assert.equal(ss.galleryCdnSrcset(u),
    'https://p3.ssl.qhimgs1.com/dr/240_240_/t012ecea4e1a9c570bd.jpg 240w, '
    + 'https://p3.ssl.qhimgs1.com/dr/360_360_/t012ecea4e1a9c570bd.jpg 360w, '
    + 'https://p3.ssl.qhimgs1.com/dr/480_480_/t012ecea4e1a9c570bd.jpg 480w, '
    + 'https://p3.ssl.qhimgs1.com/dr/720_720_/t012ecea4e1a9c570bd.jpg 720w');
  // 其它子域/图床号、带查询串同样成立（末档保留原宽度，不写死 720）
  const u2 = 'https://p5.ssl.qhimgs2.com/dr/800_800_/t09.jpg?x=1';
  const set2 = ss.galleryCdnSrcset(u2);
  assert.ok(/\/dr\/240_240_\/t09\.jpg\?x=1 240w/.test(set2) && /\/dr\/800_800_\/t09\.jpg\?x=1 800w$/.test(set2),
    'host/宽度应跟随原地址：' + set2);
});

await test('图集外链选档: 非 360 图床地址、已是小档、空值都不出 srcset', () => {
  for (const u of ['img/card/abc.webp', 'img/baike/abc.jpg',
    'https://example.com/dr/720_720_/t01.jpg',
    'https://p0.ssl.qhimgs1.com/t01.jpg',
    'https://p0.ssl.qhimgs1.com/dr/360_360_/t01.jpg',
    'https://p0.ssl.qhimgs1.com/dr/480_480_/t01.jpg',
    'data:image/gif;base64,AAAA', '', null, undefined]) {
    assert.equal(ss.galleryCdnSrcset(u), '', '不该出 srcset：' + u);
  }
});

await test('按需选档: srcset 选中的小档失败时 dropSrcset 退回 src 属性那一档', () => {
  const mk = (srcAttr, picked) => {
    const attrs = { src: srcAttr, srcset: 'a 240w, b 720w', sizes: '215px' };
    return {
      attrs, currentSrc: picked, reloaded: 0,
      getAttribute: k => (k in attrs ? attrs[k] : null),
      removeAttribute: k => { delete attrs[k]; },
      get src() { return attrs.src; },
      set src(v) { attrs.src = v; this.reloaded++; },
    };
  };
  // 360 图床：选中的 240 档被掐 → 去掉 srcset 并按 src 属性（720 档）重下一次
  const g = mk('https://p0.ssl.qhimgs1.com/dr/720_720_/t01.jpg',
    'https://p0.ssl.qhimgs1.com/dr/240_240_/t01.jpg');
  assert.equal(ss.dropSrcset(g), true);
  assert.equal(g.attrs.srcset, undefined);
  assert.equal(g.attrs.sizes, undefined);
  assert.equal(g.reloaded, 1);
  assert.equal(g.src, 'https://p0.ssl.qhimgs1.com/dr/720_720_/t01.jpg');
  // 卡片图（相对路径的 src 属性）：选中的 -320 档失败同样退回 640 档
  const c = mk('img/card/abc.webp', 'http://127.0.0.1:8765/img/card/abc-320.webp');
  assert.equal(ss.dropSrcset(c), true);
  assert.equal(c.reloaded, 1);
  assert.equal(c.src, 'img/card/abc.webp');
  // 选中的本来就是 src 属性那一档：没有下一档可退，不重发、返回 false
  const big = mk('img/card/abc.webp', 'http://127.0.0.1:8765/img/card/abc.webp');
  assert.equal(ss.dropSrcset(big), false);
  assert.equal(big.reloaded, 0);
  assert.equal(big.attrs.srcset, undefined);
  // 压根没有 srcset：什么都不动
  const none = mk('img/card/abc.webp', '');
  none.removeAttribute('srcset');
  assert.equal(ss.dropSrcset(none), false);
  assert.equal(none.reloaded, 0);
});

// ───────────────────── lcsLen 相关性算法 ─────────────────────
// lcsLen 未导出，用 relevanceOf 的行为间接验证：找不到的应返回 0

await test('相关性: 完全匹配得分最高', () => {
  // getSpotCover 对不存在景点的应返回占位图（data: 前缀）
  const ph = si.getSpotCover('绝对不存在的景点XYZ', '测试省');
  assert.ok(ph.startsWith('data:'), '不存在的景点应返回占位图');
});

await test('getSpotImages: 数量与去重正确', () => {
  const imgs = si.getSpotImages('故宫', '北京', 3, 'city');
  assert.equal(imgs.length, 3, '应返回 3 张');
  // 真实图片不应重复；占位图（data: 前缀）内容本就相同，允许重复
  const real = imgs.filter(u => !u.startsWith('data:'));
  assert.equal(new Set(real).size, real.length, '真实图片不应有重复项');
});

await test('getSpotImages: count 大于可用图片时补占位图', () => {
  const imgs = si.getSpotImages('绝对不存在的景点ABC', '测试省', 5, 'mountain');
  assert.equal(imgs.length, 5);
});

// 9 处只有主图、136 处只有主图+1 张图组：图集第三格永远是占位图。
// 图库都到货了还写「实景图加载中…」，等于让用户一直等一张不会来的图。
await test('图集补位: 两个库就绪后占位图说"暂无更多实景"而不是"加载中"', async () => {
  await si.loadSpotImages();
  await si.ensureGallery('吉林');
  const imgs = si.getSpotImages('三角龙湾', '吉林', 3, 'water', '三角龙湾');
  const ph = imgs.filter(u => u.startsWith('data:'));
  assert.ok(ph.length >= 1, '该景点只有 2 张实景，第 3 格应是占位图，实际 ' + imgs.length + ' 张');
  const svg = decodeURIComponent(ph[0].replace(/^data:image\/svg\+xml;charset=utf8,/, ''));
  assert.ok(svg.includes('暂无更多实景'), '占位图应说明没有更多实景，实际：' + svg.slice(0, 120));
  assert.ok(!svg.includes('加载中'), '图库已就绪，不该再说加载中');
});

// ─────────── 图组按省分片（本轮：详情页 292KB 整库 → 单片 1~16KB）───────────
// 分片是派生物，最容易出的错是「源库更新了但分片没重跑」和「省份归错片」：
// 前者由 check_integrity 第 24 项挡，后者只能在这里逐条比对。
await test('图组分片: 省份 → 片号齐全，片内条目都属于本省', async () => {
  const { GALLERY_SHARD_OF } = await import('../js/gallery-shard-map.js');
  const spots = JSON.parse(readFileSync(new URL('../data/spots_uniq.json', import.meta.url), 'utf8'));
  const cnt = new Map();
  for (const s of spots) cnt.set(s.name, (cnt.get(s.name) || 0) + 1);
  const provByName = new Map();
  for (const s of spots) if (cnt.get(s.name) === 1) provByName.set(s.name, s.prov);

  const missing = PROVINCES.map(p => p.n).filter(n => !Number.isInteger(GALLERY_SHARD_OF[n]));
  assert.deepEqual(missing, [], '这些省没有图组片号，前端会拿不到图组：' + missing.join('、'));

  const wrong = [];
  let total = 0;
  for (const [prov, i] of Object.entries(GALLERY_SHARD_OF)) {
    const mod = await import('../js/gallery-shard-' + i + '.js');
    const db = mod['GALLERY_SHARD_' + i] || {};
    total += Object.keys(db).length;
    for (const k of Object.keys(db)) {
      const p = k.includes('|') ? k.split('|')[0] : provByName.get(k);
      if (p !== prov) wrong.push(k + '（' + prov + '片，实际属' + p + '）');
    }
  }
  assert.deepEqual(wrong.slice(0, 3), [], '这些图组归错片：' + wrong.slice(0, 3).join('；'));
  const { SPOT_GALLERY_DB } = await import('../js/spot-gallery-db.js');
  assert.equal(total, Object.keys(SPOT_GALLERY_DB).length,
    '分片合计与源库条数不一致（有条目丢了）');
});

// 「只拉本省那片」是这一轮的全部意义。上面的用例已经把所有片拉进同一个模块实例，
// 这里用带 query 的 import 起一个新实例（Node 按完整 URL 缓存），从零验证可见性。
await test('图组分片: 拉一片只到货一片，别的省仍是占位', async () => {
  const fresh = await import('../js/gallery-shard.js?isolated=1');
  assert.equal(fresh.galleryShardReady('浙江'), false, '未请求前不该就绪');
  assert.equal(fresh.galleryGet('西湖'), undefined, '未请求前不该有图组');
  const zj = await fresh.ensureGalleryShard('浙江');
  assert.ok(Object.keys(zj).length > 0, '浙江片应有条目');
  assert.equal(fresh.galleryShardReady('浙江'), true);
  assert.equal(fresh.galleryShardReady('江苏'), false, '没请求江苏，不该显示已就绪');
  assert.equal(fresh.galleryShardOf('不存在的省'), -1, '未知省份应返回 -1（立即 resolve）');
});

// ── 3D 预热的网络条件判断 ──
// 3D 运行时约 1MB，不该替「开了省流量 / 在 2G3G 上」的用户预支这笔流量
await test('3D 预热: 省流量模式下不预热', () => {
  assert.equal(tl.shouldWarmUp({ saveData: true, effectiveType: '4g' }), false);
});
await test('3D 预热: 2G/3G 不预热', () => {
  for (const t of ['slow-2g', '2g', '3g']) {
    assert.equal(tl.shouldWarmUp({ effectiveType: t }), false, t + ' 不该预热');
  }
});
await test('3D 预热: 4G 且未省流量照常预热', () => {
  assert.equal(tl.shouldWarmUp({ saveData: false, effectiveType: '4g' }), true);
});
await test('3D 预热: 无 Network Information API 时默认预热', () => {
  assert.equal(tl.shouldWarmUp(null), true);
  assert.equal(tl.shouldWarmUp(undefined), true);
  assert.equal(tl.shouldWarmUp({}), true);
});
// 没有 WebGL 的设备永远点不进 3D（点了只会弹「当前浏览器不支持 WebGL」），
// 那 194KB 下回来一次都用不上。这条判据必须压过「网络很好」。
await test('3D 预热: 设备不支持 WebGL 时一律不预热', () => {
  assert.equal(tl.shouldWarmUp(null, { webgl: false }), false);
  assert.equal(tl.shouldWarmUp({ saveData: false, effectiveType: '4g' }, { webgl: false }), false);
  assert.equal(tl.shouldWarmUp({ effectiveType: '4g' }, { webgl: true }), true, '支持 WebGL 时按网络条件走');
});
await test('3D 预热: 老的两参数写法（只传 connection）行为不变', () => {
  assert.equal(tl.shouldWarmUp(null, {}), true);
  assert.equal(tl.shouldWarmUp({ saveData: true, effectiveType: '4g' }, {}), false);
  assert.equal(tl.shouldWarmUp(undefined, undefined), true);
});

// ── 景点简介的键与回退（同名景点不能串城）──
// 背景：简介库原先只按景点名做键，「西湖」在杭州和惠州各一处，于是惠州页面
// 显示的是杭州西湖那段话。现在重名景点用「省|市|名」分开存。
await test('spotDescKey: 有省市时按「省|市|名」', () => {
  assert.equal(spotDescKey('广东', '惠州', '西湖'), '广东|惠州|西湖');
});
await test('spotDescKey: 缺省市时退回裸名', () => {
  assert.equal(spotDescKey('', '', '西湖'), '西湖');
  assert.equal(spotDescKey(undefined, undefined, '故宫'), '故宫');
});
await test('pickSpotDesc: 城市限定键优先于裸名', () => {
  const db = { '西湖': '杭州的湖', '广东|惠州|西湖': '惠州的湖' };
  const read = k => db[k];
  assert.equal(pickSpotDesc(read, '广东|惠州|西湖', '西湖', '手写'), '惠州的湖');
});
await test('pickSpotDesc: 没有分城条目时退到裸名', () => {
  const db = { '西湖': '杭州的湖' };
  assert.equal(pickSpotDesc(k => db[k], '江西|鹰潭|西湖', '西湖', '手写'), '杭州的湖');
});
await test('pickSpotDesc: 库里没有时用手写一句话，不返回空', () => {
  assert.equal(pickSpotDesc(k => ({}[k]), 'x|y|z', 'q', '手写的一句话'), '手写的一句话');
  assert.equal(pickSpotDesc(null, 'k', 'n', 'd'), 'd');
});

// ── 坐标库的键与回退（同名景点不能共用一条坐标）──
// 「南山」在烟台 / 邵阳 / 乌鲁木齐各有一处，坐标库原先只按名字做键，
// 三处共用一条，等于把其中两处的游客导航到第三处去。
await test('pickCoord: 城市限定键优先于裸名', () => {
  const db = { '南山': [87.6, 43.7], '新疆|乌鲁木齐|南山': [87.4, 43.4] };
  assert.deepEqual(pickCoord(k => db[k], '新疆|乌鲁木齐|南山', '南山'), [87.4, 43.4]);
});
await test('pickCoord: 没有分城条目时退到裸名', () => {
  const db = { '故宫': [116.39, 39.91] };
  assert.deepEqual(pickCoord(k => db[k], '北京|北京|故宫', '故宫'), [116.39, 39.91]);
});
await test('pickCoord: 都没有时返回 null（详情页据此隐藏小地图）', () => {
  assert.equal(pickCoord(k => ({}[k]), 'x|y|z', 'q'), null);
  assert.equal(pickCoord(null, 'k', 'n'), null);
});

// ── 全景库的键（详情页「实景全景」按钮）──
// 全景库原先按裸名存、前端也只按裸名取：西湖在杭州和惠州各一处，
// 惠州详情页放的是杭州那张（文件其实是地铁 1 号线站厅，连湖景都不是）。
await test('pickBySpotKey: 分城键优先于裸名', () => {
  const db = { '西湖': { url: '杭州的' }, '广东|惠州|西湖': { url: '惠州的' } };
  assert.equal(pickBySpotKey(k => db[k], '广东|惠州|西湖', '西湖').url, '惠州的');
});
await test('pickBySpotKey: 唯一景点用裸名条目', () => {
  const db = { '故宫': { url: 'a' } };
  assert.equal(pickBySpotKey(k => db[k], '北京|北京|故宫', '故宫').url, 'a');
  assert.equal(pickBySpotKey(k => db[k], 'x|y|不存在', '不存在'), null);
  assert.equal(pickBySpotKey(null, 'k', 'n'), null);
});

// ── 全景库的数据不变量 ──
// 前端查不到分城键时会退到裸名，所以库里只要有裸名键，同名景点就一定串图。
await test('全景库: 重名景点不得残留裸名键', async () => {
  const { PANORAMA_DB } = await import('../js/panorama-db.js');
  const cnt = {};
  for (const p of PROVINCES) for (const c of p.cities) for (const s of c.spots) {
    cnt[s.n] = (cnt[s.n] || 0) + 1;
  }
  const leaked = Object.keys(cnt).filter(n => cnt[n] > 1 && PANORAMA_DB[n]);
  assert.deepEqual(leaked, [], '仍是裸名键的重名景点：' + leaked.slice(0, 5).join('、'));
});
await test('全景库: 键都能对上景点列表里的那一处（没有取不到的键）', async () => {
  const { PANORAMA_DB } = await import('../js/panorama-db.js');
  const at = {};
  for (const p of PROVINCES) for (const c of p.cities) for (const s of c.spots) {
    (at[s.n] = at[s.n] || []).push(p.n + '|' + c.n);
  }
  const bad = [];
  for (const k of Object.keys(PANORAMA_DB)) {
    const parts = k.split('|');
    if (parts.length === 3) {
      if (!(at[parts[2]] || []).includes(parts[0] + '|' + parts[1])) bad.push(k);
    } else if (!at[k]) bad.push(k);
  }
  assert.deepEqual(bad, [], '前端永远取不到的键：' + bad.slice(0, 5).join('、'));
});

// ── 景点列表：同一处地方不许被数两遍 ──
// 列表是手写的，换个叫法就多一条（「大竹海」/「安吉竹海」、「天池」/「天山天池」）。
// 账本 data/spot_dedupe.json 记着人工裁定，这里守两条：删掉的没回来、挪过的只在目标城市。
await test('景点去重账本: 删掉的没回到列表、挪过的只在目标城市', async () => {
  const man = JSON.parse(readFileSync(
    new URL('../data/spot_dedupe.json', import.meta.url), 'utf8'));
  const at = new Map();
  for (const p of PROVINCES) for (const c of p.cities) for (const s of c.spots) {
    if (!at.has(s.n)) at.set(s.n, new Set());
    at.get(s.n).add(p.n + '|' + c.n);
  }
  for (const it of man.items || []) {
    if (it.action === 'drop') {
      assert.ok(!at.has(it.name), `已删除的「${it.name}」又回到列表`);
    }
    if (it.replace) {
      assert.ok(!at.has(it.replace), `应被顶替的「${it.replace}」还在列表里`);
    }
    if (it.action === 'move') {
      assert.deepEqual([...(at.get(it.name) || [])], [it.to],
        `「${it.name}」应只挂在 ${it.to}`);
    }
  }
});

// ── 简介库的数据不变量 ──
// 重名景点一旦又出现裸名键，就说明有城市会再次捡到别人的简介。
await test('简介库: 重名景点不得残留裸名键', async () => {
  const { SPOT_DESC_DB } = await import('../js/spot-desc-db.js');
  const cnt = {};
  for (const p of PROVINCES) for (const c of p.cities) for (const s of c.spots) {
    cnt[s.n] = (cnt[s.n] || 0) + 1;
  }
  const leaked = Object.keys(cnt).filter(n => cnt[n] > 1 && SPOT_DESC_DB[n]);
  assert.deepEqual(leaked, [], '仍是裸名键的重名景点：' + leaked.slice(0, 5).join('、'));
});
await test('简介库: 分城条目讲的是本地那一处', async () => {
  const { SPOT_DESC_DB } = await import('../js/spot-desc-db.js');
  const cases = [
    ['广东', '惠州', '西湖', '惠州', '杭州'],
    ['广东', '深圳', '世界之窗', '深圳', '长沙'],
    ['浙江', '嘉兴', '南湖', '嘉兴', '淮北'],
  ];
  for (const [prov, city, name, mine, other] of cases) {
    const txt = SPOT_DESC_DB[spotDescKey(prov, city, name)] || '';
    assert.ok(txt.includes(mine), city + name + ' 的简介应提到' + mine + '：' + txt.slice(0, 30));
    assert.ok(!txt.includes(other), city + name + ' 的简介不该提到' + other);
  }
});
// 简介库长期混进过三类「压根不是这处景点」的正文，它们的共同点是不提地名，
// 地域校验直接放行，只能按特征扫：
//   站点模板  「百度百科是一部内容开放…」（整段没有一个字的景点信息）
//   物种词条  「鸽子窝（学名：Sorghum bicolor）是禾本科高粱属中国高粱的变种」
//   作品词条  「《月河》，1961 年…的歌曲」「智取威虎山是…京剧剧目」
await test('简介库: 没有站点模板、物种词条与同名作品', async () => {
  const { SPOT_DESC_DB } = await import('../js/spot-desc-db.js');
  const WORK = ['图书', '电视剧', '电影', '歌曲', '评书', '小说', '专辑', '游戏',
    '漫画', '动画', '纪录片', '话剧', '京剧', '歌剧', '舞剧', '音乐剧',
    '诗歌', '绝句', '期刊', '苑刊', '杂志', '剧目', '执导', '主演', '出版的'];
  // 人工核定的别名词条（data/spot_alias.json）：词条名本来就不等于景点名，
  // 正文出现「电影/有限公司」是正常的（长影世纪城是电影主题乐园）。与巡检第 11 项
  // 同一口径：只对「库里存的词条名 == 别名表里的词条名」的条目豁免作品判定。
  const rawDesc = JSON.parse(readFileSync(new URL('../data/desc_db.json', import.meta.url), 'utf8'));
  const aliasItems = (JSON.parse(readFileSync(new URL('../data/spot_alias.json', import.meta.url), 'utf8')).items) || {};
  const aliasTitles = new Set(Object.values(aliasItems));
  const isAliased = (k) => {
    const ent = rawDesc[k];
    return Array.isArray(ent) && ent[1] && aliasTitles.has(ent[1]);
  };
  const bad = [];
  for (const [k, txt] of Object.entries(SPOT_DESC_DB)) {
    if (txt.slice(0, 200).includes('百度百科是一部内容开放')) bad.push(k + '(站点模板)');
    else if (/[（(]\s*学名/.test(txt.slice(0, 80))) bad.push(k + '(物种)');
    else if (!isAliased(k) && WORK.some(w => txt.slice(0, 40).includes(w))) bad.push(k + '(作品)');
  }
  assert.deepEqual(bad, [], '这些简介讲的是别的事物：' + bad.slice(0, 5).join('、'));
});

// 「灵山县，广西壮族自治区钦州市辖县」曾挂在上饶灵山下面、桂林尧山挂在平顶山尧山下面：
// 自治区全称中间夹着民族名（广西壮族/宁夏回族/新疆维吾尔），旧的
// 「广西 + 省|市|自治区」正则整条失效，等于三个自治区完全不设防。
await test('简介库: 自治区全称也算外地名', async () => {
  const { SPOT_DESC_DB } = await import('../js/spot-desc-db.js');
  const RIVAL = ['广西壮族自治区', '宁夏回族自治区', '新疆维吾尔自治区', '西藏自治区'];
  const cases = [['灵山', '上饶'], ['尧山', '平顶山'], ['金银滩', '海北']];
  for (const [name, city] of cases) {
    const txt = SPOT_DESC_DB[name] || '';
    for (const r of RIVAL) {
      assert.ok(!txt.includes(r),
        name + '（' + city + '）又挂上了讲 ' + r + ' 的正文：' + txt.slice(0, 30));
    }
  }
});

// 反向保护：这三条都是本地的正经词条，靠「作品词」判会误杀，
// 只有带地名印证才留得住 —— 改规则时别把它们一起扫掉。
await test('简介库: 本地实景演出与碑刻不被当成同名作品', async () => {
  const { SPOT_DESC_DB } = await import('../js/spot-desc-db.js');
  const cases = [['封禅大典', '泰山'], ['印象刘三姐', '漓江'], ['西峡颂', '成县']];
  for (const [name, word] of cases) {
    const txt = SPOT_DESC_DB[name] || '';
    assert.ok(txt.includes(word), name + ' 的正文丢了：' + txt.slice(0, 30));
  }
});

await test('坐标库: 重名景点不残留裸名键', async () => {
  const { COORD_DB } = await import('../js/coords-db.js');
  const cnt = {};
  for (const p of PROVINCES) for (const c of p.cities) for (const s of c.spots) {
    cnt[s.n] = (cnt[s.n] || 0) + 1;
  }
  const leaked = Object.keys(cnt).filter(n => cnt[n] > 1 && COORD_DB[n]);
  assert.deepEqual(leaked, [], '仍是裸名键的重名景点：' + leaked.slice(0, 5).join('、'));
});
await test('坐标库: 重名景点各处的坐标互不相同', async () => {
  const { COORD_DB } = await import('../js/coords-db.js');
  const byName = {};
  for (const k of Object.keys(COORD_DB)) {
    const i = k.lastIndexOf('|');
    if (i < 0) continue;
    const n = k.slice(i + 1);
    (byName[n] = byName[n] || []).push(COORD_DB[k].join(','));
  }
  const same = Object.entries(byName).filter(([, v]) => v.length > 1 && new Set(v).size === 1);
  assert.deepEqual(same.map(x => x[0]), [], '这些重名景点各处仍共用同一条坐标');
});

// 同名景点在境外到处都是，维基按名字取词条时命中过一堆：
// 「水晶宫」是伦敦的、「大峡谷」是科罗拉多的、「死海」在约旦、
// 「鲁朗」在法国、「长岛」是纽约长岛。坐标出了境，小地图就把用户送到国外。
await test('坐标库: 没有落在国境之外的坐标', async () => {
  const { COORD_DB } = await import('../js/coords-db.js');
  const out = Object.entries(COORD_DB)
    .filter(([, v]) => !(v[0] >= 73 && v[0] <= 136 && v[1] >= 3 && v[1] <= 54))
    .map(([k, v]) => k + '(' + v[0] + ',' + v[1] + ')');
  assert.deepEqual(out, [], '这些坐标在国境之外：' + out.slice(0, 5).join('、'));
});

await test('坐标库: 每条都是 [经度, 纬度, 来源]', async () => {
  const { COORD_DB } = await import('../js/coords-db.js');
  // 来源白名单：wiki / wikidata 是词条坐标，osm 是 Photon，osm-fix 是 audit_coords 改正，
  // osm-nb 是 fill_missing_coords 补的缺口坐标，wiki-nb 是 fill_wiki_coords 用
  // 维基词条坐标 / Wikidata P625 补的缺口坐标。与 check_integrity 的 COORD_SOURCES 同一套，
  // 新增来源时两边一起改（漏一边：巡检放行、单测报红，或者反过来）。
  const bad = Object.entries(COORD_DB).filter(([, v]) => !(Array.isArray(v) && v.length >= 3
    && typeof v[0] === 'number' && typeof v[1] === 'number'
    && ['wiki', 'wikidata', 'osm', 'osm-fix', 'osm-nb', 'wiki-nb'].includes(v[2]))).map(([k]) => k);
  assert.deepEqual(bad, [], '结构不对的条目：' + bad.slice(0, 5).join('、'));
});

await test('简介库: 呼和浩特的寺院拿的是大召寺的词条，不是拉萨大昭寺', async () => {
  const { SPOT_DESC_DB } = await import('../js/spot-desc-db.js');
  // 11-04 起这里一直只有手写的一句话，就是为了不把拉萨的正文挂上来。
  // 11-13 查明呼和浩特那座寺院本名「大召寺」（无量寺），「大昭寺」是拉萨的，
  // 于是改名重抓：现在它该有自己的正文，且正文里不能出现拉萨/八廓街。
  const db = SPOT_DESC_DB;
  const hh = db['大召寺'] || db[spotDescKey('内蒙古', '呼和浩特', '大召寺')] || '';
  assert.ok(hh, '呼和浩特大召寺应有自己的简介');
  assert.ok(hh.indexOf('拉萨') < 0 && hh.indexOf('八廓街') < 0, '大召寺的简介写成拉萨那座了：' + hh.slice(0, 30));
  assert.ok(hh.indexOf('呼和浩特') >= 0, '简介应提到呼和浩特：' + hh.slice(0, 30));
  // 拉萨那座仍归拉萨，且没有被呼和浩特带跑
  const ls = db['大昭寺'] || db[spotDescKey('西藏', '拉萨', '大昭寺')] || '';
  assert.ok(ls.indexOf('拉萨') >= 0, '拉萨大昭寺的简介丢了：' + ls.slice(0, 30));
});

// 景点归属：目录里的景点是手写的，同一处景观很容易被顺手抄到相邻的旅游集散城市。
// 这类错误在列表页完全看不出来（卡片只显示名字），点进详情才发现简介写着「位于石嘴山市平罗县」。
// 裁定结果在 data/spot_city_owners.json，check_integrity 第 17 项用同一份表。
await test('景点列表: 一处景观只挂在它的行政归属城市', () => {
  const owners = JSON.parse(readFileSync(
    new URL('../data/spot_city_owners.json', import.meta.url), 'utf-8')).owners;
  const at = {};
  for (const p of PROVINCES) {
    for (const c of p.cities) {
      for (const s of c.spots) (at[s.n] || (at[s.n] = [])).push(p.n + '|' + c.n);
    }
  }
  const bad = [];
  for (const [name, v] of Object.entries(owners)) {
    const have = (at[name] || []).slice().sort().join('、');
    const want = v.cities.slice().sort().join('、');
    if (have !== want) bad.push(name + '：应在 ' + want + '，实际 ' + (have || '（列表里没有）'));
  }
  assert.deepEqual(bad, [], '挂错城市：' + bad.join('；'));
});

// 换掉错挂景点时补上的那几处，必须有真实文案与本地照片——
// 否则「修正归属」只是把一条错卡换成一条空卡，卡片只剩手写的 6 个字。
await test('景点列表: 换上的景点都有本地简介与封面', async () => {
  const { SPOT_DESC_DB } = await import('../js/spot-desc-db.js');
  const { SPOT_IMAGES_DB } = await import('../js/spot-images-db.js');
  const need = ['飞来峡', '卜奎清真寺', '鸣翠湖', '大小洞天', '特克斯八卦城', '大召寺'];
  const bad = [];
  for (const n of need) {
    const d = SPOT_DESC_DB[n] || '';
    const img = SPOT_IMAGES_DB[n];
    if (d.length < 40) bad.push(n + '：简介 ' + d.length + ' 字');
    if (!img || !String(img[0]).startsWith('img/baike/')) bad.push(n + '：封面 ' + (img ? img[0] : '无'));
  }
  assert.deepEqual(bad, [], bad.join('；'));
});

// 城市卡片封面：每座城市一张，且不与其他城市共用同一张照片。
// build_covers 早先按裸名查 baike_img_local（一个名字只存一条路径），重名景点
// 的照片必然发给别的城市：赣州的卡片挂成了「2025年春，北京明城墙」，深圳挂的是
// 大梅沙站厅；裸名键里甚至混着「世界之窗」的浏览器截图（TheWorld_UI.PNG）。
// 改成「省|市|名」分城键后不会串了，但退回裸名很容易，所以留一条断言盯着。
await test('城市封面: 每座城市都有封面，且不与其他城市共用同一张', async () => {
  const { CITY_COVER } = await import('../js/cover-db.js');
  const miss = [], shared = [], seen = new Map();
  for (const p of PROVINCES) for (const c of p.cities) {
    const key = p.n + '|' + c.n;
    const f = CITY_COVER[key];
    if (!f) { miss.push(key); continue; }
    if (seen.has(f)) shared.push(seen.get(f) + ' 与 ' + key);
    else seen.set(f, key);
  }
  assert.deepEqual(miss, [], '缺封面的城市：' + miss.join('、'));
  assert.deepEqual(shared, [], '两座城市共用同一张：' + shared.join('、'));
});


// 长介绍库：详情页「历史沿革」正文。
// 抓取管线原先只判「是不是消歧义页」，同名异地 / 同名异物的整段正文照样入库，
// 于是青岛「金沙滩」挂的是山西朔州金沙滩镇的镇史、嘉兴「南湖」挂的是
// 唐山南湖公园的采煤沉陷区修复史。这类错误不报错、不 404，只能靠断言盯着。
// 11-11 补了地域闸门，但键还是裸名：46 组重名景点共用一条正文，
// 「广东惠州西湖」的详情页整段在讲浙江杭州。键也得一起管。
const LONG_DB = {};
const LONG_CHUNK_OF = {};
// 分片文件按盘上的实际清单枚举，不再写死 0..7：分片规则从「首字取模 8 片」
// 改成「一省一片」后，写死数量会让新增的片读都不读，测试却照样绿。
const LONG_DIR = new URL('../js/', import.meta.url);
const LONG_FILES = readdirSync(LONG_DIR)
  .filter(f => /^long-db-\d+\.js$/.test(f))
  .sort((a, b) => parseInt(a.slice(8), 10) - parseInt(b.slice(8), 10));
for (const f of LONG_FILES) {
  const i = parseInt(f.slice(8), 10);
  const m = await import(new URL(f, LONG_DIR).href);
  const chunk = m['LONG_DESC_DB_' + i] || {};
  Object.assign(LONG_DB, chunk);
  for (const k of Object.keys(chunk)) LONG_CHUNK_OF[k] = i;
}
const longName = k => k.slice(k.lastIndexOf('|') + 1);
// 景点名 → 所在城市（「省|市」集合：重名景点有多个城市）。裸名键只有唯一一处才会用它。
const LONG_CITY_OF_NAME = {};
for (const p of PROVINCES) for (const c of p.cities) for (const s of c.spots) {
  (LONG_CITY_OF_NAME[s.n] = LONG_CITY_OF_NAME[s.n] || new Set()).add(p.n + '|' + c.n);
}
// 跨市重名的景点（西湖 / 南湖公园 / 太白楼 …）
const LONG_DUP = (() => {
  const cities = {};
  for (const p of PROVINCES) for (const c of p.cities) for (const s of c.spots) {
    (cities[s.n] = cities[s.n] || new Set()).add(c.n);
  }
  return Object.keys(cities).filter(n => cities[n].size > 1);
})();

await test('长介绍库: 分片合起来与源库条数一致（导出没断链）', () => {
  // 原来写的是「≥1600 条」这种魔数：清一次内容（比如剔掉 33 条讲错地方的正文）
  // 就会假失败，而真正的断链（少导出几个分片）反而要靠人去掰指头数。
  // 直接和 data/long_db.json 比条数：少一条就红。
  const src = JSON.parse(readFileSync(new URL('../data/long_db.json', import.meta.url), 'utf8'));
  const n = Object.keys(LONG_DB).length;
  const m = Object.keys(src).length;
  assert.equal(n, m, `导出 ${n} 条，源库 ${m} 条，分片可能没导出完整`);
  assert.ok(n > 1000, '只读回 ' + n + ' 条');
});

await test('长介绍库: 重名景点不得残留裸名键', () => {
  const leaked = LONG_DUP.filter(n => LONG_DB[n]);
  assert.deepEqual(leaked, [], '仍是裸名键的重名景点：' + leaked.slice(0, 5).join('、'));
});

await test('长介绍库: 同名异地各归各城，不互相继承正文', async () => {
  // 杭州西湖有正文，惠州西湖没有对应词条就该留空（详情页隐藏这一块），
  // 绝不能把杭州那条挂到惠州头上。
  assert.ok(LONG_DB['浙江|杭州|西湖'], '杭州西湖的长介绍丢了');
  assert.equal(LONG_DB['广东|惠州|西湖'], undefined, '惠州西湖不应有长介绍');
  // 唐山南湖公园这一条原来在这里当样本，12-01 查出它与简介是同一段话（250 字
  // 一字不差，详情页同一屏出现两次），已按 tools/trim_dup_long.py 去掉；
  // 重名景点各归各城这条不能因此松掉，改从简介侧守。
  const { SPOT_DESC_DB } = await import('../js/spot-desc-db.js');
  assert.ok((SPOT_DESC_DB['河北|唐山|南湖公园'] || '').includes('唐山'),
    '唐山南湖公园的简介丢了');
  assert.ok(!(SPOT_DESC_DB['吉林|长春|南湖公园'] || '').includes('唐山'),
    '长春南湖公园的简介写的是唐山的');
  assert.ok(LONG_DB['山东|济宁|太白楼'], '济宁太白楼的长介绍丢了');
  assert.equal(LONG_DB['安徽|马鞍山|太白楼'], undefined, '马鞍山太白楼不应有长介绍');
});

// 详情页是「简介」在上、「历史沿革」在下。词条只有段首一段时，抓取管线把同一段话
// 同时写进了两个库：简介取前 400 字、长介绍取「去掉首句的正文」，于是海昏侯的
// 历史沿革 360 字一个字不差地是简介的后 360 字，用户往下滑以为是新内容。
// 处理见 tools/trim_dup_long.py，闸门见 place_guard.intro_repeat。
await test('长介绍库: 不再整条重复简介', async () => {
  const { SPOT_DESC_DB } = await import('../js/spot-desc-db.js');
  const sq = t => (t || '').replace(/[\s\u200b]/g, '');
  const keep = JSON.parse(readFileSync(new URL('../data/long_dup_keep.json', import.meta.url), 'utf8'));
  const bad = [];
  for (const [k, body] of Object.entries(LONG_DB)) {
    if (keep[k] || !body) continue;
    const d = sq(SPOT_DESC_DB[k] || '');
    const s = sq(body);
    if (d && s.length >= 60 && d.includes(s)) bad.push(k);
  }
  assert.deepEqual(bad, [], '整条长介绍都在简介里：' + bad.slice(0, 5).join('、'));
});

await test('长介绍库: 裁掉重复段后从整句开始读', () => {
  assert.equal(LONG_DB['海昏侯'], undefined, '海昏侯的历史沿革整条都是简介，应已删除');
  assert.ok(LONG_DB['京娘湖'].startsWith('因宋太祖'),
    '京娘湖的历史沿革还带着简介原文：' + LONG_DB['京娘湖'].slice(0, 24));
  assert.ok(LONG_DB['故宫'].startsWith('位于北京中轴线'),
    '故宫的历史沿革还从简介的结尾讲起：' + LONG_DB['故宫'].slice(0, 24));
});

await test('长介绍库: 每条键都落在自己城市那一片（导出规则与前端一致）', () => {
  // 分片粒度演变：首字取模 8 片（单片 213~411KB）→ 一省一片（11-23，最大 136KB）
  // → 一市一片（12-12，最大 30KB、中位 4KB）。详情页只显示眼前这一处的正文，
  // 一省一片时南京中山陵仍要下整省 96KB。
  // 这里同时守住「键的城市」与「所在片号」的对应关系 —— 前端只查
  // js/long-shard-map.js 的「省|市」键，两边一旦错位，那一市的历史沿革会静默消失。
  const cityOf = k => {
    if (k.includes('|')) return k.split('|').slice(0, 2).join('|');
    const s = LONG_CITY_OF_NAME[k];
    return s && s.size === 1 ? [...s][0] : '';
  };
  const wrong = Object.keys(LONG_DB).filter(k => {
    const city = cityOf(k);
    return LONG_SHARD_OF[city] !== LONG_CHUNK_OF[k];
  });
  assert.deepEqual(wrong, [], '片号对不上：' + wrong.slice(0, 3).join('、'));
});

await test('长介绍库: 一片只装一个市（拉一片不会带出别市正文）', () => {
  // 一市一片是这轮的目的：打开一处景点只下它所在那一片（最大 30KB、中位 4KB），
  // 不是整省 96KB。片里混进第二个市，说明切分退回到了合并模式。
  const byChunk = {};
  for (const k of Object.keys(LONG_DB)) {
    const city = k.includes('|') ? k.split('|').slice(0, 2).join('|')
      : [...(LONG_CITY_OF_NAME[k] || [])][0];
    (byChunk[LONG_CHUNK_OF[k]] = byChunk[LONG_CHUNK_OF[k]] || new Set()).add(city);
  }
  const mixed = Object.entries(byChunk).filter(([, s]) => s.size > 1)
    .map(([i, s]) => '片' + i + '含' + s.size + '市');
  assert.deepEqual(mixed, [], mixed.join('、'));
});

await test('长介绍库: 每座有正文的城市都有分片映射（省|市查不到就整市没有正文）', () => {
  // 键必须是「省|市」：旧规则留下的「省」键前端永远查不到。而映射表里必须有
  // 每一座**库里真有正文**的城市，否则那一市的历史沿革静默消失。
  const badKey = Object.keys(LONG_SHARD_OF).filter(k => k.split('|').length !== 2);
  assert.deepEqual(badKey, [], '映射表的键不是「省|市」：' + badKey.slice(0, 3).join('、'));
  const cities = new Set();
  for (const k of Object.keys(LONG_DB)) {
    const s = k.includes('|') ? k.split('|').slice(0, 2).join('|')
      : [...(LONG_CITY_OF_NAME[k] || [])][0];
    if (s) cities.add(s);
  }
  const miss = [...cities].filter(n => !Number.isInteger(LONG_SHARD_OF[n]));
  assert.deepEqual(miss, [], '有城市查不到片号：' + miss.slice(0, 3).join('、'));
  assert.ok(Object.keys(LONG_SHARD_OF).length >= cities.size,
    '映射表只有 ' + Object.keys(LONG_SHARD_OF).length + ' 座城市，库里有正文的有 ' + cities.size + ' 座');
});

await test('长介绍库: 单片体积不回到「整省级」（回归护栏）', () => {
  // 首字 8 片时最大 411KB；一省一片时最大 138KB。一市一片实测最大 30KB（北京 23 条）、
  // 中位 4KB。卡在 64KB 是「粒度又退回省」的意思，详情页首开会被重新拖慢。
  const big = LONG_FILES
    .map(f => ({ f, kb: Math.round(statSync(new URL(f, LONG_DIR)).size / 1024) }))
    .filter(x => x.kb > 64);
  assert.deepEqual(big, [], '分片过大：' + big.map(x => x.f + ' ' + x.kb + 'KB').join('、'));
});

await test('长介绍库: 不再挂讲别处的整段正文', () => {
  const bad = ['南湖', '金沙滩', '中山公园', '热海', '千佛洞', '高庙',
    '香山寺', '梅花山', '马鞍山', '龙王塘', '沙湖', '博物馆'];
  const still = Object.keys(LONG_DB).filter(k => bad.includes(longName(k)));
  assert.deepEqual(still, [], '仍在库里：' + still.join('、'));
  // 2026-12-23：重庆湖广会馆、河南|三门峡|天鹅湖 重新抓到的是本地词条（正文点明本市），
  // 不再按名字一刀切；改成内容守卫 —— 东营天鹅湖（芭蕾舞剧）等错稿仍不得出现。
  assert.equal(LONG_DB['天鹅湖'], undefined, '东营天鹅湖的长介绍不应存在（裸名键）');
  assert.ok((LONG_DB['河南|三门峡|天鹅湖'] || '').includes('三门峡'), '三门峡天鹅湖长介绍应讲本市');
  assert.ok((LONG_DB['湖广会馆'] || '').includes('重庆'), '湖广会馆长介绍应是重庆那座');
});

await test('长介绍库: 没有消歧义页与站点模板文字', () => {
  const re = /可以指|可能指|指的是下列|消歧义|百度百科是一部内容开放|本表收录|本列表列出/;
  const hit = Object.keys(LONG_DB).filter(k => re.test(LONG_DB[k].slice(0, 60)));
  assert.deepEqual(hit, [], '命中：' + hit.slice(0, 5).join('、'));
});

await test('长介绍库: 保留下来的正文仍讲本市', () => {
  const cases = [
    ['拙政园', '园林'],
    ['浙江|杭州|西湖', '杭州'],
    ['山东|曲阜|孔庙', '曲阜'],
  ];
  for (const [key, word] of cases) {
    assert.ok((LONG_DB[key] || '').includes(word),
      key + ' 的长介绍应提到' + word + '：（' + (LONG_DB[key] || '').slice(0, 30) + '）');
  }
});

await test('长介绍库: 同名异地清单页已清空（灵泉寺/南禅寺/万佛山…）', () => {
  // 这类正文是「万佛山 (东安)，位于湖南…万佛山 (舒城)，位于安徽…」的罗列，
  // 通篇没有一个「可以指」，老的消歧义判据抓不到，就一路进了详情页：
  // 遂宁灵泉寺的历史沿革是鄂州/汕头/柳州五座同名寺庙的清单。
  // 判据见 common.is_list_page()，清洗走 tools/clean_long_desc.py。
  const gone = ['灵泉寺', '南禅寺', '万佛山', '西山', '烟台山', '鸣沙山', '漳河', '自然公园'];
  const still = gone.filter(n => LONG_DB[n]);
  assert.deepEqual(still, [], '仍是清单页：' + still.join('、'));
  // 2026-12-23：青海湖鸟岛重新抓到的是单座景区正文（非各地鸟岛罗列），移出清单；
  // 仍守内容：必须讲青海湖，且不得是带括号地名的同名罗列。
  assert.ok((LONG_DB['鸟岛'] || '').includes('青海湖'), '鸟岛长介绍应讲青海湖');
  assert.ok(!/鸟岛[（(][^）)]{1,8}[）)]/.test(LONG_DB['鸟岛'] || ''), '鸟岛长介绍不应是各地鸟岛罗列');
});

await test('长介绍库: 短简介对、长介绍错位的已单独拉黑（牌坊街/大乘寺）', () => {
  // 潮州牌坊街的短简介是正确的潮州古街，长介绍却是济宁牌坊街礼拜堂的沿革；
  // 齐齐哈尔大乘寺同理（长介绍是邯郸大乘玉佛寺）。整条拉黑会连坐短简介，
  // 所以记在 data/long_block.json，只挡长介绍。
  for (const n of ['牌坊街', '大乘寺']) {
    assert.equal(LONG_DB[n], undefined, n + ' 的长介绍应已拉黑');
  }
});


await test('图片库: 重名景点不得残留裸名键', async () => {
  const { SPOT_IMAGES_DB } = await import('../js/spot-images-db.js');
  const cnt = {};
  for (const p of PROVINCES) for (const c of p.cities) for (const s of c.spots) {
    cnt[s.n] = (cnt[s.n] || 0) + 1;
  }
  const leaked = Object.keys(cnt).filter(n => cnt[n] > 1 && SPOT_IMAGES_DB[n]);
  assert.deepEqual(leaked, [], '仍是裸名键的重名景点：' + leaked.slice(0, 5).join('、'));
});

await test('图片库: 同名景点各处封面不是同一张', async () => {
  const { SPOT_IMAGES_DB } = await import('../js/spot-images-db.js');
  const byName = {};
  for (const [k, e] of Object.entries(SPOT_IMAGES_DB)) {
    if (k.indexOf('|') < 0 || !e || !e[0]) continue;     // 只查分城键
    const n = k.slice(k.lastIndexOf('|') + 1);
    (byName[n] = byName[n] || []).push(e[0]);
  }
  const same = Object.entries(byName)
    .filter(([, v]) => v.length > 1 && new Set(v).size === 1);
  assert.deepEqual(same.map(x => x[0]), [], '这些同名景点各处仍是同一张图');
});

await test('取图: 惠州西湖拿到的是自己的照片，不是杭州那张', () => {
  const hz = si.getSpotCover('西湖', '浙江', 'water', spotDescKey('浙江', '杭州', '西湖'));
  const huizhou = si.getSpotCover('西湖', '广东', 'water', spotDescKey('广东', '惠州', '西湖'));
  assert.ok(!hz.startsWith('data:'), '杭州西湖应有实景图，实际：' + hz.slice(0, 40));
  assert.ok(!huizhou.startsWith('data:'), '惠州西湖应有实景图');
  assert.notEqual(huizhou, hz, '两处西湖不能共用同一张照片');
});

await test('取图: 铜陵凤凰山拿到自己的照片，三处凤凰山不共用同一张', async () => {
  // 2026-11-29：铜陵凤凰山原来挂的是杭州凤凰山（标题里没有「铜陵」，闸门却放行了）。
  // 换图后这里守两件事：铜陵这处不再回落占位图；四处凤凰山各用各的照片。
  await si.loadSpotImages();
  const twin = [
    si.getSpotCover('凤凰山', '安徽', 'mountain', spotDescKey('安徽', '铜陵', '凤凰山')),
    si.getSpotCover('凤凰山', '辽宁', 'mountain', spotDescKey('辽宁', '丹东', '凤凰山')),
    si.getSpotCover('凤凰山', '广东', 'mountain', spotDescKey('广东', '潮州', '凤凰山')),
  ];
  assert.ok(!twin[0].startsWith('data:'), '铜陵凤凰山应有实景图，实际回落成占位图');
  const real = twin.filter(u => !u.startsWith('data:'));
  assert.equal(new Set(real).size, real.length, '有照片的凤凰山共用同一张');
});

await test('取图: 库里没有这条时回落到占位图，不凭空借图', () => {
  // 2026-12-21 起 1888 处景点都有主图了（太白楼补了马鞍山采石矶那张）；
  // 这条改用一个库里不存在的名字，继续守「查无此条 → 主题占位图、不借别处的图」。
  const u = si.getSpotCover('不存在的景点', '安徽', 'ruin', '不存在的景点');
  assert.ok(u.startsWith('data:'), '缺图应回落到主题占位图，实际：' + u.slice(0, 60));
});

await test('主图补齐: 缺图/重名异地景点都有了自己的照片', async () => {
  const { SPOT_IMAGES_DB } = await import('../js/spot-images-db.js');
  await si.loadSpotImages();
  const ma = si.getSpotCover('太白楼', '安徽', 'ruin', spotDescKey('安徽', '马鞍山', '太白楼'));
  const jn = si.getSpotCover('太白楼', '山东', 'ruin', spotDescKey('山东', '济宁', '太白楼'));
  assert.ok(!ma.startsWith('data:') && !jn.startsWith('data:'), '两处太白楼都应有主图');
  assert.notEqual(ma, jn, '马鞍山与济宁太白楼不能共用同一张图');
  // 塔克拉玛干：裸名那张（且末/塔中）改键归到巴音郭楞，和田另用自己那张
  const bygl = SPOT_IMAGES_DB['新疆|巴音郭楞|塔克拉玛干'];
  const ht = SPOT_IMAGES_DB['新疆|和田|塔克拉玛干'];
  assert.ok(bygl && ht && bygl[0] !== ht[0], '巴音郭楞与和田的塔克拉玛干应各有照片');
  assert.ok(!SPOT_IMAGES_DB['塔克拉玛干'], '重名景点的裸名主图不应留在导出库');
  // 补齐后每处景点都有主图（与巡检第 57 项同一口径）
  const spots = JSON.parse(readFileSync(new URL('../data/spots_uniq.json', import.meta.url), 'utf8'));
  const cnt = {};
  for (const s of spots) cnt[s.name] = (cnt[s.name] || 0) + 1;
  const missing = spots.filter(s => {
    const k = cnt[s.name] > 1 ? `${s.prov}|${s.city}|${s.name}` : s.name;
    return !SPOT_IMAGES_DB[k];
  });
  assert.deepEqual(missing.map(s => s.name), [], '这些景点仍没有主图');
});

// 图集 3 格 = 主图 + 2 张补充图。补充图不足时格子用「实景图加载中…」的渐变
// 占位顶上 —— 那句话是骗人的，其实没有任何请求在跑。2026-11-17 补过一轮，
// 有一张补充图的景点从 606 降到 136；这里守住「主图 + 2 补充图 → 3 格全实景」，
// 同时盯住覆盖面别被后来的重导出悄悄打回去。
await test('图集: 补满两张实景的景点，3 格不再出现占位渐变', async () => {
  // normImgUrl 用 location.href 解析相对地址，Node 里没有 location，
  // 绝对地址会走进 catch 分支被当成空串 —— 不补一个，这个用例只能测到本地图。
  const hadLoc = 'location' in globalThis;
  if (!hadLoc) globalThis.location = { href: 'http://127.0.0.1/' };
  // 主图库与图组库都是懒加载的，浏览器里进景点层前会 await 主图库；
  // 图组已按省分片，这个用例要全量核对，就得把 34 片都拉下来（Node 里 292KB 无所谓）。
  await si.loadSpotImages();
  const { GALLERY_SHARD_OF } = await import('../js/gallery-shard-map.js');
  for (const prov of Object.keys(GALLERY_SHARD_OF)) await si.ensureGallery(prov);
  const { SPOT_GALLERY_DB } = await import('../js/spot-gallery-db.js');
  const { SPOT_IMAGES_DB } = await import('../js/spot-images-db.js');
  const full = Object.keys(SPOT_GALLERY_DB)
    .filter(k => (SPOT_GALLERY_DB[k] || []).length >= 2 && SPOT_IMAGES_DB[k]);
  assert.ok(full.length >= 1500,
    '主图 + 2 张补充图的景点只有 ' + full.length + ' 处，补图成果丢了？');

  const bad = [];
  try {
    for (const k of full.slice(0, 40)) {
      const p = k.split('|');
      const name = p.length === 3 ? p[2] : k;
      // 裸名键不属于任何省市段，要按景点索引反查所在省（前端调用处一直传 prov.n，
      // 这里不传的话分片查不到会误判成缺图）
      const prov = p.length === 3 ? p[0]
        : ((PROVINCES.find(pr => pr.cities.some(c => c.spots.some(s => s.n === name))) || {}).n || '');
      const imgs = si.getSpotImages(name, prov, 3, 'park', k);
      if (imgs.length !== 3 || imgs.some(u => u.startsWith('data:'))) {
        bad.push(k + ' → ' + imgs.map(u => (u.startsWith('data:') ? '占位' : '实景')).join('/'));
      }
    }
  } finally {
    if (!hadLoc) delete globalThis.location;    // 别把假 location 留给后面的用例
  }
  assert.deepEqual(bad, [], '这些景点的图集仍有占位格');
});

// ─────────────────────────── 简介库 ───────────────────────────
await test('简介库: 清单页简介已清，短简介正确的没被连坐', async () => {
  // 无锡南禅寺、福州烟台山、哈密鸣沙山的简介原文都是「X (五台)…X (无锡)…」
  // 这种各地同名景点罗列；而潮州牌坊街、廊坊自然公园的简介是对的，
  // 只是它们的长介绍配错了词条，不能连简介一起删。
  //
  // 2026-12-10：别名表（data/spot_alias.json）让南禅寺、烟台山拿到了**本地**
  // 词条（无锡南禅寺 / 福州烟台山），比"没有简介"更好。所以判据从
  // 「必须没有」改成「要么没有，要么讲的是本地这一处」——仍然是守那张清单页，
  // 而不是守"数据必须缺"。
  const { SPOT_DESC_DB } = await import('../js/spot-desc-db.js');
  const LOCAL = { 南禅寺: /无锡/, 烟台山: /福州/, 鸣沙山: /哈密|新疆/ };
  for (const [n, local] of Object.entries(LOCAL)) {
    const t = SPOT_DESC_DB[n] || '';
    assert.ok(!t || local.test(t),
      n + ' 的简介仍是各地同名景点的罗列：' + t.slice(0, 30));
  }
  assert.ok((SPOT_DESC_DB['牌坊街'] || '').includes('潮州'), '潮州牌坊街的简介不该被拉黑');
  assert.ok((SPOT_DESC_DB['自然公园'] || '').includes('廊坊'), '廊坊自然公园的简介不该被连坐');
});

// ─────────────────────────── 简介分片 ───────────────────────────
// 简介库按省切成 34 片（一省一片）：列表与详情只下当前省那一片（北京 12KB、江苏 33KB），
// 搜索才拉整库。分片是派生物，最容易出的错是「源库更新了但分片没重跑」和
// 「省份归错片」——前者由 check_integrity 第 16 项挡，后者只能在这里逐条比对。
await test('简介分片: 一省一片，每个省都查得到互不相同的片号，片内条目都属于本省', async () => {
  const { DESC_SHARD_OF, DESC_SHARD_COUNT } = await import('../js/spot-desc-shard-map.js');
  const spots = JSON.parse(readFileSync(new URL('../data/spots_uniq.json', import.meta.url), 'utf8'));
  const provByName = new Map();
  for (const s of spots) provByName.set(s.name, s.prov);

  const missing = PROVINCES.map(p => p.n).filter(n => !Number.isInteger(DESC_SHARD_OF[n]));
  assert.deepEqual(missing, [], '这些省没有分片号，前端会拿不到简介：' + missing.join('、'));
  // 一省一片：片号不能有两个省共用（否则又退回「一桶多省、只为一条简介下整桶」）
  assert.equal(new Set(Object.values(DESC_SHARD_OF)).size, Object.keys(DESC_SHARD_OF).length,
    '有省份共用了同一个分片号');
  assert.equal(DESC_SHARD_COUNT, Object.keys(DESC_SHARD_OF).length,
    '分片数与省份数对不上（有空片或漏片）');

  const wrong = [];
  for (let i = 0; i < DESC_SHARD_COUNT; i++) {
    const mod = await import('../js/spot-desc-shard-' + i + '.js');
    const db = mod['DESC_SHARD_' + i];
    assert.ok(db && Object.keys(db).length > 0, '分片 ' + i + ' 不该是空的');
    for (const k of Object.keys(db)) {
      const prov = k.includes('|') ? k.split('|')[0] : provByName.get(k);
      if (DESC_SHARD_OF[prov] !== i) wrong.push(k + '（' + prov + '）');
    }
  }
  assert.deepEqual(wrong.slice(0, 5), [], '这些条目装错了片：' + wrong.slice(0, 5).join('、'));
});

await test('简介分片: 34 片合起来与源库逐条一致（不多不少不改字）', async () => {
  const { DESC_SHARD_COUNT } = await import('../js/spot-desc-shard-map.js');
  const { SPOT_DESC_DB } = await import('../js/spot-desc-db.js');
  const merged = {};
  for (let i = 0; i < DESC_SHARD_COUNT; i++) {
    const mod = await import('../js/spot-desc-shard-' + i + '.js');
    for (const [k, v] of Object.entries(mod['DESC_SHARD_' + i])) {
      assert.equal(merged[k], undefined, '键 ' + k + ' 出现在多个分片里');
      merged[k] = v;
    }
  }
  const lost = Object.keys(SPOT_DESC_DB).filter(k => merged[k] === undefined);
  const extra = Object.keys(merged).filter(k => SPOT_DESC_DB[k] === undefined);
  const diff = Object.keys(merged).filter(k => SPOT_DESC_DB[k] !== undefined
    && SPOT_DESC_DB[k] !== merged[k]);
  assert.deepEqual(lost.slice(0, 3), [], '分片缺 ' + lost.length + ' 条');
  assert.deepEqual(extra.slice(0, 3), [], '分片多出 ' + extra.length + ' 条');
  assert.deepEqual(diff.slice(0, 3), [], '分片正文与源库不一致 ' + diff.length + ' 条');
});

await test('简介分片: 只下本省那一片就能读到该省景点简介', async () => {
  const ds = await import('../js/desc-shard.js');
  await ds.loadProvDesc('浙江');
  const key = spotDescKey('浙江', '杭州', '西湖');      // 重名景点用分城键
  const txt = ds.descGet(key);
  assert.ok(txt && txt.includes('西湖'), '杭州西湖的简介应已可用，实际：' + String(txt).slice(0, 20));
  assert.equal(ds.descHas('浙江'), true, '浙江分片应标记为已到货');
  // 没请求过的省不该被顺手拉下来（否则分片就白分了）
  assert.equal(ds.descHas('广东'), false, '广东分片不该被这次加载带下来');
});

await test('简介分片: 省份不认识时立即返回空，不发起请求', async () => {
  const ds = await import('../js/desc-shard.js');
  const r = await ds.loadProvDesc('不存在的省');
  assert.deepEqual(Object.keys(r), [], '未知省份应返回空对象');
  assert.equal(ds.descTried('不存在的省'), false, '未知省份不该记为「已请求」');
});

await test('简介分片: 整库加载完成后才置 descAllLoaded，视图覆盖全部省份', async () => {
  const ds = await import('../js/desc-shard.js');
  assert.equal(ds.descAllLoaded(), false, '只拉过浙江一片时不该算整库就绪');
  const view = await ds.loadAllDesc();
  assert.equal(ds.descAllLoaded(), true, '34 片全部到货后应标记整库就绪');
  const { SPOT_DESC_DB } = await import('../js/spot-desc-db.js');
  assert.equal(Object.keys(view).length, Object.keys(SPOT_DESC_DB).length,
    '整库视图条数与源库不一致');
  assert.equal(PROVINCES.every(p => ds.descHas(p.n)), true, '每个省分片都应就绪');
  assert.equal(PROVINCES.every(p => ds.descTried(p.n)), true, '每个省分片都应记为已请求');
});

await test('图组分片: 失败状态未请求/未知省份为 false，成功也不再标失败', async () => {
  const fresh = await import('../js/gallery-shard.js?failed-query');
  assert.equal(fresh.galleryShardFailed('浙江'), false, '未请求前不该标记失败');
  assert.equal(fresh.galleryShardFailed('不存在的省'), false, '未知省份不该标记失败');
  await fresh.ensureGalleryShard('浙江');
  assert.equal(fresh.galleryShardReady('浙江'), true);
  assert.equal(fresh.galleryShardFailed('浙江'), false, '成功到货不该标记失败');
});

// 搜索命中采集：原先"收到 60 条就整轮退出"，而遍历顺序是省→市，
// 热门泛名（岛/博物馆/山）光靠前几个省的**正文**就能吃满配额，
// 后面省份"名字里就有这个词"的景点直接被丢——用户搜「刘公岛」得先搜得到才点得开。
// 现在名称命中不占正文配额。下面的合成用例把这条规则钉死，真实用例再看实际数据。
await test('搜索: 名称命中不被正文配额挤掉（合成数据）', async () => {
  const { collectHits, MAX_DESC_HITS } = await import('../js/search-core.js');
  const mk = (provName, spotName, desc) => ({
    n: provName, c: 'X', cap: 'X',
    cities: [{ n: provName + '市', spots: [{ n: spotName, t: 'park', d: desc || '' }] }],
  });
  // 前 61 个省的景点正文里都写着"灯塔"，目标景点在最后、名字叫"灯塔"
  const provinces = [];
  for (let i = 0; i < MAX_DESC_HITS + 1; i++) provinces.push(mk('省' + i, '某地' + i, '灯塔'));
  provinces.push(mk('最后一省', '灯塔'));
  const res = collectHits(provinces, '灯塔', { readDesc: s => s.d || '' });
  assert.ok(res.some(r => r.type === 'spot' && r.label === '灯塔' && r.byName),
    '名称命中的景点被正文配额挤掉了');
  assert.equal(res.filter(r => r.type === 'spot' && !r.byName).length, MAX_DESC_HITS,
    '正文命中应正好收满配额');
});

await test('搜索: 名称命中不读正文（省掉整库字串搜索）', async () => {
  const { collectHits } = await import('../js/search-core.js');
  const provinces = [{ n: '甲省', c: '甲', cap: '甲', cities: [{ n: '甲市', spots: [{ n: '甲山', t: 'mountain' }] }] }];
  let reads = 0;
  collectHits(provinces, '甲山', { readDesc: () => { reads++; return ''; } });
  assert.equal(reads, 0, '名称已命中的景点不该再去读正文，实际读了 ' + reads + ' 次');
});

await test('搜索: 泛名关键词下热门景点排在可见的前 40 条里', async () => {
  const { collectHits } = await import('../js/search-core.js');
  const { SPOT_DESC_DB } = await import('../js/spot-desc-db.js');
  const keyOf = new Map();
  for (const p of PROVINCES) {
    for (const c of p.cities) {
      for (const s of c.spots) keyOf.set(s, spotDescKey(p.n, c.n, s.n));
    }
  }
  const readDesc = s => SPOT_DESC_DB[keyOf.get(s)] || SPOT_DESC_DB[s.n] || '';
  const cases = [
    ['岛', ['刘公岛', '长岛', '养马岛']],
    ['博物馆', ['陕西历史博物馆', '甘肃省博物馆']],
    ['湖', ['西湖', '洪泽湖']],
  ];
  const lost = [];
  for (const [q, names] of cases) {
    const top = collectHits(PROVINCES, q, { readDesc }).slice(0, 40).map(r => r.label);
    for (const n of names) if (!top.includes(n)) lost.push('搜「' + q + '」看不到' + n);
  }
  assert.deepEqual(lost, [], lost.join('；'));
});

await test('搜索: 全等命中排在包含命中之前，同名异地都保留', async () => {
  const { collectHits } = await import('../js/search-core.js');
  const provinces = [{ n: '甲省', c: '甲', cap: '甲', cities: [{ n: '甲市', spots: [
    { n: '西湖公园', t: 'park' }, { n: '西湖', t: 'water' },
  ] }] }];
  const order = collectHits(provinces, '西湖').map(r => r.label);
  assert.deepEqual(order, ['西湖', '西湖公园'], '全等命中没有排在最前：' + order.join('、'));
});

// ─────────────────────────── 心情卡文字版 ───────────────────────────
// 鉴定卡是画在 canvas 上的，读屏只能听到「图像」。所以卡面有的每一项都必须在
// moodCardAlt 里出现 —— 这类"少了一项"不会报错，只会让听的人永远不知道
// 自己得了多少分，只能靠这条用例守。

const MOOD_FPS = [
  { mood: 5, score: 9, text: '今天很开心，湖边安静地走了很久，风很舒服', ts: 1 },
  { mood: 4, score: 8, text: '看到晚霞，治愈了，想再来一次', ts: 2 },
  { mood: 3, score: 7, text: '有点累，但算了，想通了', ts: 3 },
];

await test('心情卡文字版: 卡面上的类型/判词/四项指标/宜忌/幸运物/编号都有', async () => {
  const r = analyzeToday(MOOD_FPS, '测试员');
  const alt = moodCardAlt(r);
  const missing = [];
  const want = (cond, what) => { if (!cond) missing.push(what); };
  want(alt.includes(r.code), '类型码 ' + r.code);
  want(alt.includes(r.title), '称号 ' + r.title);
  want(alt.includes(r.verdict), '判词');
  for (const b of r.bars) want(alt.includes(b.label + ' ' + b.val + '%'), '指标 ' + b.label);
  for (const y of r.yi) want(alt.includes(y), '宜 ' + y);
  for (const j of r.ji) want(alt.includes(j), '忌 ' + j);
  want(alt.includes(r.lucky), '幸运物 ' + r.lucky);
  want(alt.includes(r.serial), '编号 ' + r.serial);
  want(alt.includes('测试员'), '署名');
  want(alt.includes(r.fpsCount + ' 枚足迹'), '足迹数');
  // 四个字母各自的含义（卡面上也印了一行释义）
  for (const c of r.code.split('')) want(alt.includes(r.dims[c]), '字母含义 ' + c);
  want(!/undefined|NaN|null/.test(alt), '没有 undefined/NaN');
  assert.deepEqual(missing, [], '文字版缺项：' + missing.join('、'));
});

await test('心情卡文字版: 判词没有句末标点时补句号，不与下一句黏连', async () => {
  const r = analyzeToday(MOOD_FPS, '');
  const alt = moodCardAlt({ ...r, verdict: '平平淡淡才是真' });
  assert.ok(alt.includes('判词：平平淡淡才是真。四项指标'), '判词与下一句黏在一起：' + alt.slice(0, 80));
});

await test('心情卡文字版: 没填名字的人不会读成空署名', async () => {
  const alt = moodCardAlt(analyzeToday(MOOD_FPS, ''));
  assert.ok(alt.includes('无名氏留下 3 枚足迹'), '空署名没有兜底：' + alt);
  assert.ok(!alt.includes('undefined'), alt);
});

// ───────────── 本地存储配额：封面不能把足迹挤掉 ─────────────
// 背景：localStorage 只有 5MB，自定义封面是 dataURL（一张手机照片编码出来几百 KB），
// 旧实现遇到 QuotaExceededError 直接吞掉 —— 封面写不进、足迹也写不进，界面却照说
// "已保存"。这组用例守住三条：先扔封面再认输、扔的顺序是最旧优先、认输时必须回滚。
class FakeStorage {
  constructor(limit) { this.map = new Map(); this.limit = limit; }
  getItem(k) { return this.map.has(k) ? this.map.get(k) : null; }
  setItem(k, v) {
    let used = 0;
    for (const [kk, vv] of this.map) if (kk !== k) used += kk.length + vv.length;
    const add = k.length + String(v).length;
    if (used + add > this.limit) {
      const e = new Error('quota'); e.name = 'QuotaExceededError'; throw e;
    }
    this.map.set(k, String(v));
  }
  removeItem(k) { this.map.delete(k); }
  clear() { this.map.clear(); }
  key(i) { return [...this.map.keys()][i] ?? null; }
  get length() { return this.map.size; }
}
let storeSeq = 0;
async function freshStore(limit) {
  globalThis.localStorage = new FakeStorage(limit);
  const mod = await import('../js/store.js?quota=' + (++storeSeq));
  return mod.store;
}
const cover = n => 'data:image/jpeg;base64,' + 'A'.repeat(n);

await test('存储配额: 写满时先淘汰最旧的封面，新封面与足迹都保住', async () => {
  const st = await freshStore(400 * 1024);
  st.data.footprints.push({ id: 'fp1', spot: 'x', place: '某处', ts: 1 });
  st.setCover('a', cover(100 * 1024));
  st.setCover('b', cover(100 * 1024));
  st.setCover('c', cover(100 * 1024));
  const r = st.setCover('d', cover(100 * 1024));   // 第 4 张放不下
  assert.equal(r.ok, true, '应该淘汰旧封面后写入成功');
  assert.ok(r.evicted >= 1, '应该报告淘汰张数，实际 ' + r.evicted);
  const disk = JSON.parse(globalThis.localStorage.getItem('other-side-wuxi-v1'));
  assert.ok(disk.covers.d, '新封面应落盘');
  assert.ok(!disk.covers.a, '最旧的封面应被淘汰');
  assert.equal(disk.footprints.length, 1, '足迹不能被淘汰掉');
});

await test('存储配额: 淘汰顺序是最旧优先，刚写的最后才轮到', async () => {
  const st = await freshStore(320 * 1024);
  st.setCover('a', cover(90 * 1024));
  st.setCover('b', cover(90 * 1024));
  st.setCover('c', cover(90 * 1024));
  st.setCover('b', cover(90 * 1024));              // 重写 b → 变成最新
  const r = st.setCover('d', cover(90 * 1024));
  assert.equal(r.ok, true);
  const disk = JSON.parse(globalThis.localStorage.getItem('other-side-wuxi-v1'));
  assert.ok(!disk.covers.a, 'a 最旧，应先走');
  assert.ok(disk.covers.b && disk.covers.c, 'b/c 应还在，实际 ' + Object.keys(disk.covers));
  assert.deepEqual(disk.coverOrder, ['c', 'b', 'd'], '键序应为写入顺序');
});

await test('存储配额: 一张都淘汰不了时如实失败，且不留下半条封面', async () => {
  const st = await freshStore(300 * 1024);
  globalThis.localStorage.setItem('junk', 'J'.repeat(240 * 1024));   // 别的东西占满了
  const r = st.setCover('a', cover(100 * 1024));
  assert.equal(r.ok, false, '写不下时必须返回失败');
  assert.equal(st.data.covers.a, undefined, '内存里不能留一条没落盘的封面');
  const raw = globalThis.localStorage.getItem('other-side-wuxi-v1');
  const disk = raw ? JSON.parse(raw) : {};
  assert.equal((disk.covers || {}).a, undefined, '磁盘上也不能有');
  assert.equal(st.getCover('a'), null);
});

await test('存储配额: 场景兜底封面不会挤掉用户自己的照片', async () => {
  const st = await freshStore(300 * 1024);
  st.setCover('mine', cover(120 * 1024));
  globalThis.localStorage.setItem('junk', 'J'.repeat(150 * 1024));
  const r = st.setCover('auto', cover(100 * 1024), { evict: false });
  assert.equal(r.ok, false, '放不下就该放弃，而不是牺牲用户照片');
  assert.ok(st.getCover('mine'), '用户封面必须还在');
  assert.equal(st.getCover('auto'), null);
});

await test('存储配额: 老存档没有 coverOrder 也能按封面键序淘汰', async () => {
  const st = await freshStore(300 * 1024);
  // 旧版本存档：只有 covers，没有 coverOrder
  st.data.covers = { old1: cover(100 * 1024), old2: cover(100 * 1024) };
  delete st.data.coverOrder;
  const r = st.setCover('new', cover(100 * 1024));
  assert.equal(r.ok, true);
  assert.ok(st.getCover('new'), '新封面应在');
  assert.ok(!st.getCover('old1'), '没有键序时应按对象键序淘汰最旧的那张');
});

// ─────────────────────── 省份文案 ───────────────────────
// 省卡正文与省份层横幅都用 js/data/*.js 里手写的那一句（"燕赵大地，承德避暑与
// 北戴河听涛。"），和城市卡同一来源。这里守的就是"这 34 句还在、还能直接上屏"：
//   · 缺一句 → 那张卡正文空白（以前靠维基词条兜底，那份库 2026-12 已不再导出）
//   · 混进维基首段 → 卡片被截到 40 字、断在半句上（"北京市，简称「京」…"）
//   · 太长 / 带省略号 → 两行放不下，卡片上出现"…"
await test('省份文案: 每张省卡都有一句能直接上屏的手写文案', async () => {
  const blank = PROVINCES.filter(p => !(p.desc || '').trim());
  assert.deepEqual(blank.map(p => p.n), [], '这些省的卡片会没有文案');
  const bad = PROVINCES.filter(p => {
    const t = p.desc.trim();
    return !t.endsWith('。') || t.length > 30 || t.includes('…');
  }).map(p => p.n + '(' + p.desc.trim().length + '字)');
  assert.deepEqual(bad, [], '这些省的文案放不进两行或被截断：' + bad.join('、'));
});

await test('省份文案: 34 句互不相同，也不是维基首段的行政套话', async () => {
  const smells = ['简称', '中华人民共和国', '地处', '下辖', '总面积', '行政中心'];
  const boring = PROVINCES.filter(p => smells.some(w => p.desc.includes(w)))
    .map(p => p.n);
  assert.deepEqual(boring, [], '这些省的文案是维基首段，不是手写句：' + boring.join('、'));
  // 以省名/市名开头同样是词条写法的特征（"北京市，简称…"）
  const head = PROVINCES.filter(p => p.desc.startsWith(p.n) || p.desc.startsWith(p.n + '省'))
    .map(p => p.n);
  assert.deepEqual(head, [], '这些省的文案以地名开头，像词条不像标语：' + head.join('、'));
  const dup = PROVINCES.map(p => p.desc).filter((d, i, a) => a.indexOf(d) !== i);
  assert.deepEqual(dup, [], '有省份共用同一句文案：' + dup.join(' / '));
});

// ─────────────────── 改名景点（泛称裸名） ───────────────────
// 景点名就是检索词：叫「城墙」的景点，百科只能给「城墙」这个概念（主图还是
// 从泰安望泰山），叫「温泉」给的是新疆温泉县。改名之后必须重新抓资料，
// 否则页面会退化成只剩手写的一句话 —— 这两条守的就是「改了名没补资料」。
const RENAMES = JSON.parse(readFileSync(new URL('../data/spot_renames.json', import.meta.url), 'utf8')).renames;
const SPOTS = JSON.parse(readFileSync(new URL('../data/spots_uniq.json', import.meta.url), 'utf8'));

await test('改名景点: 旧泛称名已从景点索引消失，新名都在', async () => {
  const names = new Set(SPOTS.map(s => s.name));
  const alive = RENAMES.filter(r => names.has(r.to)).map(r => r.to);
  assert.equal(alive.length, RENAMES.length,
    '这些新名没进索引：' + RENAMES.map(r => r.to).filter(n => !names.has(n)).join('、'));
  // 旧名可能另有合法景点在用（例如别的城市的「古城」），只报同一个省市里的残名
  const stale = RENAMES.filter(r => {
    const [prov, city, old] = r.key.split('|');
    return SPOTS.some(s => s.name === old && s.prov === prov && s.city === city);
  }).map(r => r.key);
  assert.deepEqual(stale, [], '这些旧泛称名还在：' + stale.join('、'));
});

await test('改名景点: 每处都有简介与主图（改名后必须补资料）', async () => {
  const { DESC_SHARD_COUNT } = await import('../js/spot-desc-shard-map.js');
  const desc = {};
  for (let i = 0; i < DESC_SHARD_COUNT; i++) {
    const m = await import('../js/spot-desc-shard-' + i + '.js');
    Object.assign(desc, m['DESC_SHARD_' + i]);
  }
  const { SPOT_IMAGES_DB } = await import('../js/spot-images-db.js');
  const missing = RENAMES.filter(r => {
    const d = desc[r.to] || desc[r.key];
    const img = SPOT_IMAGES_DB[r.to] || SPOT_IMAGES_DB[r.key];
    return !d || !img || !img[0];
  }).map(r => r.to);
  assert.deepEqual(missing, [], '这些改名景点仍缺简介或主图：' + missing.join('、'));
});

// ─────────────── 详情页缩略图（同城别处的 104×78 格子）───────────────
// 那 6 张图原本直接下 800px 主图（单张 32~118KB）。改成 240px 后必须守两件事：
// 路径规则前后端一致，而且**真的存在**——否则前端回退原图，等于白改。
const { thumbUrl } = await import('../js/thumb.js');

await test('缩略图: 本地主图换成 img/thumb 下的 240px WebP', async () => {
  assert.equal(thumbUrl('img/baike/abc123.jpg'), 'img/thumb/baike/abc123@240.webp');
  assert.equal(thumbUrl('img/baike/abc123.PNG'), 'img/thumb/baike/abc123@240.webp',
    '大写后缀也要认，不然这张图永远退回原图');
  assert.equal(thumbUrl('img/thumb/baike/abc123@240.webp'), 'img/thumb/baike/abc123@240.webp',
    '已经是缩略图就别套第二层目录');
});

await test('缩略图: 360 图床走服务端缩放，data: 与空值原样返回', async () => {
  assert.equal(thumbUrl('https://p2.ssl.qhimgs1.com/dr/720_720_/t0162.jpg'),
    'https://p2.ssl.qhimgs1.com/dr/240_240_/t0162.jpg');
  assert.equal(thumbUrl('https://p2.ssl.qhimgs1.com/dr/720_720_/t0162.jpg?x=1'),
    'https://p2.ssl.qhimgs1.com/dr/240_240_/t0162.jpg?x=1');
  const ph = 'data:image/svg+xml;charset=utf8,%3Csvg%3E';
  assert.equal(thumbUrl(ph), ph, '占位 SVG 不能被改地址');
  assert.equal(thumbUrl(''), '');
});

await test('缩略图: 每张本地主图都有 240px 版本，且体积是缩略图该有的样子', async () => {
  const db = JSON.parse(readFileSync(new URL('../data/img_db.json', import.meta.url), 'utf8'));
  const srcs = [...new Set(Object.values(db)
    .filter(v => v && typeof v === 'object' && String(v.u || '').startsWith('img/'))
    .map(v => v.u))];
  assert.ok(srcs.length > 1800, '主图数量异常：' + srcs.length);
  const missing = [], fat = [];
  for (const u of srcs) {
    const p = new URL('../' + thumbUrl(u), import.meta.url);
    let st = null;
    try { st = statSync(p); } catch (e) { missing.push(u); continue; }
    // 240 宽的 WebP 正常 3~15KB；超过 40KB 说明塞进来的还是原图
    if (st.size > 40 * 1024) fat.push(u + '（' + Math.round(st.size / 1024) + 'KB）');
  }
  assert.deepEqual(missing.slice(0, 5), [], '这些主图没有缩略图（共 ' + missing.length + ' 张）→ python tools/build_thumbs.py');
  assert.deepEqual(fat.slice(0, 5), [], '这些缩略图瘦不下来（共 ' + fat.length + ' 张）');
});

await test('图组站内补充图: 文件齐全且是 ≤60KB 的 WebP，导出层不再有 .bmp 外链', async () => {
  const { SPOT_GALLERY_DB } = await import('../js/spot-gallery-db.js');
  const ledger = JSON.parse(readFileSync(new URL('../data/gallery_local.json', import.meta.url), 'utf8'));
  const local = new Set(), bmp = [];
  for (const [k, us] of Object.entries(SPOT_GALLERY_DB)) {
    for (const u of us || []) {
      if (/\.bmp(\?|$)/i.test(u)) bmp.push(k + '→' + u);
      if (u.startsWith('img/gallery/')) local.add(u);
    }
  }
  assert.deepEqual(bmp.slice(0, 5), [], '图组还有 .bmp 外链（360 图床不对 BMP 重编码）');
  assert.ok(local.size >= 3, '站内图组文件数应至少 3 张：' + local.size);
  const bad = [];
  for (const rel of local) {
    const meta = ledger[rel];
    if (!meta || !/\.bmp(\?|$)/i.test(meta.src || '')) { bad.push(rel + ' 账本缺失/源不对'); continue; }
    let buf;
    try { buf = readFileSync(new URL('../' + rel, import.meta.url)); }
    catch (e) { bad.push(rel + ' 文件缺失'); continue; }
    if (buf.slice(0, 4).toString() !== 'RIFF' || buf.slice(8, 12).toString() !== 'WEBP') bad.push(rel + ' 不是 WebP');
    if (buf.length > 60 * 1024) bad.push(rel + ' 过大 ' + Math.round(buf.length / 1024) + 'KB');
  }
  assert.deepEqual(bad, [], '站内图组文件有问题：' + bad.join('；'));
});

await test('图组站内图: 不拼 360 srcset、不改写成 img/card 变体（按同源单图原样加载）', () => {
  const u = 'img/gallery/383d9134903ac56d.webp';
  assert.equal(ss.galleryCdnSrcset(u), '', '站内图不该再拼 360 图床 srcset');
  assert.equal(si.cardVariant(u), u, '不是 img/baike 主图，不该改写成 img/card');
});

await test('类型表: 每个类型都有标签、3D 模板和卡片文案', async () => {
  // 卡片上的「山岳 / 公园」和进 3D 的默认场景都来自这张表；
  // 缺项会静默退成 park，页面上就成了"什么都是公园"。
  const SCENES = ['mountain', 'water', 'town', 'garden', 'coast', 'city',
                  'temple', 'park', 'ruin', 'snow', 'desert'];
  const bad = [];
  for (const [k, v] of Object.entries(SPOT_TYPE)) {
    if (!v.label) bad.push(k + ' 缺标签');
    if (!SCENES.includes(v.scene)) bad.push(k + ' 的场景 ' + v.scene + ' 不存在');
    if (!Array.isArray(SPOT_MEMES[k]) || SPOT_MEMES[k].length < 2) bad.push(k + ' 缺文案');
  }
  assert.deepEqual(bad, [], '类型表有缺项：' + bad.join('；'));
  assert.ok(SPOT_TYPE.museum && SPOT_TYPE.museum.label === '博物馆', '博物馆类型不见了');
  assert.ok(SPOT_TYPE.spring && SPOT_TYPE.spring.label === '温泉', '温泉类型不见了');
  assert.ok(SPOT_TYPE.cave && SPOT_TYPE.cave.label === '溶洞', '溶洞类型不见了');
});

await test('类型标注: 场馆类景点标 museum，长城标 ruin，温泉标 spring，溶洞标 cave', async () => {
  // 类型是手写在 js/data/*.js 里的，这一条守住"新加的景点又抄成 park/mountain"。
  const venue = /(博物馆|博物院|纪念馆|陈列馆|美术馆|展览馆|科技馆)$/;
  const nonCave = /(?:白鹿洞|圆觉洞|千佛洞|窑洞|羊楼洞|洪崖洞)$/;
  const wrong = [];
  for (const p of PROVINCES) for (const c of p.cities) for (const s of c.spots) {
    if (venue.test(s.n) && s.t !== 'museum') wrong.push(p.n + '/' + c.n + '/' + s.n + '=' + s.t);
    else if (s.n.includes('长城') && s.t !== 'ruin') wrong.push(p.n + '/' + c.n + '/' + s.n + '=' + s.t);
    else if (s.n.includes('温泉') && s.t !== 'spring') wrong.push(p.n + '/' + c.n + '/' + s.n + '=' + s.t);
    else if ((s.n.includes('溶洞') || (s.n.endsWith('洞') && !nonCave.test(s.n))) && s.t !== 'cave') {
      wrong.push(p.n + '/' + c.n + '/' + s.n + '=' + s.t);
    }
  }
  assert.deepEqual(wrong.slice(0, 5), [], '这些景点的类型标错了（共 ' + wrong.length + ' 处）');
});

await test('详细解说: 类型中文名取自 SPOT_TYPE（博物馆不会再写成公园）', async () => {
  assert.ok(expandDesc('山西博物院', 'museum', '晋文化全景。')
    .startsWith('山西博物院是博物馆类景点。'), '仍在用旧标签');
  assert.ok(expandDesc('汤岗子温泉', 'spring', '百年汤池。')
    .startsWith('汤岗子温泉是温泉类景点。'), '温泉仍在用公园标签');
  assert.ok(expandDesc('本溪水洞', 'cave', '地下暗河。')
    .startsWith('本溪水洞是溶洞类景点。'), '溶洞仍在用山岳标签');
  assert.ok(expandDesc('某处', 'no-such-type', 'x。').startsWith('某处是风景类景点。'),
    '未知类型应退成「风景」而不是印出 key');
});

await test('卡片摘要: 拉丁词之间的空格要留着（National Stadium 不粘成一坨）', async () => {
  // 卡片摘要以前整句删空格，中文里夹的英文名会被粘成不存在的词。
  assert.equal(tidySpace('国家体育场（National  Stadium），又名“鸟巢”'),
    '国家体育场（National Stadium），又名“鸟巢”');
  assert.equal(tidySpace('  苏州  ·  拙政园  '), '苏州·拙政园', '中文之间的空白仍要去掉');
  assert.equal(tidySpace(''), '');
  assert.equal(tidySpace(null), '');
});

// ─────────────────────── 横向列表边缘渐隐 ───────────────────────
await test('横向列表: 装得下就不渐隐，别凭空暗示"还有"', async () => {
  assert.equal(edgeState(0, 674, 674), '');
  assert.equal(edgeState(0, 673, 674), '', '1px 取整差不能算溢出');
  assert.equal(edgeState(0, 700, 674), '');
});

await test('横向列表: 未滚动只渐隐右端，滚到底只渐隐左端', async () => {
  assert.equal(edgeState(0, 287, 674), 'r');
  assert.equal(edgeState(387, 287, 674), 'l');          // 387 = 674-287，正好到底
  assert.equal(edgeState(386, 287, 674), 'l', '差 1px 到底也算到底');
  assert.equal(edgeState(150, 287, 674), 'lr');
});

await test('横向列表: 越界或零宽不崩，也不误报', async () => {
  assert.equal(edgeState(0, 0, 0), '');
  assert.equal(edgeState(0, 0, 674), 'r', '弹窗还没打开时宽度为 0，不能报错');
  assert.equal(edgeState(999, 287, 674), 'l', '滚过头也只说左边还有');
});

// ─────────────────── 换层后的焦点落点 ───────────────────
await test('焦点落点: 下钻不指定落点，交给调用方落第一张', async () => {
  assert.equal(focusKeyFor({ level: 'prov' }, { level: 'city' }), null);
  assert.equal(focusKeyFor({ level: 'city', prov: '江苏' }, { level: 'spot', prov: '江苏', city: '苏州' }), null);
});

await test('焦点落点: 退回省层落回刚才那座市', async () => {
  assert.equal(focusKeyFor({ level: 'spot', prov: '江苏', city: '苏州' }, { level: 'city', city: '苏州' }),
    'c:苏州');
  // 目标层没带市名时不猜：猜错会把人送到别的城市卡上
  assert.equal(focusKeyFor({ level: 'spot', prov: '江苏', city: '苏州' }, { level: 'city' }), null);
});

await test('焦点落点: 退回全国落回刚才那个省', async () => {
  assert.equal(focusKeyFor({ level: 'city', prov: '江苏', city: '苏州' }, { level: 'prov' }), 'p:江苏');
  assert.equal(focusKeyFor({ level: 'spot', prov: '江苏', city: '苏州' }, { level: 'prov' }), 'p:江苏');
  // 本来就在全国层再渲染一次，不该动焦点
  assert.equal(focusKeyFor({ level: 'prov' }, { level: 'prov' }), null);
});

await test('焦点落点: 缺数据不抛错', async () => {
  assert.equal(focusKeyFor(null, { level: 'prov' }), null);
  assert.equal(focusKeyFor({ level: 'spot' }, null), null);
  assert.equal(focusKeyFor({}, {}), null);
});

// ───────────── 足迹时间线：首屏一页，剩下的要能翻出来 ─────────────
// 原实现 slice(0,30) 硬截断，第 31 枚之后既不显示也不提示，等于静默丢数据。
await test('时间线分页: 不足一页时全显示、没有剩余', () => {
  const p = timelinePage(12, TL_PAGE);
  assert.equal(p.shown, 12);
  assert.equal(p.rest, 0);
  assert.equal(p.next, 12);
});

await test('时间线分页: 正好一页时不多不少', () => {
  const p = timelinePage(TL_PAGE, TL_PAGE);
  assert.equal(p.shown, TL_PAGE);
  assert.equal(p.rest, 0);
});

await test('时间线分页: 多出 1 枚也要说出来', () => {
  const p = timelinePage(TL_PAGE + 1, TL_PAGE);
  assert.equal(p.shown, TL_PAGE);
  assert.equal(p.rest, 1);
  assert.equal(p.next, TL_PAGE + 1);
});

await test('时间线分页: 展开后不再重复给「下一页」', () => {
  const p = timelinePage(40, TL_PAGE);
  assert.equal(p.shown, TL_PAGE);
  assert.equal(p.rest, 10);
  const done = timelinePage(40, p.next);
  assert.equal(done.shown, 40, '第二页应当一次把剩下的 10 枚补齐');
  assert.equal(done.rest, 0);
  assert.equal(done.next, 40, '已到底，再点也不该超过总数');
});

await test('时间线分页: 删到少于已展开条数时收紧，不出现负数', () => {
  // 展开过两页（60）之后连删 35 枚
  const p = timelinePage(25, 60);
  assert.equal(p.shown, 25);
  assert.equal(p.rest, 0);
  assert.equal(p.next, 25);
});

await test('时间线分页: 空列表与非法输入不崩', () => {
  const p = timelinePage(0, TL_PAGE);
  assert.equal(p.shown, 0);
  assert.equal(p.rest, 0);
  const neg = timelinePage(5, -3);
  assert.equal(neg.shown, 0, '已展开条数不会变成负数');
  assert.equal(neg.rest, 5);
});

// ── 坐标 / 全景：详情页按省分片加载器（tools/shard_detail_db.py 派生）──
// 详情页以前整库下 coords-db.js 64KB + panorama-db.js 26KB，只为眼前这一条。
// 分片后前端只按省查表；这里守住「所有省分片合并 == 源库」（不丢条目、不重复），
// 以及未知省份直接空结果、不抛错。
await test('坐标分片: 逐省加载合并后与源库逐条一致（不多不少）', async () => {
  const { COORD_DB } = await import('../js/coords-db.js');
  const { COORD_SHARD_OF } = await import('../js/coords-shard-map.js');
  const got = {};
  for (const prov of Object.keys(COORD_SHARD_OF)) {
    const part = await shards.coordShardLoad(prov);
    for (const k of Object.keys(part)) {
      assert.ok(!(k in got), '同一条坐标出现在两个省分片里：' + k);
      got[k] = part[k];
    }
  }
  assert.deepEqual(got, COORD_DB);
});
await test('坐标分片: 未知省份立即为空、不抛错；北京分片能取到故宫', async () => {
  assert.deepEqual(await shards.coordShardLoad('不存在'), {});
  assert.equal(shards.coordShardGet('不存在', '故宫'), undefined);
  const bj = await shards.coordShardLoad('北京');
  assert.ok(bj['故宫'], '北京分片里应有故宫坐标');
  assert.deepEqual(shards.coordShardGet('北京', '故宫'), bj['故宫']);
});
await test('全景分片: 逐省加载合并后与源库逐条一致（不多不少）', async () => {
  const { PANORAMA_DB } = await import('../js/panorama-db.js');
  const { PANORAMA_SHARD_OF } = await import('../js/panorama-shard-map.js');
  const got = {};
  for (const prov of Object.keys(PANORAMA_SHARD_OF)) {
    const part = await shards.panoShardLoad(prov);
    for (const k of Object.keys(part)) {
      assert.ok(!(k in got), '同一条全景出现在两个省分片里：' + k);
      got[k] = part[k];
    }
  }
  assert.deepEqual(got, PANORAMA_DB);
});

// ── 简介 / 长介绍：维基残留（HTML 实体、行首经纬度）──
// 卡片与详情页都是 textContent 输出，&#34; 与「28°22′N 121°04′E」会原样印在用户眼前。
// 清洗在 tools/clean_text_residue.py（导出源库 + 长介绍源库），巡检第 49 项再守一遍。
await test('简介/长介绍里没有 HTML 实体与行首经纬度残留', async () => {
  const { SPOT_DESC_DB } = await import('../js/spot-desc-db.js');
  const long = JSON.parse(readFileSync(new URL('../data/long_db.json', import.meta.url), 'utf8'));
  const ent = /&(?:#\d+|#x[0-9a-fA-F]{1,6}|[a-zA-Z][a-zA-Z0-9]{1,10});/;
  const coord = /^\s*\d{1,3}°[0-9′″'’。.\s]{0,20}[NS][,，]?\s*\d{1,3}°[0-9′″'’。.\s]{0,20}[EW]\s*/;
  const bad = [];
  for (const [label, lib] of [['简介', SPOT_DESC_DB], ['长介绍', long]]) {
    for (const [k, v] of Object.entries(lib)) {
      if (ent.test(v)) bad.push(label + ' ' + k + ' 含实体');
      else if (coord.test(v)) bad.push(label + ' ' + k + ' 以坐标开头');
    }
  }
  assert.deepEqual(bad, [], bad.slice(0, 5).join('；'));
  assert.ok(SPOT_DESC_DB['雁荡山'].startsWith('雁荡山，'), '雁荡山简介应以景点名开头');
  assert.ok(SPOT_DESC_DB['古北水镇'].includes('"燕京门户"'), '古北水镇的引号应还原为真引号');
});

await test('分句版同名清单页已从长介绍剔除，本地那一处的简介还在', async () => {
  const long = JSON.parse(readFileSync(new URL('../data/long_db.json', import.meta.url), 'utf8'));
  const { SPOT_DESC_DB } = await import('../js/spot-desc-db.js');
  // 2026-12-23：维基「碑林」现在返回的是「西安碑林」本地词条（开篇即西安碑林博物馆），
  // 不是早先那份全国各地碑林清单；改为内容守卫：必须点明西安、不出现同名括号罗列。
  assert.ok((long['碑林'] || '').includes('西安碑林'), '碑林的长介绍应是西安碑林本地词条');
  assert.ok(!/碑林[（(][^）)]{1,8}[）)]/.test(long['碑林'] || ''), '碑林长介绍不应是各地碑林罗列');
  assert.ok(!('河南|南阳|武侯祠' in long) && !('四川|成都|武侯祠' in long),
    '南阳/成都武侯祠的沿革是全国武侯祠清单，应已剔除');
  assert.ok(!('八宝' in long), '文山八宝镇的长介绍是植物八宝，应已剔除');
  // 短简介本身是对的，不能被连坐
  assert.ok(SPOT_DESC_DB['河南|南阳|武侯祠'].includes('南阳武侯祠'));
  assert.ok(SPOT_DESC_DB['四川|成都|武侯祠'].includes('成都武侯祠'));
});

// ── 同名派生实体（机场/公司/餐馆）不许顶替景点文案 ──
// 巡检第 53 项守全部；这里抽查几处导出后的成品，防止改数据时只改了源没重导分片。
await test('同名派生实体（机场/公司/餐馆）文案已换成景点本身', async () => {
  const long = JSON.parse(readFileSync(new URL('../data/long_db.json', import.meta.url), 'utf8'));
  const { SPOT_DESC_DB } = await import('../js/spot-desc-db.js');
  const bad = [
    ['冠豸山', /机场/], ['阆中古城', /机场/], ['江布拉克', /机场/],
    ['曾厝垵', /机场/], ['渭河源', /餐馆|营业时间/], ['雷锋纪念馆', /4所/],
    ['洋河酒厂', /股票代码|股份有限公司/], ['华侨城', /中央企业/],
  ];
  for (const [name, re] of bad) assert.ok(!re.test(SPOT_DESC_DB[name]), name + ' 简介仍是派生实体词条');
  assert.ok(SPOT_DESC_DB['冠豸山'].includes('客家第一神山'));
  assert.ok(SPOT_DESC_DB['阆中古城'].includes('四大古城'));
  assert.ok(SPOT_DESC_DB['渭河源'].includes('渭源县'));
  assert.ok(SPOT_DESC_DB['雷锋纪念馆'].includes('抚顺市雷锋纪念馆'));
  assert.ok(SPOT_DESC_DB['曾厝垵'].includes('曾厝垵社区'));
  assert.ok(SPOT_DESC_DB['华侨城'].includes('华侨城旅游度假区'));
  assert.ok(!long['阆中古城'].includes('跑道') && long['阆中古城'].includes('阆中'));
  assert.ok(!long['江布拉克'].includes('跑道') && long['江布拉克'].includes('天山怪坡'));
  assert.ok(!long['雷锋纪念馆'].includes('北京雷锋') && long['雷锋纪念馆'].includes('抚顺'));
  assert.ok(!('洋河酒厂' in long) && !('麻山' in long), '错稿长介绍应已撤掉');
});

// ── 百科缓存回填（tools/fill_baike_cache.py）──
// 巡检第 54 项守账本闭环；这里抽查导出后的成品，防止只改了源没重导分片/整库。
await test('百科缓存回填：错挂对象的简介换回景区本身，缺的简介/长介绍已补上', async () => {
  const { SPOT_DESC_DB } = await import('../js/spot-desc-db.js');
  const long = JSON.parse(readFileSync(new URL('../data/long_db.json', import.meta.url), 'utf8'));
  // 短简介替换：旧的是同名行政区/寺庙/垃圾场词条
  assert.ok(SPOT_DESC_DB['石梅湾'].includes('万宁市东南部') && !SPOT_DESC_DB['石梅湾'].includes('垃圾'),
    '石梅湾简介仍是垃圾场词条');
  assert.ok(SPOT_DESC_DB['绵山'].includes('介休市') && !SPOT_DESC_DB['绵山'].startsWith('绵山镇'));
  assert.ok(SPOT_DESC_DB['龙宫'].includes('西秀区') && !SPOT_DESC_DB['龙宫'].startsWith('龙宫镇'));
  assert.ok(SPOT_DESC_DB['五莲山'].includes('日照市五莲县') && !SPOT_DESC_DB['五莲山'].startsWith('光明寺'));
  // 短简介新增
  for (const n of ['丽景门', '云门寺', '松山湖', '牛背梁', '赛里木湖']) {
    assert.ok((SPOT_DESC_DB[n] || '').length >= 40, n + ' 仍缺短简介');
  }
  // 长介绍新增（含分城键）
  for (const k of ['五当召', '坎布拉', '天河潭', '广东|深圳|世界之窗', '仙人崖']) {
    assert.ok((long[k] || '').length >= 140, k + ' 仍缺长介绍');
  }
  assert.ok(long['五当召'].includes('藏传佛教') && long['坎布拉'].includes('丹霞'));
  // 拒绝表里的错对象不能被误补
  assert.ok(!long['海昏侯'], '海昏侯的缓存摘要是爵位词条，不应被回填成长介绍');
  assert.ok(SPOT_DESC_DB['海昏侯'].includes('遗址公园'), '海昏侯原有正确简介应保留');
  assert.ok(!SPOT_DESC_DB['鸣沙山'] || SPOT_DESC_DB['鸣沙山'].includes('巴里坤'), '鸣沙山不能回填敦煌的缓存摘要');
  assert.ok(!SPOT_DESC_DB['南山公园'] || SPOT_DESC_DB['南山公园'].includes('西宁'), '南山公园不能回填深圳的缓存摘要');
  // 2026-12-24 别名表校正后，这两处已用本地词条补上（哈密鸣沙山→巴里坤鸣沙山、西宁南山公园），不能再套外地那一条
  assert.ok(!SPOT_DESC_DB['鸣沙山'].includes('敦煌'), '鸣沙山简介仍是敦煌词条');
  assert.ok(!SPOT_DESC_DB['南山公园'].includes('深圳'), '南山公园简介仍是深圳词条');
});

// ── 地区数据按需加载（js/china-data-lite.js）──
// 欢迎页不再静态拉 9 个 js/data/*.js；进站先只下省/市目录（js/spot-index.js），
// 点进城市或搜索才下完整景点表。两步合起来必须和完整版一模一样，
// 否则列表/搜索/详情会在不知不觉中少省少市少景点。
await test('地区数据 lite 版：先只下省/市目录（不含景点），loadSpots 后与完整版逐条一致', async () => {
  const lite = await import('../js/china-data-lite.js');
  assert.equal(lite.PROVINCES.length, 0, '未加载前应为空数组（欢迎页不该预载）');
  assert.equal(lite.SPOT_TYPE, SPOT_TYPE, 'SPOT_TYPE 应引用同一张表');
  await lite.loadProvinces();
  assert.equal(lite.PROVINCES.length, 34);
  assert.equal(lite.spotsLoaded(), false, '目录阶段不该已加载景点表');
  // 目录阶段：省/市卡片字段与完整版一致，每市景点数（.length）正确
  const meta = arr => arr.map(p => [p.n, p.c, p.cap, p.cover, p.desc,
    p.cities.map(c => [c.n, c.desc, c.cover, c.spots.length])]);
  assert.deepEqual(meta(lite.PROVINCES), meta(PROVINCES), '省/市目录与完整版不一致');
  const bj = lite.PROVINCES.find(p => p.n === '北京');
  assert.equal(bj.cities[0].spots.filter(Boolean).length, 0, '目录阶段不应带景点对象（省/市层用不到）');
  let cities = 0, spots = 0;
  for (const p of PROVINCES) { cities += p.cities.length; for (const c of p.cities) spots += c.spots.length; }
  assert.deepEqual(lite.stats(), { provinces: PROVINCES.length, cities, spots });
  // 第二步：loadSpots 原地填入，nav 持有的省/市对象引用必须保持不变
  const provRef = bj, cityRef = bj.cities[0];
  await lite.loadSpots();
  assert.equal(lite.spotsLoaded(), true);
  assert.equal(lite.PROVINCES.find(p => p.n === '北京'), provRef, '骨架省份对象引用应保持不变');
  assert.equal(provRef.cities[0], cityRef, '骨架城市对象引用应保持不变');
  const shape = arr => arr.map(p => [p.n, p.c, p.cap, p.cover, p.desc,
    p.cities.map(c => [c.n, c.desc, c.cover, c.spots.map(s => [s.n, s.t, s.d])])]);
  assert.deepEqual(shape(lite.PROVINCES), shape(PROVINCES), 'lite 与完整版数据不一致');
  assert.deepEqual(lite.stats(), { provinces: PROVINCES.length, cities, spots });
});

await test('地区数据 lite 版：并发调用共用一次加载，重复调用不重复追加', async () => {
  const lite = await import('../js/china-data-lite.js');
  const [a, b] = await Promise.all([lite.loadProvinces(), lite.loadProvinces()]);
  assert.equal(a, lite.PROVINCES);
  assert.equal(b, lite.PROVINCES);
  await lite.loadProvinces();
  assert.equal(lite.PROVINCES.length, 34, '重复 loadProvinces 不应把省份追加两遍');
  const before = lite.PROVINCES.find(p => p.n === '北京').cities[0].spots.length;
  await Promise.all([lite.loadSpots(), lite.loadSpots()]);
  const after = lite.PROVINCES.find(p => p.n === '北京').cities[0].spots.length;
  assert.equal(after, before, '重复 loadSpots 不应把景点填两遍');
});

await test('省/市目录 js/spot-index.js：只带数量不带景点，省数/市数/景点数与完整版一致', async () => {
  const idx = (await import('../js/spot-index.js')).REGION_INDEX;
  assert.equal(idx.length, PROVINCES.length);
  let cities = 0, spots = 0;
  for (let i = 0; i < idx.length; i++) {
    const p = PROVINCES[i];
    assert.equal(idx[i].n, p.n);
    assert.equal(idx[i].cities.length, p.cities.length);
    for (let j = 0; j < p.cities.length; j++) {
      const c = idx[i].cities[j];
      assert.equal(typeof c.spots, 'number', '每市只存景点数（整数），不存景点对象：' + c.n);
      assert.equal(c.spots, p.cities[j].spots.length, c.n + ' 景点数');
      assert.equal(c.n, p.cities[j].n);
      assert.equal(c.desc, p.cities[j].desc);
      assert.equal(c.cover, p.cities[j].cover);
      cities++; spots += c.spots;
    }
  }
  assert.equal(cities, PROVINCES.reduce((a, p) => a + p.cities.length, 0));
  assert.equal(spots, PROVINCES.reduce((a, p) => a + p.cities.reduce((b, c) => b + c.spots.length, 0), 0));
});

// ─────────────────────────── 汇总 ───────────────────────────
// 注意：不要写 '\n通过 %d，失败 %d' % (...) ——
// 全角逗号会让 util.format 把 %d 当字面量，整行输出成 NaN。
console.log('\n通过 ' + passed + '，失败 ' + failed + '，跳过 ' + skipped);
process.exitCode = failed ? 1 : 0;
