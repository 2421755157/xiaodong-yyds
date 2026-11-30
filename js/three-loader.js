// ═══ 3D 运行时按需加载器 ═══
// 为什么需要它：three.js（gzip 257KB）+ scenes.js/textures.js/roam.js 原本被 app.js
// 顶端静态 import，于是「看一眼景点卡片」也得先把整个 3D 引擎下完。
// 现在首屏只引 scenes-meta.js 的纯数据，真正进 3D 时才走这里。

let threePromise = null;
let panoPromise = null;

/**
 * 加载 3D 漫游所需的一切（three 内核 + 后期处理 + 场景生成器 + 漫游控制器）。
 * 重复调用复用同一个 Promise；失败后清空缓存，允许用户重试。
 * @returns {Promise<{THREE, EffectComposer, RenderPass, UnrealBloomPass, buildScene, Roamer}>}
 */
export function loadThreeRuntime() {
  if (!threePromise) {
    threePromise = Promise.all([
      import('three'),
      import('three/addons/postprocessing/EffectComposer.js'),
      import('three/addons/postprocessing/RenderPass.js'),
      import('three/addons/postprocessing/UnrealBloomPass.js'),
      import('./scenes.js'),
      import('./roam.js'),
    ]).then(([three, ec, rp, ub, scenes, roam]) => ({
      THREE: three,
      EffectComposer: ec.EffectComposer,
      RenderPass: rp.RenderPass,
      UnrealBloomPass: ub.UnrealBloomPass,
      buildScene: scenes.buildScene,
      Roamer: roam.Roamer,
    })).catch(err => {
      threePromise = null;          // 网络抖动后还能再试一次
      throw err;
    });
  }
  return threePromise;
}

/**
 * 全景查看器单独一条链：只需要 three + panorama.js，
 * 不必为了看一张全景图把 scenes.js（场景生成器）也拖下来。
 */
export function loadPanorama() {
  if (!panoPromise) {
    panoPromise = import('./panorama.js').catch(err => {
      panoPromise = null;
      throw err;
    });
  }
  return panoPromise;
}

/**
 * 是否值得空闲预热：3D 运行时合计 777KB（gzip 约 194KB，其中 three 内核 169KB），
 * 下面三种情况这笔下载纯属浪费——等他真点进 3D 再下，反正那时也是要下的，
 * 只是不再替没兴趣的人预支：
 *   · 用户开了「省流量」
 *   · 在 2G/3G 上
 *   · 设备压根没有 WebGL（3D 入口点了也是提示"不支持"，那 194KB 永远用不上）
 * @param {Navigator.connection|null} conn
 * @param {{webgl?: boolean}} [opts] webgl=false 时直接不下
 */
export function shouldWarmUp(conn, opts = {}) {
  if (opts.webgl === false) return false;       // 不支持 WebGL：下回来也进不去
  if (!conn) return true;                       // 没有 Network Information API（Safari/Firefox）→ 照常预热
  if (conn.saveData) return false;              // 用户明确要求省流量
  return !/^(slow-)?2g$|^3g$/.test(conn.effectiveType || '');
}

// 只排一次。反复打开景点详情时，不该每次都往空闲队列里塞一个回调
// （loadThreeRuntime 自己会去重，但空闲回调叠起来仍然会白排一串任务）。
let warmScheduled = false;

/**
 * 空闲时段预热 3D 运行时。
 *
 * 调用时机是「景点详情打开」，不是「进站」：3D 入口（#intro-enter）只长在详情弹窗里，
 * 停在省市列表上翻卡片的人一次也用不到它。所以这里比 loadThreeRuntime 多一层等待——
 * 先让简介、主图、图集把带宽用掉，delay 之后才轮到 3D；用户读完一段简介再点按钮，
 * 该下的通常已经下完了。
 *
 * 用 requestIdleCallback（Safari 不支持则退回 setTimeout）。
 * @param {{delay?: number, webgl?: boolean}} [opts]
 */
export function warmUpThree(opts = {}) {
  const { delay = 1500, webgl } = opts;
  if (warmScheduled) return;
  if (!shouldWarmUp(navigator.connection, { webgl })) return;
  warmScheduled = true;
  const idle = window.requestIdleCallback || (fn => setTimeout(fn, delay));
  const start = () => idle(() => { loadThreeRuntime().catch(() => {}); }, { timeout: 4000 });
  if (delay > 0) setTimeout(start, delay); else start();
}
