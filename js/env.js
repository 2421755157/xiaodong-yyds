// ═══ 运行环境探测（零依赖，可被首屏静态引入）═══
// 单独成模块的原因：isMobile 原本定义在 roam.js 里，而 roam.js 顶层 import 了 three。
// app.js 首屏只是想知道"是不是手机"，却因此被迫加载整个 3D 引擎。

/** 移动/触屏设备判定：UA 命中移动端关键字，或触屏且视口较窄 */
export const isMobile = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent)
  || ('ontouchstart' in window && window.innerWidth < 1024);

// 结果要记住：每次探测都要新建 canvas 并真的取一个 WebGL 上下文，既费几毫秒，
// 又会占用浏览器有限的上下文名额（同一页面最多十几个）。从「进 3D 失败时判一次」
// 变成「每打开一处景点判一次」之后，不缓存就是每处多开一个上下文。
let webglOK = null;

/** 是否支持 WebGL：3D 初始化失败时用它区分「设备不支持」和「网络加载失败」 */
export function hasWebGL() {
  if (webglOK !== null) return webglOK;
  try {
    const c = document.createElement('canvas');
    webglOK = !!(window.WebGLRenderingContext && (c.getContext('webgl2') || c.getContext('webgl')));
    return webglOK;
  } catch (e) {
    return false;      // 探测本身抛错不记缓存：下次还值得再试
  }
}
