// ═══ 卡片图按设备像素选档（srcset）═══
//
// 为什么需要：卡片图只有 170px 高、宽 280~300 CSS px，之前统一用 640 宽变体
// （tools/card_webp.py / cover_webp.py 的 640 档），这是照 2x 屏定的。
// 1x 屏（1080p 笔记本、外接显示器、Windows 没开缩放）上这张图只占 280~300
// 设备像素，下 640 等于白扔 2.2 倍的像素：省网格 12 张封面 366KB，其中约 270KB
// 是 1x 屏永远看不到的细节。两档都放在 CDN 上，让浏览器自己按 devicePixelRatio
// 挑：1x 取 320（实测只有 640 的 25%），1.5x 以上取 640 —— 谁都不吃亏。
//
// 为什么不写 <picture>：这里换的是同一张图的宽度，不是格式（WebP 已在全站铺开，
// 不需要 JPEG 回退）。srcset 的 w 描述符 + sizes 就是这个场景的标准写法，
// 而且换档由浏览器决定，前端不必知道屏幕是几倍。

/** 卡片在页面上的宽度。跟 styles/main.css 的 `.spot-grid{minmax(280px,1fr)}` 对齐：
 *  560 以下单列、760 以下两列、1100 以下三列，再宽就固定 300px 一列。
 *  它只影响"选哪一档"，估大一点最多多下几十 KB，估小了会糊，所以宁大勿小。 */
export const CARD_SIZES =
  '(max-width: 560px) calc(100vw - 44px), ' +
  '(max-width: 760px) calc(50vw - 30px), ' +
  '(max-width: 1100px) calc(33vw - 30px), ' +
  '300px';

/** 640 档变体路径 → 320 档路径；不是卡片变体（自选封面、外链、缩略图）返回 ''。
 *  命名规则由生成端决定（tools/card_webp.py / cover_webp.py 的 small_rel_of），
 *  这里只做推导。只认这两个目录：img/thumb/** 是 240px 缩略图，没有小档。 */
export function smallVariant(url) {
  if (!url || typeof url !== 'string') return '';
  if (!/^img\/(card|cover)\//.test(url)) return '';
  if (!url.endsWith('.webp')) return '';
  return url.replace(/\.webp$/, '-320.webp');
}

/** 给 <img> 用的 srcset 串；只有一档时返回 ''（等于维持原来的单图行为）。 */
export function srcsetOf(url) {
  const small = smallVariant(url);
  if (!small) return '';
  return small + ' 320w, ' + url + ' 640w';
}

/** 320 档取不到（旧版缓存 / 文件被误删）时退回去用 640，别让整张图消失。
 *
 *  返回 true 表示"已经重试过大档"，调用方别急着把 <img> 删掉；
 *  返回 false 表示这一档本来就没有可退的下一档（选中的就是 640，或压根没有 srcset），
 *  调用方照原逻辑走（换原图 / 显示渐变底）。
 */
export function dropSrcset(img) {
  if (!img) return false;
  if (!img.getAttribute('srcset')) return false;
  // currentSrc 是浏览器真正选中的那一个：只有它落小档时才值得再要一次大档
  const wasSmall = /-320\.webp$/.test(img.currentSrc || '');
  img.removeAttribute('srcset');
  img.removeAttribute('sizes');
  if (!wasSmall) return false;
  const src = img.getAttribute('src');
  if (src) img.src = src;
  return true;
}
