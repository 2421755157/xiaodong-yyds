// ═══ 弹窗无障碍统一层 ═══
//
// 站点有 8 个 .modal，全都是 <div class="modal" hidden> 手动开关，
// 开关点散落在业务代码里。要补的东西每个都一样，所以不去改 8 处调用点，
// 而是在这里用 MutationObserver 盯住 hidden 属性的变化，统一补：
//
//   1) role="dialog" + aria-modal + aria-labelledby（读标题 h3）
//      —— 没有这些，读屏软件会把弹窗当成页面里的一段普通 div
//   2) 打开时把焦点移进弹窗
//      —— 否则焦点还停在背后的卡片上，Tab 一路在背景里走，弹窗内容根本够不到
//   3) 关闭时把焦点还给触发它的元素
//   4) Esc 关闭；Tab 在弹窗内循环，不跑到背景去
//      —— 灯箱 / 全景浮层可能叠在弹窗之上，它们有自己的 Esc 处理，这里让位
//   5) 弹窗之外的整页设为 inert
//      —— aria-modal 只是声明，浏览器不会替你挡键盘/指针
//
// 之所以用观察者而不是包装 open/close 函数：调用点太多且形态各异
// （有的直接 hidden=false，有的走 onclick），包一遍容易漏。

const FOCUSABLE = [
  'a[href]', 'button:not([disabled])', 'input:not([disabled])',
  'select:not([disabled])', 'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

function focusables(root) {
  return [...root.querySelectorAll(FOCUSABLE)]
    .filter(el => el.offsetWidth > 0 || el.offsetHeight > 0 || el === document.activeElement);
}

function visibleModals() {
  return [...document.querySelectorAll('.modal')].filter(m => !m.hidden);
}

// ═══ 背景惰性化：覆盖层之外的整页一律 inert ═══
//
// role="dialog" + aria-modal="true" 只是「声明」，浏览器不会替你挡后面。
// 2026-12-02 实测：灯箱打开后按一次 Tab，焦点就落到背后详情页的关闭按钮
// （#intro-x），接着是「展开全文」、图集格子、相关推荐……12 次 Tab 全在背景里跑。
// 焦点环被全屏遮罩盖住，键盘用户看不见自己按到了哪；读屏软件也会顺带念出
// 一整页背后的内容。inert 才能真正把元素移出 tab 序列与可访问性树。
//
// 只惰性化**顶层兄弟**，不碰同时开着的其它层（弹窗之上叠灯箱/全景是常态，
// 而且关灯箱时要立刻把焦点还回下面那层，早一步惰性化会让归还失败）。
const LAYER_SELECTOR = '.modal, #lightbox, #pano-overlay';
const KEEP_LIVE = new Set(['toast']);      // 提示条要能被播报，不能连 aria-live 一起静音
const layerEls = new Set();

/**
 * 按当前打开的覆盖层，重算 background 的 inert 状态。
 * 打开/关闭覆盖层后同步调用——放到 requestAnimationFrame 里会晚于焦点归还，
 * 导致 focus() 落在仍在 inert 里的元素上，静默失效。
 */
export function syncLayerInert() {
  const on = [...layerEls].some(el => el.isConnected && !el.hidden);
  for (const el of document.body.children) {
    // 只处理 HTML 元素：inert 属性是 HTML 的，SVG 节点设上去不生效
    if (el.namespaceURI && el.namespaceURI !== 'http://www.w3.org/1999/xhtml') continue;
    if (el.tagName === 'SCRIPT' || el.tagName === 'STYLE') continue;
    if (el.matches(LAYER_SELECTOR)) continue;   // 覆盖层本体永不当背景，哪怕还没登记
    if (KEEP_LIVE.has(el.id)) continue;
    if (on) {
      if (!el.inert) el.inert = true;
      el.dataset.layerInert = '1';   // 打标记：只解冻我们冻过的，不动别人的 inert
    } else if (el.dataset.layerInert) {
      el.inert = false;
      delete el.dataset.layerInert;
    }
  }
}

function registerLayer(el) {
  if (!el || layerEls.has(el)) return;
  layerEls.add(el);
  // 兜底：任何走「直接改 hidden」的路径也能跟上（主路径是显式调用）
  new MutationObserver(() => syncLayerInert())
    .observe(el, { attributes: true, attributeFilter: ['hidden'] });
}

// Tab 焦点循环。inert 挡住了背景，但同层之间、以及叠在下面的另一层仍要拦。
function trapTab(root, e) {
  const items = focusables(root);
  if (!items.length) return;
  const first = items[0];
  const last = items[items.length - 1];
  const inside = root.contains(document.activeElement);
  if (e.shiftKey && (!inside || document.activeElement === first)) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && (!inside || document.activeElement === last)) {
    e.preventDefault();
    first.focus();
  }
}

