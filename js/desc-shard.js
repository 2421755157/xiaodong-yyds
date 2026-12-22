// ═══ 景点简介分片加载器 ═══
//
// 为什么要分片：简介库 656KB（gzip 276KB），但
//   · 景点列表只用得到「一个城市」那几十条
//   · 详情弹窗只用得到「一个景点」那一条
//   · 只有搜索的正文全文匹配需要整库
// 以前列表层和详情页都得先把整库下完才能出词条原文 —— 详情弹窗的
// `await` 直接压在这 656KB 上，4G 下就是一两秒的白等。
//
// 现在一省一片（tools/shard_desc.py 生成，共 34 片）：
//   北京 12KB、江苏 33KB、最大四川 40KB（此前 8 个平衡桶每片 ~85KB，
//   看一条北京简介也得把山西/陕西/吉林等省一起下完）：
//   loadProvDesc('浙江')   → 只下浙江那一省（列表 / 详情）
//   loadAllDesc()          → 34 片全下（只有搜索会这么做）
//
// 分片号来自生成文件 spot-desc-shard-map.js，前端不自己算 —— 片怎么排是
// 构建期的事，改规则也不会和运行时对不上。
//
// 失败语义照抄 long-db / lazy-db 的经验：**失败的结果不进缓存**，下次打开还能重试。
// 「已请求」标记也只在成功/进行中期间保留：失败后下一次渲染该省列表（或下次
// 搜索）能真的重发请求；此前它只在首次发起时 add、失败从不删，弱网下这一省
// 整趟会话都停在手写兜底句，搜索也永远把 failed 片当成「已到货」。
import { DESC_SHARD_COUNT, DESC_SHARD_OF } from './spot-desc-shard-map.js';

const cache = new Map();    // 片号 → Promise（成功/进行中）
const tried = new Set();    // 已请求且未失败的片号（进行中或已到货，用于渲染侧判断）
const loaded = new Set();   // 真正到货的片号
const view = Object.create(null);   // 已到货条目合并视图（同步读）
let allDone = false;        // 搜索用的「整库 34 片全部到货」

/** 省份 → 片号；未知省份返回 -1 */
function descShardOf(prov) {
  const i = prov == null ? -1 : DESC_SHARD_OF[prov];
  return Number.isInteger(i) ? i : -1;
}

function loadShard(i) {
  if (cache.has(i)) return cache.get(i);
  tried.add(i);
  const p = import('./spot-desc-shard-' + i + '.js')
    .then(m => {
      const obj = m['DESC_SHARD_' + i] || {};
      // 每片里的键互不重叠（一条简介只属于一个省），直接合并即可
      for (const k in obj) view[k] = obj[k];
      loaded.add(i);
      return obj;
    })
    .catch(() => {
      // 弱网下请求被掐断时不能把空对象留在缓存里：那样这一片（本省全部
      // 景点）在本次会话里永远没有词条原文，只能刷新页面才回来。
      // tried 一并撤销：下一次进该省列表 / 再搜一次才有机会重发。
      cache.delete(i);
      tried.delete(i);
      return {};
    });
  cache.set(i, p);
  return p;
}

/** 加载某省那一片。省份不认识时立即 resolve（调用方按"没有词条"处理） */
export function loadProvDesc(prov) {
  const i = descShardOf(prov);
  if (i < 0) return Promise.resolve({});
  return loadShard(i);
}

/** 整库（只有搜索的正文匹配需要） */
export function loadAllDesc() {
  if (allDone) return Promise.resolve(view);
  const jobs = [];
  for (let i = 0; i < DESC_SHARD_COUNT; i++) jobs.push(loadShard(i));
  return Promise.all(jobs).then(() => {
    // 34 片全部到货才算整库就绪。有片失败时保持 false：下一次搜索会再调
    // loadAllDesc，到货的片命中 cache 不重发，缺的那几片重新 import。
    // 以前这里无条件置 true，一片失败之后搜索整趟会话都少一省的正文命中。
    if (loaded.size === DESC_SHARD_COUNT) allDone = true;
    return view;
  });
}

/** 该省分片是否已到货 */
export function descHas(prov) {
  const i = descShardOf(prov);
  return i >= 0 && loaded.has(i);
}

/** 该省分片是否已经请求且未失败（进行中或已到货；失败后为 false，可重试） */
export function descTried(prov) {
  const i = descShardOf(prov);
  return i >= 0 && tried.has(i);
}

export function descAllLoaded() { return allDone; }

/** 同步读取一条简介（键优先「省|市|名」，裸名由 pickSpotDesc 兜底问） */
export function descGet(key) {
  return key == null ? undefined : view[key];
}
