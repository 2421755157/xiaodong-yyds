// ═══ 详情页附带库（景点坐标 / 实景全景）按省分片加载器 ═══
//
// 为什么分片：coords-db.js 64KB（gzip 19KB）+ panorama-db.js 26KB（gzip 7KB）
// 以前是整库懒加载 —— 打开任意一处景点，为了它自己那一条坐标和（可能没有的）
// 一条全景，先把全国 1002 条坐标、85 条全景都拖下来。详情页只用得到**眼前这里**
// 所在那一省的几十条，所以像简介 / 图组 / 历史沿革一样按省切（tools/shard_detail_db.py）：
//   coordShardLoad('浙江')  → 只下浙江那一片（~3KB，gzip ~1KB）
//   panoShardLoad('浙江')   → 同上
// 没数据的省不在映射表里，直接 resolve({})，连请求都不发。
//
// 分片号来自生成文件 coords-shard-map.js / panorama-shard-map.js，前端只查表，
// 不自己算 —— 桶怎么排是构建期的事，改规则不会和运行时对不上。
//
// 失败语义复用 lazyDB：失败不写死，按 2s→4s→… 退避后自动重试（弱网掐断一次
// 不该让这趟会话里这一省的小地图 / 全景按钮永久消失）。
import { lazyDB } from './lazy-db.js';
import { COORD_SHARD_OF } from './coords-shard-map.js';
import { PANORAMA_SHARD_OF } from './panorama-shard-map.js';

function provShards(provOf, filePrefix, exportPrefix) {
  const dbs = new Map();      // 分片号 → lazyDB 实例

  function dbFor(prov) {
    const i = typeof prov === 'string' ? provOf[prov] : undefined;
    if (!Number.isInteger(i)) return null;
    let db = dbs.get(i);
    if (!db) {
      db = lazyDB(() => import('./' + filePrefix + i + '.js'), m => m[exportPrefix + i]);
      dbs.set(i, db);
    }
    return db;
  }

  return {
    load(prov) {
      const db = dbFor(prov);
      return db ? db.load() : Promise.resolve({});
    },
    get(prov, key) {
      const db = dbFor(prov);
      return db ? db.get(key) : undefined;
    },
  };
}

const coords = provShards(COORD_SHARD_OF, 'coords-shard-', 'COORD_SHARD_');
const pano = provShards(PANORAMA_SHARD_OF, 'panorama-shard-', 'PANORAMA_SHARD_');

export const coordShardLoad = coords.load;
export const coordShardGet = coords.get;
export const panoShardLoad = pano.load;
export const panoShardGet = pano.get;
