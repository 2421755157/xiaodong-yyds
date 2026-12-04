// ═══ 层级切换后的焦点落点 ═══
//
// 列表是整块重建的（renderNav 里 grid.innerHTML = ''）：被聚焦的那张卡连 DOM
// 一起没了，浏览器把焦点扔回 <body>。实测（2026-12-05）在省卡上按 Enter 进市列表，
// Tab 顺序回到起点，要连按 5 次才碰得到第一张卡；点面包屑返回同理，而且再也
// 找不回原来那张 —— 键盘用户每下一层、每上一层都要重走一遍页头。
//
// 规则（只为「上行」算目标；下钻一律落在新列表第一张，由调用方给 null）：
//   #/省       → #/      回到全国：落回刚才那个省的卡
//   #/省/市    → #/省     回到省层：落回刚才那座市的卡
// 入参是纯数据（层名与省市名字），不碰 DOM，便于单测。
export function focusKeyFor(before, after) {
  if (!before || !after || !before.level || !after.level) return null;
  if (after.level === 'prov' && before.level !== 'prov') {
    return before.prov ? 'p:' + before.prov : null;
  }
  if (after.level === 'city' && before.level === 'spot' && before.city === after.city) {
    return before.city ? 'c:' + before.city : null;
  }
  return null;
}
