// ═══ 缩略图地址（详情页「同城别处」这类小格子用）═══
// 为什么需要它：.rel-item 的图只有 104×78（2x 屏 208×156），但 getSpotCover()
// 返回的是主图原图（800×534、单张 32~118KB）。一屏 6 张 = 404KB 花在 6 个邮票大的
// 格子上，占详情弹窗图片字节的六成。这里把地址换到 240px 版本：
//   · 本地图 img/baike/abc.jpg → img/thumb/baike/abc@240.webp
//     （tools/build_thumbs.py 生成，幂等；240px 平均 8.4KB）
//   · 360 图床 /dr/720_720/ → /dr/240_240/（同一张图在服务端缩放，实测 23KB→9KB）
//   · data: 占位图、以及已经是缩略图的地址 → 原样返回
// 拼出来的文件可能不存在（新抓的景点还没跑 build_thumbs），所以调用方必须挂
// onerror 退回原图 —— app.js renderRelated 就是这么做的。
export const THUMB_W = 240;

const LOCAL_EXT = /\.(jpe?g|png|webp)$/i;
// 360 图床的缩放路径是 /dr/<宽>_<高>_/（末尾还有一个下划线，别漏）
const CDN_DR = /\/dr\/\d+_\d+_\//;

export function thumbUrl(url) {
  if (!url || typeof url !== 'string') return '';
  if (url.startsWith('data:')) return url;
  if (url.startsWith('img/thumb/')) return url;         // 已经是缩略图，别套两层
  if (url.startsWith('img/')) {
    const rel = url.slice(4);
    if (!LOCAL_EXT.test(rel)) return url;
    return 'img/thumb/' + rel.replace(LOCAL_EXT, '@' + THUMB_W + '.webp');
  }
  if (CDN_DR.test(url)) return url.replace(CDN_DR, '/dr/' + THUMB_W + '_' + THUMB_W + '_/');
  return url;
}
