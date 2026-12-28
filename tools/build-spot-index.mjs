#!/usr/bin/env node
// ═══ 构建景点 / 省市索引（供 Python 抓取管线 + 浏览器省市层使用）═══
// 用法：node tools/build-spot-index.mjs          重建全部产物
//       node tools/build-spot-index.mjs --check  只核对 js/spot-index.js 是否过期
// 产出：data/spots_uniq.json   [{name, city, prov, t}]      去重后的景点
//       data/regions_uniq.json [{key, name, alt, prov, city}] 省 / 市
//       js/spot-index.js      省/市目录（只有省、市两级的卡片字段 + 每市景点数，
//                             不含 1888 处景点本身）：浏览器省/市两级只下这 44KB，
//                             景点表等真的点进某座城市或搜索时再下（china-data-lite.js）
//
// 去重键是「市+名」而不是「名」：西湖在杭州和惠州各有一处，按名字去重会把
// 惠州那处整个丢掉，于是它永远拿不到自己的简介（只能继承杭州的）。
import { PROVINCES } from '../js/china-data.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const dataDir = path.join(root, 'data');
fs.mkdirSync(dataDir, { recursive: true });

const spots = [];
const seen = new Set();
const regions = [];
const index = [];

for (const p of PROVINCES) {
  regions.push({ key: 'p:' + p.n, name: p.n, alt: [p.n + '省', p.n + '市', p.n + '自治区'], level: 'prov' });
  const pi = {
    n: p.n, c: p.c, cap: p.cap, cover: p.cover, desc: p.desc,
    cities: [],
  };
  index.push(pi);
  for (const c of p.cities) {
    regions.push({ key: 'c:' + p.n + '|' + c.n, name: c.n, alt: [c.n + '市', p.n + c.n], level: 'city', prov: p.n, city: c.n });
    pi.cities.push({ n: c.n, cover: c.cover, desc: c.desc, spots: c.spots.length });
    for (const s of c.spots) {
      const k = c.n + '|' + s.n;
      if (seen.has(k)) continue;
      seen.add(k);
      spots.push({ name: s.n, city: c.n, prov: p.n, t: s.t });
    }
  }
}

// 生成的 js/spot-index.js：一行一个省，改数据后 diff 能直接看出是哪一省变了。
// 字段名与 js/data/*.js 保持一致（n/c/cap/cover/desc/cities），china-data-lite.js
// 直接按同名建骨架对象；city.spots 在这里是景点数（整数），不是数组。
const indexSrc = [
  '// ═══ 省/市目录（自动生成，勿手改）═══',
  '// 生成：node tools/build-spot-index.mjs（改了 js/data/*.js 必须重跑）',
  '// 只有省、市两级的卡片字段 + 每个市的景点数，不含景点本身：',
  '// 浏览器省/市两级只下这一份，景点表（js/data/*.js，183KB）等真的',
  '// 点进某座城市或开始搜索时再下（见 china-data-lite.js 的 loadSpots）。',
  'export const REGION_INDEX = [',
  index.map(e => JSON.stringify(e)).join(',\n'),
  '];',
  '',
].join('\n');
const indexPath = path.join(root, 'js', 'spot-index.js');

if (process.argv.includes('--check')) {
  const cur = fs.existsSync(indexPath) ? fs.readFileSync(indexPath, 'utf8') : '';
  if (cur.replace(/\r\n/g, '\n') !== indexSrc) {
    console.error('js/spot-index.js 与 js/data/*.js 不一致 → 跑 node tools/build-spot-index.mjs');
    process.exit(1);
  }
  console.log('js/spot-index.js 与 js/data/*.js 一致（' + index.length + ' 省 / '
    + index.reduce((a, p) => a + p.cities.length, 0) + ' 市）');
  process.exit(0);
}

fs.writeFileSync(path.join(dataDir, 'spots_uniq.json'), JSON.stringify(spots));
fs.writeFileSync(path.join(dataDir, 'regions_uniq.json'), JSON.stringify(regions));
fs.writeFileSync(indexPath, indexSrc);
const kb = (Buffer.byteLength(indexSrc) / 1024).toFixed(1);
console.log('景点', spots.length, '条；省/市', regions.length, '条 → data/；'
  + 'js/spot-index.js', index.length, '省 /',
  index.reduce((a, p) => a + p.cities.length, 0), '市', kb + 'KB');