// 叠在弹窗之上的浮层：它们自己处理 Esc，弹窗不要抢
function overlayAbove() {
  const lb = document.getElementById('lightbox');
  const pano = document.getElementById('pano-overlay');
  return (lb && !lb.hidden) || (pano && !pano.hidden);
}

function enhance(modal) {
  if (modal.dataset.dlgReady) return;
  modal.dataset.dlgReady = '1';
  registerLayer(modal);
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');

  const title = modal.querySelector('h3, h4, [data-dialog-title]');
  if (title) {
    if (!title.id) title.id = (modal.id || 'dialog') + '-title';
    modal.setAttribute('aria-labelledby', title.id);
  } else if (modal.id) {
    modal.setAttribute('aria-label', modal.id);
  }

  let lastFocused = null;
  new MutationObserver(() => {
    if (!modal.hidden) {
      lastFocused = document.activeElement;
      syncLayerInert();                    // 先把背景关掉，再往里放焦点
      // 等这一帧的渲染落定再聚焦：调用点常常是「先填内容、再 hidden=false」
      requestAnimationFrame(() => {
        if (modal.hidden) return;
        const items = focusables(modal);
        const preferred = items.find(el => el.classList.contains('intro-close')) || items[0] || modal;
        if (!modal.contains(document.activeElement)) preferred.focus();
        if (modal === document.activeElement && !modal.hasAttribute('tabindex')) {
          modal.setAttribute('tabindex', '-1');   // 没有可聚焦元素时，焦点至少有处可落
        }
      });
    } else {
      // 先解除 inert 再还焦点：还给的卡片就在 #stage 里，晚一步 focus() 就是空操作
      syncLayerInert();
      if (lastFocused && document.contains(lastFocused)) {
        lastFocused.focus({ preventScroll: true });
        lastFocused = null;
      }
      // 通知业务层（路由回写等）。只在关闭时发，开启时不发。
      document.dispatchEvent(new CustomEvent('dialog:close', { detail: { id: modal.id } }));
    }
  }).observe(modal, { attributes: true, attributeFilter: ['hidden'] });
}

/**
 * 给页面上所有 .modal 补齐对话框语义与焦点管理。
 * 幂等：重复调用只会处理新增的弹窗。
 */
export function enhanceDialogs() {
  document.querySelectorAll('.modal').forEach(enhance);

  // 灯箱/全景是别处按需 new 出来的，本体不进 enhance()；这里补登记，
  // 否则它们打开时背景不会 inert（灯箱的 Tab 逃逸就是这么漏的）。
  const watchNewLayers = () => {
    for (const el of document.body.querySelectorAll(LAYER_SELECTOR)) registerLayer(el);
    syncLayerInert();
  };
  watchNewLayers();
  // 只在新增元素里找，不做全量扫描：节点数是常数级
  new MutationObserver(muts => {
    let hit = false;
    for (const m of muts) {
      for (const n of m.addedNodes) {
        if (n.nodeType !== 1) continue;
        if (n.matches(LAYER_SELECTOR) || n.querySelector(LAYER_SELECTOR)) hit = true;
      }
    }
    if (hit) watchNewLayers();
  }).observe(document.body, { childList: true });

  if (document.documentElement.dataset.dlgKeys) return;   // 键盘监听只挂一次
  document.documentElement.dataset.dlgKeys = '1';

  document.addEventListener('keydown', e => {
    // 灯箱挂在 body 末尾、永远在最上层：Tab 先归它。
    // 它有 Esc 自己的处理器，但 Tab 循环没人管——这正是焦点跑进背景的入口。
    const lb = document.getElementById('lightbox');
    if (e.key === 'Tab' && lb && !lb.hidden) {
      trapTab(lb, e);
      return;
    }

    const open = visibleModals();
    if (!open.length) return;
    const top = open[open.length - 1];

    if (e.key === 'Escape') {
      if (overlayAbove()) return;          // 让灯箱/全景先关自己
      e.stopPropagation();                 // 别顺手把搜索框也清了
      top.hidden = true;
      return;
    }

    if (e.key !== 'Tab') return;
    // 全景浮层不是 .modal，它自己管 Tab 循环（关闭按钮 ↔ 画面）。
    // 这里若不退让，会把焦点又拽回背后那个景点弹窗，用户看不见焦点落在哪。
    const pano = document.getElementById('pano-overlay');
    if (pano && !pano.hidden) return;
    trapTab(top, e);
  }, true);
}
