// ═══ 中国省→市→景点数据 · 浏览器入口（按需加载）═══
// 完整数据仍在 js/data/*.js（Node 工具与单测走 china-data.js，同步可用）；
// 但首屏的欢迎页只问一句「怎么称呼你」，一个字节的地区数据都用不到。
// 原来 app.js → china-data.js 静态 import 把 9 个地区文件（183KB raw / 46KB gzip）
// 全拖进了首屏模块图，欢迎页的输入框要等它们下完、解析完才可交互。
// 这里改成：SPOT_TYPE 立刻可用，PROVINCES 先给空数组，真正需要时 loadProvinces()
// 动态 import 9 个文件并按原顺序填进来（顺序与 china-data.js 完全一致）。
import { SPOT_TYPE } from './spot-types.js';

export { SPOT_TYPE };

export const PROVINCES = [];

export function stats() {
  let cities = 0, spots = 0;
  for (const p of PROVINCES) { cities += p.cities.length; for (const c of p.cities) spots += c.spots.length; }
  return { provinces: PROVINCES.length, cities, spots };
}

let loadPromise = null;

// 失败不入缓存：下次再调会重新 import（与 lazy-db.js 的退避语义一致，
// 这里只保证「失败后可重试」，退避由调用时机决定：用户主动点按钮才重试）。
export function loadProvinces() {
  if (loadPromise) return loadPromise;
  loadPromise = Promise.all([
    import('./data/zhixia.js'),
    import('./data/huabei.js'),
    import('./data/dongbei.js'),
    import('./data/huadong.js'),
    import('./data/huazhong.js'),
    import('./data/huanan.js'),
    import('./data/xinan.js'),
    import('./data/xibei.js'),
    import('./data/gangaotai.js'),
  ]).then(([a, b, c, d, e, f, g, h, i]) => {
    // 先全部到齐再一次性填：调用方看到的要么是空数组，要么是完整的 34 个省，
    // 不会出现「刷新到一半」的半截网格。
    PROVINCES.push(...a.ZHIXIA, ...b.HUABEI, ...c.DONGBEI, ...d.HUADONG,
      ...e.HUAZHONG, ...f.HUANAN, ...g.XINAN, ...h.XIBEI, ...i.GANGAOTAI);
    return PROVINCES;
  }).catch(err => {
    loadPromise = null;
    throw err;
  });
  return loadPromise;
}
