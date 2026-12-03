// ═══ 横向列表的边缘状态（纯函数，无 DOM）═══
//
// 单独成模块是为了能被 tools/unit_test.mjs 直接 import：
// 「两端渐隐」到底该不该显示，是纯算术；埋在 renderRelated() 里就只能靠
// E2E 在某个宽度下截个图看，边界情况（1px 亚像素、没有溢出、越界）根本测不到。

// 还剩哪边没露出来：'' / 'l' / 'r' / 'lr'
//
// tol 不是随手写的 1：clientWidth/scrollWidth 都取整，内容恰好铺满时两者仍可能
// 差 1px（375 宽实测 scrollWidth 674 / clientWidth 673）。不给容差就会给一个
// 根本滚不动的列表挂上渐隐，右端看着像"还有"，其实已经到底。
export function edgeState(scrollLeft, clientWidth, scrollWidth, tol = 1) {
  if (!(scrollWidth > clientWidth + tol)) return '';      // 装得下：不渐隐
  const l = scrollLeft > tol;
  const r = scrollLeft + clientWidth < scrollWidth - tol;
  if (l && r) return 'lr';
  if (r) return 'r';
  if (l) return 'l';
  return '';                                              // 理论上到不了：滚不动却越界
}
