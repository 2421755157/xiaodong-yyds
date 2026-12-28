// ═══ 中国省→市→景点数据 · 浏览器入口（按层按需加载）═══
// 完整数据仍在 js/data/*.js（Node 工具与单测走 china-data.js，同步可用）。
// 浏览器分两步下，省/市两级不碰 1888 处景点本身：
//   1) loadProvinces()：只下 js/spot-index.js（省/市目录，43KB raw / 9KB gzip）——
//      省网格、城市网格只用它：卡片文案、封面渐变、省会、下辖数量全在里面。
//   2) loadSpots()：真的点进某座城市、或开始搜索时，才下 9 个 js/data/*.js
//      （183KB raw / 46KB gzip），把景点数组原地填进第 1 步建好的骨架对象里。
//      原地填很关键：nav.prov / nav.city 持有的引用不换，引用方不必重新定位。
// 骨架里的 city.spots 是长度等于景点数的稀疏数组：省/市两级的代码只读 .length
// （统计、卡片「N 处风景」），从不逐个遍历；真正遍历景点的地方（搜索、景点
// 列表）都在 spotsLoaded() 之后才走。
// 失败不入缓存：下次再调会重新 import（与 lazy-db.js 的退避语义一致）。
import { SPOT_TYPE } from './spot-types.js';

export { SPOT_TYPE };

export const PROVINCES = [];

export function stats() {
  let cities = 0, spots = 0;
  for (const p of PROVINCES) { cities += p.cities.length; for (const c of p.cities) spots += c.spots.length; }
  return { provinces: PROVINCES.length, cities, spots };
}

let provPromise = null;
let spotsPromise = null;
let spotsReady = false;

// 完整景点表是否已就绪（省/市目录只是骨架，不算）。
export function spotsLoaded() {
  return spotsReady;
}

// 第一步：省/市目录。
export function loadProvinces() {
  if (provPromise) return provPromise;
  provPromise = import('./spot-index.js').then(m => {
    for (const p of m.REGION_INDEX) {
      PROVINCES.push({
        n: p.n, c: p.c, cap: p.cap, cover: p.cover, desc: p.desc,
        cities: p.cities.map(c => ({
          n: c.n, cover: c.cover, desc: c.desc,
          // 占位：只保证 .length 等于景点数；loadSpots() 后换成真的景点数组
          spots: new Array(c.spots),
        })),
      });
    }
    return PROVINCES;
  }).catch(err => {
    provPromise = null;
    throw err;
  });
  return provPromise;
}

// 第二步：全量景点。9 个文件全部到齐后再一次性原地填入，
// 调用方看到的要么是骨架（只有数量），要么是完整的 1888 处景点，不会半截。
export function loadSpots() {
  if (spotsPromise) return spotsPromise;
  spotsPromise = Promise.all([
    loadProvinces(),
    import('./data/zhixia.js'),
    import('./data/huabei.js'),
    import('./data/dongbei.js'),
    import('./data/huadong.js'),
    import('./data/huazhong.js'),
    import('./data/huanan.js'),
    import('./data/xinan.js'),
    import('./data/xibei.js'),
    import('./data/gangaotai.js'),
  ]).then(([, a, b, c, d, e, f, g, h, i]) => {
    const full = [...a.ZHIXIA, ...b.HUABEI, ...c.DONGBEI, ...d.HUADONG,
      ...e.HUAZHONG, ...f.HUANAN, ...g.XINAN, ...h.XIBEI, ...i.GANGAOTAI];
    for (const fp of full) {
      const sp = PROVINCES.find(p => p.n === fp.n);
      if (!sp) throw new Error('省/市目录缺少省份：' + fp.n);
      for (const fc of fp.cities) {
        const sc = sp.cities.find(c => c.n === fc.n);
        if (!sc) throw new Error('省/市目录缺少城市：' + fp.n + '/' + fc.n);
        sc.spots = fc.spots;
      }
    }
    spotsReady = true;
    return PROVINCES;
  }).catch(err => {
    spotsPromise = null;
    throw err;
  });
  return spotsPromise;
}
