// ═══ 中国省→市→景点数据 · 入口（完整同步版，Node 工具 / 单测用）═══
// 数据分区域存放于 js/data/*.js，这里合并导出。
// 浏览器首屏走的是 js/china-data-lite.js（按需动态加载，欢迎页不下这 183KB）；
// 两份入口读的是同一批 js/data/*.js，导出结构与顺序必须保持一致
// （单测「lite 版加载后与完整版逐条一致」守着）。
//
// 景点类型表 t 的说明见 js/spot-types.js（表本身也搬去那里了，
// 这样 lexicon.js / search-core.js 引类型名时不会连带把地区数据拉进首屏）。

import { SPOT_TYPE } from './spot-types.js';
import { ZHIXIA } from './data/zhixia.js';
import { HUABEI } from './data/huabei.js';
import { DONGBEI } from './data/dongbei.js';
import { HUADONG } from './data/huadong.js';
import { HUAZHONG } from './data/huazhong.js';
import { HUANAN } from './data/huanan.js';
import { XINAN } from './data/xinan.js';
import { XIBEI } from './data/xibei.js';
import { GANGAOTAI } from './data/gangaotai.js';

export { SPOT_TYPE };

export const PROVINCES = [
  ...ZHIXIA, ...HUABEI, ...DONGBEI, ...HUADONG,
  ...HUAZHONG, ...HUANAN, ...XINAN, ...XIBEI, ...GANGAOTAI,
];

// 统计
export function stats() {
  let cities = 0, spots = 0;
  for (const p of PROVINCES) { cities += p.cities.length; for (const c of p.cities) spots += c.spots.length; }
  return { provinces: PROVINCES.length, cities, spots };
}
