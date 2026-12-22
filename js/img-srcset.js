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

/** 360 图床外链（图集第 2/3 格）的四档 srcset：240w / 360w / 480w / 原档（通常 720w）。
 *
 *  这些补充实景图是热链（不在仓库里），地址已统一成 `https://p*.ssl.qhimgs1.com/dr/720_720_/<id>.jpg`。
 *  详情页图集每格只有 215 CSS px 宽（手机上 ~92px），以前却一律整张 720 档
 *  （抽样 40 张中位 67KB、最大 127KB）；而图床的 /dr/W_H_/ 端点本来就支持任意档位：
 *  同一批图 240 档中位 12KB（总量 -83%）、360 档 25KB（-65%）、480 档 39KB（-44%）。
 *  这里只负责给出候选，浏览器按 GALLERY_SIZES × devicePixelRatio 自己挑
 *  （1x 桌面取 240、1.5x 取 360、2x 桌面取 480）；灯箱要看大图时仍从 data-full
 *  取 720 档原图（用户点开才下）。只认 qhimgs 图床带 /dr/W_H_/ 的地址，
 *  其它外链（自选封面、占位图）返回 ''。 */
export function galleryCdnSrcset(url) {
  if (!url || typeof url !== 'string') return '';
  const m = /^(https?:\/\/[^/?#]+\.qhimgs\d*\.com)\/dr\/(\d+)_(\d+)_\/([^?#]+)(\?[^#]*)?/i.exec(url);
  if (!m) return '';
  const host = m[1], w = Number(m[2]), file = m[4] + (m[5] || '');
  if (w <= 480) return '';                 // 本来就是小图，不再切
  const at = n => host + '/dr/' + n + '_' + n + '_/' + file;
  return [240, 360, 480].map(n => at(n) + ' ' + n + 'w')
    .concat(at(w) + ' ' + w + 'w').join(', ');
}

/** srcset 里选中的那一档取不到（320 小档被误删、360 图床的 360 档抽风）时，
 *  去掉 srcset 退回 src 属性那一档（640 WebP / 720 图床），别让整张图消失。
 *
 *  返回 true 表示"已经按 src 属性重试过一次"，调用方别急着把 <img> 删掉；
 *  返回 false 表示这次失败的就是 src 属性本身、或压根没有 srcset，
 *  调用方照原逻辑走（换原图 / 显示渐变底）。
 */
export function dropSrcset(img) {
  if (!img) return false;
  if (!img.getAttribute('srcset')) return false;
  // currentSrc 是浏览器真正选中的那一个：与 src 属性（可能是相对路径）不是同一张，
  // 才说明失败的是 srcset 里的候选档，值得按 src 属性再要一次大档
  const src = img.getAttribute('src') || '';
  const picked = img.currentSrc || '';
  const wasAlt = !!picked && !!src && !picked.endsWith(src);
  img.removeAttribute('srcset');
  img.removeAttribute('sizes');
  if (!wasAlt) return false;
  img.src = src;
  return true;
}
