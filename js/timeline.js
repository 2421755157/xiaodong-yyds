// ═══ 足迹时间线的分页 ═══
//
// 原来 renderTimeline() 写死 `fps.slice(0, 30)`：计数写着「共 52 枚足迹」，
// 屏幕上永远只有 30 条，第 31 枚之后既看不见、也删不掉，而且界面不给任何提示。
// 攒到几十枚的老用户会以为更早的足迹丢了。
//
// 现在首屏仍只画一页（30 条 DOM 对滚动很友好，全量 innerHTML 在几百枚时会卡），
// 但剩余条数要如实说出来，并允许翻页。这里把「显示多少 / 还剩多少 / 下次到哪」
// 算成一个纯函数，边界（0 条、正好一页、删到不足一页）都在单测里钉住。

export const TL_PAGE = 30;

export function timelinePage(total, shown, page = TL_PAGE) {
  const n = Math.max(0, Math.min(total, shown));
  return { shown: n, rest: total - n, next: Math.min(total, n + page) };
}
