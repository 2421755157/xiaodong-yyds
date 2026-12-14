// ═══ 静态数据库懒加载器 ═══
//
// 站内有多份构建期生成的静态库（简介 / 坐标 / 全景 / POI / 图集 …），
// 每份都是「一个 ES Module 导出一个大对象」。它们共同的诉求完全一样：
//   · 按需加载，不能阻塞首屏
//   · 同一份库只 import 一次（多次 import 同一 URL 浏览器虽有缓存，
//     但仍会各自创建 Promise，且缓存未命中时会重复发起请求）
//   · 加载失败要静默降级到空对象，不能让整页崩掉
//
// 之前这四件事在 app.js / streetview.js / spot-images.js 里各写了一遍，
// 行为还 subtly 不一致（例如简介库多一个 descDBReady 标志，
// 坐标库失败时返回 DB 而简介库返回 {}）。这里统一成一份实现。
//
// 用法：
//   import { lazyDB } from './lazy-db.js';
//   const COORD = lazyDB(() => import('./coords-db.js'), m => m.COORD_DB);
//   const db = await COORD.load();      // 始终 resolve（失败时为 {}）
//   COORD.get('北京故宫');               // 同步读，未加载完返回 undefined
//
// 【失败语义】失败**不写死**，退避之后允许重试。
//
// 早先这里是「失败一次就记死，整个会话 load() 直接返回 {}」。实际后果是：
// 4G 上 coords-db.js（51KB）被掐断一次（切后台、进电梯、CDN 抖一下），
// 这一趟会话里**每一处景点都没有小地图、也没有街景按钮**，用户只能刷新页面
// 才能回来 —— 与 11-12 修过的「长介绍分片失败被永久缓存」是同一个坑。
//
// 现在：失败只记时间戳，下一次 load() 距失败超过退避时长就重新 import()；
// 退避按失败次数翻倍（2s → 4s → 8s …，封顶 60s），断网时不会每开一处
// 景点就白发一次请求，网一通下一次打开就自动恢复。
// 并发调用共用同一个 Promise，不会因为重试而并发发起多次请求。
export function lazyDB(importer, pick, opts = {}) {
  const baseDelay = opts.retryDelay != null ? opts.retryDelay : 2000;
  const maxDelay = opts.maxRetryDelay != null ? opts.maxRetryDelay : 60000;
  const clock = opts.now || (() => Date.now());

  let db = null;          // 已加载的数据（null = 还没成功加载过）
  let promise = null;     // 加载中的 Promise（并发去重）
  let fails = 0;          // 连续失败次数（成功即清零）
  let failedAt = 0;       // 最后一次失败的时刻

  // 第 n 次失败后的冷却时长：2s、4s、8s …… 封顶 maxDelay
  const cooldown = () => (fails ? Math.min(baseDelay * Math.pow(2, fails - 1), maxDelay) : 0);

  function load() {
    if (db) return Promise.resolve(db);
    if (promise) return promise;
    if (fails && clock() - failedAt < cooldown()) return Promise.resolve({});
    promise = importer()
      .then(m => {
        db = (pick ? pick(m) : m) || {};
        fails = 0;
        failedAt = 0;
        return db;
      })
      .catch(() => {
        // 静默降级：库缺失不应影响页面其余部分。失败结果**不进缓存**。
        fails++;
        failedAt = clock();
        return {};
      })
      .finally(() => {
        // 无论成败都松开 promise：成功时由 db 短路，失败时由退避判断是否重试
        promise = null;
      });
    return promise;
  }

  // 同步读取：库没加载完时返回 undefined，调用方需自行判断
  function get(key) {
    return db ? db[key] : undefined;
  }

  // 取整份库（未加载完成时返回 {}）
  function data() {
    return db || {};
  }

  function has(key) {
    return !!(db && Object.prototype.hasOwnProperty.call(db, key));
  }

  // 已成功加载（失败时为 false —— 与旧版不同：旧版失败也返回 true，
  // 调用方据此把「没下到」当成了「库里没有」）
  function ready() {
    return !!db;
  }

  // 试过但没成功（用于把占位文案从「加载中」改成「暂时取不到」）
  function failed() {
    return !db && fails > 0;
  }

  return { load, get, data, has, ready, failed };
}
