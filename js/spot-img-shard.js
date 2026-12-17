// ═══ 景点主图库按省分片加载器 ═══
//
// 为什么分片：主图库 123KB（gzip 36KB）以前是整库懒加载 —— 进入某省的
// 「城市网格」就空闲预热，打开任意一处景点也要整库先到。城市网格用不到
// 景点主图（城市卡封面走 img/cover/），景点列表只用得到本省那几十条，
// 详情页只用得到眼前这一处。
//
// 现在一省一片（tools/shard_spot_images.py 生成，共 34 片，单片 ≤8KB）：
//   loadSpotImages('江苏')          → 只下江苏那片
//   spotImagesReady('江苏')         → 那片是否到货
// 没给省份的 loadSpotImages() 会把 34 片全下完（只有单测/统计需要，前端不这么调）。
//
// 失败语义复用 lazyDB：失败不写死，按退避自动重试；并发共用同一个 Promise。
import { lazyDB } from './lazy-db.js';
import { SPOT_IMG_SHARD_OF } from './spot-img-shard-map.js';

const dbs = new Map();      // 片号 → lazyDB 实例
const merged = Object.create(null);   // 已到货分片合并视图（同步读；仅全量统计用）

function dbFor(prov) {
  const i = typeof prov === 'string' ? SPOT_IMG_SHARD_OF[prov] : undefined;
  if (!Number.isInteger(i)) return null;
  let db = dbs.get(i);
  if (!db) {
    db = lazyDB(() => import('./spot-img-shard-' + i + '.js'), m => m['SPOT_IMG_SHARD_' + i]);
    dbs.set(i, db);
  }
  return db;
}

/** 加载某省那一片。省份不认识时立即 resolve({}) */
export function spotImgShardLoad(prov) {
  const db = dbFor(prov);
  if (!db) return Promise.resolve({});
  return db.load().then(obj => {
    // 到货后并入合并视图；重复进入同一片只是覆盖同样的键
    for (const k in obj) merged[k] = obj[k];
    return obj;
  });
}

export function spotImgShardReady(prov) {
  const db = dbFor(prov);
  return db ? db.ready() : false;
}

export function spotImgShardFailed(prov) {
  const db = dbFor(prov);
  return db ? db.failed() : false;
}

export function spotImgShardGet(prov, key) {
  const db = dbFor(prov);
  return db ? db.get(key) : undefined;
}

/** 所有分片是否都已到货（仅无省份参数的兼容/测试调用用） */
export function spotImgShardAllReady() {
  const provs = Object.keys(SPOT_IMG_SHARD_OF);
  return provs.length > 0 && provs.every(p => spotImgShardReady(p));
}

let allPromise = null;
/** 把 34 片全下完并合并返回（前端不使用，只有单测/统计用） */
export function loadAllSpotImgs() {
  if (allPromise) return allPromise;
  const provs = Object.keys(SPOT_IMG_SHARD_OF);
  allPromise = Promise.all(provs.map(p => spotImgShardLoad(p))).then(shards => {
    const out = {};
    for (const s of shards) Object.assign(out, s);
    // 有片失败时别把不完整的结果永久缓存，下次调用还能重试
    if (!provs.every(p => spotImgShardReady(p))) allPromise = null;
    return out;
  });
  return allPromise;
}

/** 已到货分片的合并对象（未加载任何片时是空对象） */
export function spotImgMerged() {
  return merged;
}
