// ═══ 景点类型表（零依赖，首屏模块与 Node 工具都能直接引）═══
// 原来这张表写在 china-data.js 里，而 china-data.js 一开头就静态 import 了
// 9 个地区数据文件（183KB）—— 于是 lexicon.js / search-core.js 只想要个类型名，
// 也得陪着把整份景点表下下来。拆出来单放，浏览器首屏只引这一份。
// 景点类型 t：mountain 山岳 / water 湖泊水景 / town 古镇 / garden 园林
//   coast 海岸 / city 都市 / temple 寺庙 / park 公园 / ruin 遗址
//   island 岛屿 / forest 森林 / snow 雪景 / modern 现代地标 / desert 沙漠
//   museum 博物馆（含纪念馆/美术馆/科技馆 —— 是室内场馆，既不是公园也不是露天遗址）
//   spring 温泉（汤池/温泉谷，原来是 park 标成「公园」）
//   cave 溶洞（地下溶洞/岩洞，原来是 mountain 标成「山岳」）
export const SPOT_TYPE = {
  mountain: { label: '山岳', scene: 'mountain' },
  water:    { label: '湖泊水景', scene: 'water' },
  town:     { label: '古镇', scene: 'town' },
  garden:   { label: '园林', scene: 'garden' },
  coast:    { label: '海岸', scene: 'coast' },
  city:     { label: '都市', scene: 'city' },
  temple:   { label: '寺庙', scene: 'temple' },
  park:     { label: '公园', scene: 'park' },
  ruin:     { label: '遗址古迹', scene: 'ruin' },
  island:   { label: '岛屿', scene: 'coast' },
  forest:   { label: '森林', scene: 'mountain' },
  snow:     { label: '雪景', scene: 'snow' },
  modern:   { label: '现代地标', scene: 'city' },
  desert:   { label: '沙漠', scene: 'desert' },
  // 博物馆/博物院/纪念馆/美术馆这类室内场馆以前散落在 park/ruin/modern 里，
  // 卡片上一半标成「公园」。单独一类，标签才说得准。
  museum:   { label: '博物馆', scene: 'city' },
  // 温泉/溶洞同属「地形标签对不上」：温泉谷写成 park 显示「公园」，
  // 溶洞写成 mountain 显示「山岳」。场景沿用原来的 park→garden / mountain，
  // 只改标签与渐变，3D 观感不变。
  spring:   { label: '温泉', scene: 'garden' },
  cave:     { label: '溶洞', scene: 'mountain' },
};
