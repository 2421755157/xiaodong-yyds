#!/usr/bin/env node
// ═══ 端到端冒烟测试（CDP 直连，无第三方依赖）═══
// 用 Edge/Chrome 的 --remote-debugging-port 驱动真实浏览器，
// 验证：首页渲染 / 搜索 / 点击景点详情 / 灯箱 / 路由 / 控制台报错
//
// 用法：
//   node tools/e2e_check.mjs [baseUrl] [cdpPort]
// 前置：已启动本地服务（node server.cjs）与带调试端口的浏览器：
//   msedge.exe --headless=new --remote-debugging-port=9222 --user-data-dir=<tmp> about:blank

const BASE = process.argv[2] || 'http://127.0.0.1:8765/';
const PORT = process.argv[3] || '9222';

import { writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const ORIGIN = new URL(BASE).origin;

// 外域图片/接口加载失败 ≠ 站点出错。
// 图组是热链的 360 图床（p*.ssl.qhimgs1.com，按 /dr/720_720_/ 缩放）、小地图是
// 百度静态图接口，两者在部分网络（含本机）直接连不上，浏览器会往控制台写一条
// 「Failed to load resource: net::ERR_*」。那是被测环境的网络，不是页面脚本的错；
// 自有资源（同源）加载失败仍然必须让测试红。
function isExternalAssetFailure(l) {
  if (!/Failed to load resource/i.test(l.text || '')) return false;
  if (!l.url || !/^https?:/i.test(l.url)) return false;
  try { return new URL(l.url).origin !== ORIGIN; } catch { return false; }
}

// 浏览器扩展自己的日志也不属于站点。无头实例里装了扩展（或被宿主注入）时，
// 扩展重载/卸载会让它抛 "Extension context invalidated."，扩展包内字体取不到
// 又会在控制台写一条 ERR_FILE_NOT_FOUND（URL 是 chrome-extension://…）。
// 这些既不是页面脚本的错，站点也无从修复，却会让「无控制台错误」随扩展状态
// 随机变红。按来源剔除，并在结果里把剔除条数报出来，避免把真错误也藏掉 —
// 判据只看 chrome-extension:// 来源与那条固定的失效文案，不放宽 script error。
function isExtensionNoise(l) {
  const s = (l.url || '') + ' ' + (l.text || '');
  return /(?:chrome|edge|moz)-extension:\/\//i.test(s)
    || /Extension context invalidated/i.test(s)
    // 扩展内容脚本给后台发消息时后台已休眠/重载，Chrome 把这句话打到页面控制台。
    // 只有 chrome.runtime.sendMessage 会产生这条文案，站点脚本不可能抛出；
    // 无头实例里扩展一多，它就会随机冒出来把「无控制台错误」染红。
    || /Could not establish connection\.\s*Receiving end does not exist/i.test(s);
}

// 浏览器扩展的内容脚本还会替自己发请求。被 CORS 拦下时控制台写的是
//   Access to fetch at 'https://sider.ai/api/v1/...' from origin 'http://127.0.0.1:8765'
// 这条记录的 url 是**我们的页面**（所以 isExternalAssetFailure 判不出来），
// 但那个请求站点自己从来没发过 —— 附带的扩展侧栏首开时就会冒出来，随机把
// 「无控制台错误」染红。判据收紧到「被拦的地址确实是外域」：同源地址、
// 不带 Access to fetch 字样的错误照旧算站点的错。
function isThirdPartyFetchNoise(l) {
  const m = /Access to fetch at '(https?:\/\/[^']+)'/i.exec(l.text || '');
  if (!m) return false;
  try { return new URL(m[1]).host !== new URL(ORIGIN).host; } catch { return false; }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// 轮询等待条件成立。固定 sleep 会随机器负载偶发失败（搜索出结果、图片解码
// 都是"网络快就早、慢就晚"），断言应该等状态而不是猜时间。
async function waitFor(fn, timeout = 8000, step = 200) {
  const t0 = Date.now();
  let last;
  while (Date.now() - t0 < timeout) {
    last = await fn();
    if (last) return last;
    await sleep(step);
  }
  return last;
}

// 判断当前地址是不是导航目标（同文档 hash 跳转用）。
// 不能直接比字符串：浏览器会把 hash 里的中文重新百分号编码，大小写也可能不同。
function sameDocUrl(current, target) {
  try {
    const a = new URL(current), b = new URL(target);
    return a.origin === b.origin && a.pathname === b.pathname && a.search === b.search
      && decodeURIComponent(a.hash) === decodeURIComponent(b.hash);
  } catch (e) {
    return false;
  }
}

// 取元素在辅助技术里的**真实身份**（可访问名 + 描述）。
// 不读 DOM 上的 aria-describedby，而是问浏览器最终算出来的结果：
// id 写错、目标被删、ref 指向空节点，这些只有 AX 层才看得出来。
let axReady = false;
async function axOf(cdp, selector) {
  if (!axReady) { await cdp.send('Accessibility.enable'); axReady = true; }
  const o = await cdp.send('Runtime.evaluate',
    { expression: 'document.querySelector(' + JSON.stringify(selector) + ')' });
  if (!o.result || !o.result.objectId) return null;
  const { nodes } = await cdp.send('Accessibility.getPartialAXTree',
    { objectId: o.result.objectId, fetchRelatives: false });
  const n = nodes && nodes[0];
  if (!n) return null;
  return {
    role: (n.role && n.role.value) || '',
    name: (n.name && n.name.value) || '',
    desc: (n.description && n.description.value) || '',
  };
}

async function getTarget() {
  // 显式新建一个 target，而不是复用列表里第一个 page。
  // 原因：浏览器实例里可能已有 edge:// 弹窗页、扩展页等，
  // 它们是 opaque origin（localStorage 抛 SecurityError），复用会直接崩。
  for (let i = 0; i < 20; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/json/new?about:blank`, { method: 'PUT' });
      if (r.ok) {
        const t = await r.json();
        if (t.webSocketDebuggerUrl) return t;
      }
    } catch (e) { /* 还没起来 */ }
    await sleep(500);
  }
  // 退化：退回到挑一个可用的 page target
  for (let i = 0; i < 20; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/json/list`);
      const list = await r.json();
      const page = list.find(t => t.type === 'page' && t.webSocketDebuggerUrl
        && !/^edge:\/\/|^chrome:\/\/|^about:/.test(t.url));
      if (page) return page;
    } catch (e) { /* 还没起来 */ }
    await sleep(500);
  }
  throw new Error('无法连接到浏览器调试端口 ' + PORT);
}

class CDP {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); this.logs = []; this.waiters = []; this.mapResponses = []; this.net = []; }
  static async connect(url) {
    const ws = new WebSocket(url);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    const c = new CDP(ws);
    ws.onmessage = ev => {
      const m = JSON.parse(ev.data);
      if (m.id && c.pending.has(m.id)) {
        const { res, rej } = c.pending.get(m.id); c.pending.delete(m.id);
        m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result);
      } else if (m.method === 'Runtime.consoleAPICalled') {
        // 带上调用栈首帧的地址：扩展内容脚本打在页面控制台里的错误据此识别来源
        const fr = m.params.stackTrace && m.params.stackTrace.callFrames && m.params.stackTrace.callFrames[0];
        c.logs.push({ type: m.params.type, text: m.params.args.map(a => a.value ?? a.description ?? '').join(' '), url: (fr && fr.url) || '' });
      } else if (m.method === 'Runtime.exceptionThrown') {
        const d = m.params.exceptionDetails;
        const fr = d.stackTrace && d.stackTrace.callFrames && d.stackTrace.callFrames[0];
        c.logs.push({ type: 'exception', text: (d.exception && (d.exception.description || d.exception.value)) || d.text, url: d.url || (fr && fr.url) || '' });
      } else if (m.method === 'Log.entryAdded') {
        const e = m.params.entry;
        c.logs.push({ type: e.level, text: e.text, url: e.url || '' });
      } else if (m.method === 'Network.requestWillBeSent') {
        // 记账真实发出的请求：有些断言要判"某个资源到底有没有被请求"，
        // performance.getEntriesByType('resource') 会随缓冲区/缓存状态丢条目，
        // 网络层才是事实（线上曾因此假红）。
        c.net.push(m.params.request.url);
      } else if (m.method === 'Network.responseReceived'
        && /api\.map\.baidu\.com/.test(m.params.response.url || '')) {
        // 静态图接口这次到底有没有回话。用来判定"降级"是环境拦住了，
        // 还是接口明明回了 200 却没把图显示出来（后者必须算失败）。
        c.mapResponses.push(m.params.response.status);
      } else if (m.method === 'Fetch.requestPaused' && c.onFetch) {
        c.onFetch(m.params);
      } else if (m.method) {
        // 事件型消息：唤醒对应的事件等待者
        c.waiters = c.waiters.filter(w => {
          if (w.method !== m.method) return true;
          clearTimeout(w.timer);
          w.resolve(m.params);
          return false;
        });
      }
    };
    return c;
  }
  // 等待某个 CDP 事件（如 Page.loadEventFired）
  waitEvent(method, timeout = 20000) {
    return new Promise((resolve) => {
      const w = { method, resolve };
      w.timer = setTimeout(() => {
        this.waiters = this.waiters.filter(x => x !== w);
        resolve(null);
      }, timeout);
      this.waiters.push(w);
    });
  }
  // 导航并等文档真正加载完成。
  // 必须在 eval 之前用：新建 target 初始是 about:blank（opaque origin），
  // 直接 eval 会抛 SecurityError（localStorage 无权限）。
  //
  // ⚠ 不能只等 Page.loadEventFired。站内「切景点/切城市」走的都是 hash 跳转，
  // 属于**同文档导航**，load 事件永远不会再来（Page.navigate 对这类导航也不返回
  // loaderId）：以前每次都干等满 20s 超时才继续，整个套件为此多花约 4 分钟；
  // 更要命的是这段空窗里页面其实早已切换，断言却可能在切换瞬间读到**上一处
  // 景点**的 DOM——「分片失败后打开同片景点能自动重试」偶发假失败就是这么来的。
  // 现在按 loaderId 分流：换文档才等 load，纯 hash 跳转只等地址生效。
  // 20s → 30s：线上慢链路（12-01 实测单页冷启动 13~15s，GitHub Pages 每请求 1.4s）
  // 会偶发在 Page.loadEventFired 之前到期，整轮被"测试异常"中断。期限仍是有界的，
  // 真挂死（页面永远不 load）照样会在 30s 后判红。
  async navigate(url, timeout = 30000) {
    const loaded = this.waitEvent('Page.loadEventFired', timeout);
    const nav = await this.send('Page.navigate', { url, transitionType: 'typed' });
    if (nav && nav.loaderId) {
      await loaded;
    } else {
      // 同文档：等到 location 真的变成目标地址（最多 3s，正常几十毫秒）
      const t0 = Date.now();
      while (Date.now() - t0 < 3000) {
        try {
          const href = await this.eval('location.href');
          if (sameDocUrl(href, url)) break;
        } catch (e) { /* 导航中上下文可能被销毁，下一轮再试 */ }
        await sleep(50);
      }
    }
    await sleep(300);
  }
  send(method, params = {}) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((res, rej) => {
      this.pending.set(id, { res, rej });
      setTimeout(() => { if (this.pending.has(id)) { this.pending.delete(id); rej(new Error('超时: ' + method)); } }, 30000);
    });
  }
  async eval(expr) {
    const r = await this.send('Runtime.evaluate', {
      expression: expr, returnByValue: true, awaitPromise: true, userGesture: true,
    });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + ' ' + JSON.stringify(r.exceptionDetails.exception || {}));
    return r.result.value;
  }
  // 真实按键。不能用 document.dispatchEvent(new KeyboardEvent(...)) 代替：
  // 事件目标是 document 本身时，捕获与冒泡监听按**注册顺序**执行，抢不到先手；
  // 而真实按键的目标是聚焦元素，捕获阶段才会先于详情页的冒泡监听。
  // 「全景里按方向键会不会顺手换掉景点」这类断言必须走这条路径才作数。
  async key(k, code, vk, modifiers = 0) {
    await this.send('Input.dispatchKeyEvent', {
      type: 'keyDown', key: k, code, windowsVirtualKeyCode: vk, modifiers,
    });
    await this.send('Input.dispatchKeyEvent', {
      type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk, modifiers,
    });
  }
}

const results = [];
let CDP_REF = null;              // 失败时顺手打出这一段里的页面异常，省得再写探针复现
let logCursor = 0;
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log((ok ? 'OK   ' : 'FAIL ') + name + (detail ? '  → ' + detail : ''));
  if (!ok && CDP_REF) {
    const errs = CDP_REF.logs.slice(logCursor).filter(l => l.type === 'exception' || l.type === 'error');
    if (errs.length) {
      console.log('     [页面异常] ' + errs.slice(-3).map(e => e.text.slice(0, 160)).join(' | '));
    } else {
      console.log('     [页面无异常] 本轮日志共 ' + CDP_REF.logs.length + ' 条');
    }
  }
  logCursor = CDP_REF ? CDP_REF.logs.length : 0;
}

(async () => {
  const target = await getTarget();
  const cdp = await CDP.connect(target.webSocketDebuggerUrl);
  CDP_REF = cdp;
  await cdp.send('Runtime.enable');
  await cdp.send('Log.enable');
  await cdp.send('Page.enable');
  // 把自己置为前台页面。浏览器实例里可能有多个 target（本次新建的、初始的
  // about:blank、上次跑剩下的），非前台 target 的 rAF 会被节流到约 2 次/秒，
  // 而"星空还在不在流动"这类断言正是量 450ms 内画布有没有变化 —— 一旦被节流，
  // 画布纹丝不动，就会误报"恢复正常动效后星空没动"（还会把前一条"静止"顺带假通过）。
  await cdp.send('Page.bringToFront');
  // 新建 profile 的无头 Edge 起手几十秒里，窗口焦点可能被首启动引导/同步弹窗占着：
  // 页面还可见，但 document.hasFocus()=false —— 弹窗的 rAF 聚焦不生效（焦点留在
  // 背后的卡片）、loading=lazy 的图不开始下载（实测 0/3 解码、0/6 缩略图）。
  // 同实例复跑就全好。这里显式让页面按「已聚焦」跑，不再靠窗口焦点碰运气。
  await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
  await cdp.send('Network.enable');
  // 关掉缓存。对线上站点跑时必须这样，否则 GitHub Pages 的 max-age=600
  // 会让浏览器用上一次的旧模块，测出来一堆"回归"，其实只是缓存。
  await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });

  // 量 rAF 帧率。**必须自带墙钟兜底**：页面被挤到后台时 rAF 可能完全不回调，
  // 纯 rAF 驱动的 Promise 会永远不 resolve，整轮测试挂死在 Runtime.evaluate 上
  // （2026-11-30 实测：一段临时诊断就这么把 168 条断言整轮中断，只剩一行
  // "测试异常: 超时: Runtime.evaluate"）。有兜底时前台照常返回帧数，
  // 后台返回一个很小的数，交给断言如实报"rAF 被节流"。
  const measureRaf = (ms = 300) => cdp.eval(`new Promise(r => {
    let n = 0; const t0 = performance.now(); let done = false;
    const fin = () => { if (!done) { done = true; r(n); } };
    setTimeout(fin, ${ms} + 1500);
    (function f() { n++; performance.now() - t0 < ${ms} ? requestAnimationFrame(f) : fin(); })();
  })`);
  // 百度静态图要求 Referer 在白名单内（线上是 2421755157.github.io），
  // 本地 localhost 必然被拒 → 注入生产域名的 Referer，才能真实验证静态图能否加载。
  //
  // ⚠ 必须用 Fetch 域按 URL 匹配拦截，不能用 Network.setExtraHTTPHeaders：
  //   setExtraHTTPHeaders 会给**所有**请求加上 Referer，
  //   包括本地 index.html 本身 → 导航直接失败成 chrome-error://。
  await cdp.send('Fetch.enable', {
    patterns: [
      { urlPattern: '*api.map.baidu.com*', requestStage: 'Request' },
      // 长介绍分片也要过一道：默认全放行，只在「分片失败可恢复」那条用例里
      // 掐断一次 long-db-N.js，模拟弱网下一次请求被中断。
      { urlPattern: '*long-db-*', requestStage: 'Request' },
      // 简介分片同理：只在「搜索不等整库」那条用例里把请求扣住不放，
      // 用来证明名称命中不依赖这 570KB；另在失败重试用例里掐断一次。
      { urlPattern: '*spot-desc-shard-*', requestStage: 'Request' },
      // 图组分片：只在「失败后占位文案与下次打开重试」那条用例里掐断一次。
      { urlPattern: '*gallery-shard-*', requestStage: 'Request' },
      // 景点卡片图变体（640 宽 WebP）：只在「变体取不到要退回原图」那条用例里掐断。
      { urlPattern: '*img/card/*', requestStage: 'Request' },
      // 详情页封面宽幅变体（3:1 WebP）：只在「变体取不到要退回原图」那条用例里掐断。
      { urlPattern: '*img/detail/*', requestStage: 'Request' },
      // 坐标分片（一省一片）：只在「一次没下到、退避后能重试」那条用例里掐断。
      { urlPattern: '*coords-shard-*', requestStage: 'Request' },
      // 图集第 2/3 格的 360 图床外链：只在「小档取不到退回 720」那条用例里掐断一次。
      { urlPattern: '*qhimgs*.com/dr/*', requestStage: 'Request' },
      // 地区数据（9 个 js/data/*.js）与省/市目录（js/spot-index.js）：只在
      // 「欢迎页不等地区数据」那条用例里扣住，验证停在欢迎页不发请求、聚焦才下目录、
      // 进站遇慢网不渲染空网格。目录先到就能渲染省市两级，景点表单独记数。
      { urlPattern: '*js/data/*', requestStage: 'Request' },
      { urlPattern: '*js/spot-index.js', requestStage: 'Request' },
    ],
  });
  let longBlockIdx = null;   // 要掐断的分片号（掐一次后自动清空）
  let longBlockHits = 0;
  // longHoldIdx：要**扣住不放**的分片号（只用于"分片晚到"那条用例）。
  // 和 longBlockIdx（直接判失败）不同，这里是把请求压在 Fetch 里，
  // 等测试翻到另一处景点之后再放行，模拟"上一处的正文迟到返回"。
  let longHoldIdx = null;
  const longHeld = [];
  const longReqCount = Object.create(null);   // 分片号 → 实际发出的请求次数
  let mapBlockOnce = false;  // 掐断一次静态图请求，验证"接口被拦"时的降级
  let mapBlockHits = 0;
  let mapReqSeen = 0;        // 底图请求次数（含被掐断的），用来验证"不重复发"与"重试真发"
  // 简介分片：descHold 期间只记账不 continue（请求被扣在 Fetch 拦截里），
  // 用来验证"首条搜索结果不等整库"。descReqSeen 统计真正发出的请求数。
  let descHold = false;
  let descReqSeen = 0;
  const descHeld = [];
  // 简介分片：掐断一次后验证「列表重进/下次搜索能重发」，req 按片号计数。
  let descBlockIdx = null;
  let descBlockHits = 0;
  const descReqCount = Object.create(null);
  // 图组分片：同上，掐断一次验证占位文案与下次打开景点自动重试。
  let galleryBlockIdx = null;
  let galleryBlockHits = 0;
  const galleryReqCount = Object.create(null);
  // 卡片图变体：cardBlock 期间全部判失败，用来验证"变体取不到时退回原图"。
  let cardBlock = false;
  let cardFailHits = 0;
  // 详情封面宽幅变体：detailBlock 期间全部判失败，用来验证"退回原图而不是渐变底"。
  let detailBlock = false;
  let detailFailHits = 0;
  // 坐标分片：coordBlockOnce 掐断一次，用来验证"没下到不写死，退避后自动重试"。
  let coordBlockOnce = false;
  let coordReqs = 0;
  // 360 图床外链：cdnFailOnce 掐断一次小档（非 720 档），验证退回 720 不留空框。
  let cdnFailOnce = false;
  let cdnFailHits = 0;
  // 地区数据（9 个 js/data/*.js，183KB）+ 省/市目录（js/spot-index.js，43KB）：
  // dataHold 期间把这两类请求都扣在 Fetch 里不放行，默认全放行。
  let dataHold = false;
  const dataHeld = [];
  let dataReqSeen = 0;      // 两类合计
  let dataFileReqSeen = 0;  // 仅 js/data/*.js（完整景点表）
  let indexReqSeen = 0;     // 仅 js/spot-index.js（省/市目录）
  // 只用于「点进城市时景点表整批失败」用例：9 个 js/data 全部判失败，验证加载态清干净、可重试。
  let dataFail = false;
  let dataFailHits = 0;
  cdp.onFetch = async (params) => {
    try {
      const url = params.request.url || '';
      if (/qhimgs\d*\.com\/dr\//.test(url)) {
        if (cdnFailOnce && !/\/dr\/720_720_\//.test(url)) {
          cdnFailOnce = false;
          cdnFailHits++;
          await cdp.send('Fetch.failRequest', {
            requestId: params.requestId, errorReason: 'ConnectionReset',
          });
          return;
        }
        // 图床外链不放行前不加 Referer（原样转发，保持热链行为）
        await cdp.send('Fetch.continueRequest', { requestId: params.requestId });
        return;
      }
      if (/\/js\/data\/[a-z]+\.js/.test(url) || /\/js\/spot-index\.js(\?|$)/.test(url)) {
        const isIndex = /\/js\/spot-index\.js/.test(url);
        dataReqSeen++;
        if (isIndex) indexReqSeen++; else dataFileReqSeen++;
        if (!isIndex && dataFail) {
          dataFailHits++;
          await cdp.send('Fetch.failRequest', {
            requestId: params.requestId, errorReason: 'ConnectionReset',
          });
          return;
        }
        if (dataHold) { dataHeld.push(params.requestId); return; }
        await cdp.send('Fetch.continueRequest', { requestId: params.requestId });
        return;
      }
      if (/api\.map\.baidu\.com/.test(url)) mapReqSeen++;
      if (/spot-desc-shard-\d+\.js/.test(url)) {
        const di = Number(url.match(/spot-desc-shard-(\d+)\.js/)[1]);
        descReqSeen++;
        descReqCount[di] = (descReqCount[di] || 0) + 1;
        if (descHold) { descHeld.push(params.requestId); return; }
        if (descBlockIdx !== null && di === descBlockIdx) {
          descBlockIdx = null;
          descBlockHits++;
          await cdp.send('Fetch.failRequest', {
            requestId: params.requestId, errorReason: 'ConnectionReset',
          });
          return;
        }
        await cdp.send('Fetch.continueRequest', { requestId: params.requestId });
        return;
      }
      if (/gallery-shard-\d+\.js/.test(url)) {
        const gi = Number(url.match(/gallery-shard-(\d+)\.js/)[1]);
        galleryReqCount[gi] = (galleryReqCount[gi] || 0) + 1;
        if (galleryBlockIdx !== null && gi === galleryBlockIdx) {
          galleryBlockIdx = null;
          galleryBlockHits++;
          await cdp.send('Fetch.failRequest', {
            requestId: params.requestId, errorReason: 'ConnectionReset',
          });
          return;
        }
        await cdp.send('Fetch.continueRequest', { requestId: params.requestId });
        return;
      }
      if (/\/img\/card\//.test(url)) {
        if (cardBlock) {
          cardFailHits++;
          await cdp.send('Fetch.failRequest', {
            requestId: params.requestId, errorReason: 'ConnectionReset',
          });
          return;
        }
        await cdp.send('Fetch.continueRequest', { requestId: params.requestId });
        return;
      }
      if (/\/img\/detail\//.test(url)) {
        if (detailBlock) {
          detailFailHits++;
          await cdp.send('Fetch.failRequest', {
            requestId: params.requestId, errorReason: 'ConnectionReset',
          });
          return;
        }
        await cdp.send('Fetch.continueRequest', { requestId: params.requestId });
        return;
      }
      if (/coords-shard-\d+\.js/.test(url)) {
        coordReqs++;
        if (coordBlockOnce) {
          coordBlockOnce = false;      // 只掐这一次：后面必须能自己恢复
          await cdp.send('Fetch.failRequest', {
            requestId: params.requestId, errorReason: 'ConnectionReset',
          });
          return;
        }
        await cdp.send('Fetch.continueRequest', { requestId: params.requestId });
        return;
      }
      const lm = url.match(/long-db-(\d+)\.js/);
      if (lm) {
        const idx = Number(lm[1]);
        longReqCount[idx] = (longReqCount[idx] || 0) + 1;
        if (longHoldIdx !== null && idx === longHoldIdx) {
          longHeld.push(params.requestId);   // 扣住不放，等测试显式放行
          return;
        }
        if (longBlockIdx !== null && idx === longBlockIdx) {
          longBlockIdx = null;   // 只掐这一次，后面要能恢复
          longBlockHits++;
          await cdp.send('Fetch.failRequest', {
            requestId: params.requestId, errorReason: 'ConnectionReset',
          });
          return;
        }
        await cdp.send('Fetch.continueRequest', { requestId: params.requestId });
        return;
      }
      if (/api\.map\.baidu\.com/.test(url) && mapBlockOnce) {
        mapBlockOnce = false;   // 只掐一次：验证降级后还要能恢复
        mapBlockHits++;
        await cdp.send('Fetch.failRequest', {
          requestId: params.requestId,
          errorReason: 'ConnectionReset',
        });
        return;
      }
      await cdp.send('Fetch.continueRequest', {
        requestId: params.requestId,
        headers: Object.entries({
          ...(params.request.headers || {}),
          Referer: 'https://2421755157.github.io/xiaodong-yyds/',
        }).map(([name, value]) => ({ name, value })),
      });
    } catch (e) { /* target 已关闭 */ }
  };
  // 预置登录态并清掉 hash 记忆，保证每次测试都从干净状态开始
  await cdp.navigate(BASE);
  await cdp.eval(`localStorage.setItem('other-side-wuxi-v1', JSON.stringify({
    user:{name:'测试员',createdAt:Date.now()}, visits:{}, footprints:[], covers:{},
    fortunes:{}, lastTheme:'auto'
  })); localStorage.removeItem('nr_last_nav'); location.hash='';`);
  await cdp.navigate(BASE);
  await sleep(4500);
  cdp.logs.length = 0;   // 清掉导航前的历史日志（Log.enable 会回放旧条目）

  // 0) 首屏加载策略守门
  // three.js gzip 就有 257KB，必须只在「进入 3D 漫游」时才下，否则看一张卡片也要等它。
  // 这里同时守住"静态依赖"和"下载时序"两个层面，防止以后又被顺手 import 回首屏。
  // 注意路径要用相对页面 URL 的 './js/app.js'：
  // 本地服务在根路径，线上在 /xiaodong-yyds/ 子路径。
  // 写死 '/js/app.js' 在线上会 404，而 404 返回的是 HTML ——
  // 正则一条都不匹配，断言反而"通过"（假阳性）。所以必须显式检查 r.ok。
  const staticDeps = await cdp.eval(`fetch('./js/app.js').then(r => {
    if (!r.ok) throw new Error('fetch app.js → HTTP ' + r.status);
    return r.text();
  }).then(t => {
    const bad = [];
    if (/from\\s+['"]three['"]/.test(t)) bad.push('three');
    if (/from\\s+['"]three\\/addons/.test(t)) bad.push('three/addons');
    if (/from\\s+['"]\\.\\/scenes\\.js['"]/.test(t)) bad.push('scenes.js');
    if (/from\\s+['"]\\.\\/roam\\.js['"]/.test(t)) bad.push('roam.js');
    if (/from\\s+['"]\\.\\/panorama\\.js['"]/.test(t)) bad.push('panorama.js');
    return bad.join(',');
  }).catch(e => 'ERROR:' + e.message)`);
  check('首屏不静态依赖 3D 运行时', staticDeps === '', staticDeps || '干净');

  const metaLoaded = await cdp.eval(
    "performance.getEntriesByType('resource').some(r => /scenes-meta\\.js/.test(r.name))");
  check('首屏引入轻量层 scenes-meta.js', metaLoaded === true, String(metaLoaded));

  const threeTiming = await cdp.eval(`(() => {
    const rs = performance.getEntriesByType('resource');
    const app = rs.find(r => /\\/js\\/app\\.js$/.test(r.name));
    const three = rs.find(r => /three\\.module(?:\\.min)?\\.js/.test(r.name));
    if (!app) return 'no-app-entry';
    if (!three) return 'three-lazy';                       // 还没加载：更彻底的按需
    return three.startTime >= app.responseEnd ? 'after-app' : 'blocking';
  })()`);
  check('three 不阻塞首屏（app.js 之后才加载）',
    threeTiming === 'after-app' || threeTiming === 'three-lazy', threeTiming);

  // 景点图库同理：首屏只渲染省份网格（渐变封面），压根不需要 372KB 的景点照片
  const imgDbTiming = await cdp.eval(`(() => {
    const rs = performance.getEntriesByType('resource');
    const app = rs.find(r => /\\/js\\/app\\.js$/.test(r.name));
    const db = rs.find(r => /spot-images-db\\.js|spot-img-shard-\\d+\\.js/.test(r.name));
    if (!db) return 'lazy';
    if (!app) return 'no-app-entry';
    return db.startTime >= app.responseEnd ? 'after-app' : 'blocking';
  })()`);
  check('景点图库不阻塞首屏（按需/预热加载）',
    imgDbTiming === 'after-app' || imgDbTiming === 'lazy', imgDbTiming);

  // 1) 首页渲染
  const cards = await cdp.eval("document.querySelectorAll('.spot-card').length");
  check('首页渲染景点卡片', cards > 0, cards + ' 张');

  // 2) 首页数据条
  const stats = await cdp.eval("document.querySelectorAll('#hero-stats .stat-cell').length");
  check('首页数据条渲染', stats >= 4, stats + ' 项');

  // 2a) 数字必须是构建期算好的真实值（改成 HOME_STATS 后不许再出现"加载中…"）
  const statText = await cdp.eval(
    "[...document.querySelectorAll('#hero-stats .stat-cell b')].map(b => b.textContent).join(' | ')");
  check('首页数据条为确定数字', statText.length > 0 && !/加载中/.test(statText),
    statText);

  // 2b) 省卡封面：必须铺上真实照片并真的解码出来。
  //     只断言"有 img 元素"不够——图片 404 时它照样在，只是空白。
  //     视口外的卡片是 loading=lazy，不会立刻解码，所以按"已解码张数"判定。
  await sleep(1200);
  // 先滑一屏把 loading=lazy 的卡片唤起来，再回到顶部，保证张数不是"只有首屏那几张"
  await cdp.eval("scrollTo(0, 900)");
  await sleep(1400);
  await cdp.eval("scrollTo(0, 0)");
  await sleep(600);
  const provCovRaw = await cdp.eval(`(async () => {
    const imgs = [...document.querySelectorAll('.spot-card .spot-cover img')];
    // 「本地图」= 同源 img/ 下的文件。省封面原本一律在 img/cover/（图搜下载），
    // 2026-11-30 起有 12 张改用本省城市/景点自己的照片（img/baike/，见
    // data/prov_cover_override.json）——去掉图库水印。判据跟着放宽到 img/，
    // 但仍然要求「全部本地、发请求都是 200」，外链与 404 照样红。
    const local = imgs.filter(i => (i.getAttribute('src') || '').startsWith('img/'));
    // 视口外的卡片是 loading=lazy，解码张数取决于窗口大小；
    // 所以再直接取几张图发请求，确认文件本身可取（不是 404）
    const probe = await Promise.all(local.slice(0, 3).map(u =>
      fetch(u.getAttribute('src')).then(r => r.status).catch(() => 0)));
    return JSON.stringify({
      total: imgs.length,
      decoded: imgs.filter(i => i.naturalWidth > 0).length,
      local: local.length,
      probe,
    });
  })()`);
  const provCov = JSON.parse(provCovRaw);
  const probeOk = provCov.probe.length > 0 && provCov.probe.every(s => s === 200);
  check('省卡封面是真实照片',
    provCov.total >= 30 && provCov.local >= 30 && provCov.decoded >= 4 && probeOk,
    `${provCov.decoded}/${provCov.total} 已解码，${provCov.local} 张本地图，请求状态 ${provCov.probe.join('/')}`);

  // 2b-0) 省卡封面走 WebP 变体，且按设备像素选档（srcset）。
  //       卡片在 2x 屏只占 560~600 设备像素；改之前第一屏 20 张省封面 1.2MB。
  //       2026-12 起每张变体有两档：640（2x 屏）与 320（1x 屏），前端只写
  //       srcset/sizes，由浏览器挑。判据用「单张均值」而不是总字节：视口大小
  //       会决定 lazy 加载几张（34 张还是 8 张），均值才和窗口无关。
  //       前值是 63KB/张，640 档 33KB/张，320 档约 8KB/张。
  //       · src（640 档）必须还是 WebP、均值 ≤45KB —— 谁把 cover-db.js 换回
  //         原图（跑旧版 build_covers 就会），或者把大档删了，这条立刻红；
  //       · 默认 1x 视口下浏览器必须真的选中 320 档（currentSrc），而且是
  //         字节真的降下来，不是只写了个 srcset 却没人用。
  const coverStats = () => cdp.eval(`(async () => {
    const imgs = [...document.querySelectorAll('.spot-card .spot-cover img')];
    const srcs = [...new Set(imgs.map(i => i.getAttribute('src')).filter(Boolean))];
    const cur = imgs.map(i => i.currentSrc || '').filter(Boolean);
    const size = u => fetch(u).then(r => r.ok ? r.blob() : null)
      .then(b => (b ? b.size : 0)).catch(() => 0);
    const bigSizes = await Promise.all(srcs.map(size));
    const curSizes = await Promise.all([...new Set(cur)].map(size));
    const sum = a => a.reduce((x, y) => x + y, 0);
    return JSON.stringify({
      n: srcs.length,
      webp: srcs.filter(s => /\\.webp$/.test(s)).length,
      avg: srcs.length ? Math.round(sum(bigSizes) / srcs.length / 1024) : 0,
      max: Math.round(Math.max(0, ...bigSizes) / 1024),
      curN: cur.length,
      curSmall: cur.filter(u => /-320\\.webp$/.test(u)).length,
      curAvg: cur.length ? Math.round(sum(curSizes) / cur.length / 1024) : 0,
      hasBoth: imgs.filter(i => {
        const s = i.getAttribute('srcset') || '';
        return /320w/.test(s) && /640w/.test(s) && i.getAttribute('sizes');
      }).length,
    });
  })()`);
  const coverBudget = JSON.parse(await coverStats());
  check('省卡封面是 WebP 变体（首屏图片字节砍半）',
    coverBudget.n >= 30 && coverBudget.webp === coverBudget.n
      && coverBudget.avg <= 45 && coverBudget.max <= 140,
    `${coverBudget.webp}/${coverBudget.n} 张 WebP，均值 ${coverBudget.avg}KB，最大 ${coverBudget.max}KB`);

  // 2b-0a) 1x 屏必须取 320 档。无头 Edge 的默认 devicePixelRatio 跟着宿主屏幕走
  //        （本机是 2），所以这里显式钉 1 再换一次文档 —— 实测只改 DPR 不重载，
  //        浏览器不会重新跑 srcset 选档（currentSrc 一直是原来那张）。
  //        钉的是"1x 屏这个场景"，不是"当前机器"，换机器跑也一样。
  await cdp.send('Emulation.setDeviceMetricsOverride',
    { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await cdp.navigate(BASE.replace(/\/$/, '') + '/?dpr1=' + Date.now());
  await waitFor(async () => (await cdp.eval(
    "document.querySelectorAll('.spot-card .spot-cover img').length")) >= 30, 15000);
  await sleep(1500);
  const cover1x = JSON.parse(await coverStats());
  check('省卡封面按设备像素选档：1x 屏取 320 档，字节降到四分之一',
    cover1x.curN >= 4 && cover1x.hasBoth === cover1x.n
      && cover1x.curSmall === cover1x.curN
      && cover1x.curAvg > 0 && cover1x.curAvg <= cover1x.avg * 0.5,
    `${cover1x.hasBoth}/${cover1x.n} 张带 srcset+sizes，1x 屏实取 320 档 `
      + `${cover1x.curSmall}/${cover1x.curN} 张，`
      + `实下均值 ${cover1x.curAvg}KB（640 档 ${cover1x.avg}KB）`);

  // 2b-0b) 同一批卡片在 2x 屏上必须回到 640 档 —— 选档不能把高清屏也拖成 320。
  await cdp.send('Emulation.setDeviceMetricsOverride',
    { width: 1280, height: 900, deviceScaleFactor: 2, mobile: false });
  await cdp.navigate(BASE.replace(/\/$/, '') + '/?dpr2=' + Date.now());
  await waitFor(async () => (await cdp.eval(
    "document.querySelectorAll('.spot-card .spot-cover img').length")) >= 30, 15000);
  await sleep(1500);
  const cover2x = JSON.parse(await coverStats());
  check('省卡封面在 2x 屏仍取 640 档（高清屏不被降级）',
    cover2x.curN >= 4 && cover2x.curSmall === 0 && cover2x.curAvg >= cover2x.avg * 0.7,
    `2x 屏实取 320 档 ${cover2x.curSmall}/${cover2x.curN} 张，实下均值 ${cover2x.curAvg}KB`
      + `（640 档 ${cover2x.avg}KB）`);

  // 量完把视口交还给宿主的默认值，并重新载入一次，后面的用例照旧跑在默认 DPR 上
  await cdp.send('Emulation.clearDeviceMetricsOverride');
  await cdp.navigate(BASE.replace(/\/$/, '') + '/?dprx=' + Date.now());
  await waitFor(async () => (await cdp.eval(
    "document.querySelectorAll('.spot-card .spot-cover img').length")) >= 30, 15000);
  await sleep(1200);

  // 2b-1) 省网格上不该下过景点图库（122KB）。
  //       省卡封面走 img/cover/，图库的预热点在城市层（renderNav 的 city 分支）。
  //       这条必须在 2c 之前量：2c 会按 Enter 进一次省再退回来，那时预热就开始了。
  //       等 idle 回调（timeout 4s）已经落定 —— 此时距加载完成已有十几秒。
  const imgDbAtProv = await cdp.eval(
    "performance.getEntriesByType('resource').some(r => /spot-images-db\\.js|spot-img-shard-\\d+\\.js/.test(r.name))");
  check('省网格不预下景点主图库（整库/省片都不拉，留到城市层）', imgDbAtProv === false,
    '已请求=' + imgDbAtProv);

  // 2c) 键盘可达性：卡片是 div，必须显式给 role/tabindex，否则 Tab 直接跳过整个网格
  const kbRaw = await cdp.eval(`(async () => {
    const c = document.querySelector('.spot-card');
    c.focus();
    const focused = document.activeElement === c;
    const role = c.getAttribute('role');
    const tab = c.tabIndex;
    c.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await new Promise(r => setTimeout(r, 1000));
    const crumb = ((document.querySelector('#breadcrumb') || {}).textContent || '').trim();
    const back = document.querySelector('#breadcrumb a[data-go="prov"]');
    if (back) back.click();
    await new Promise(r => setTimeout(r, 900));
    return JSON.stringify({ focused, role, tab, crumb });
  })()`);
  const kb = JSON.parse(kbRaw);
  check('卡片可键盘操作（Enter 进入下一层）',
    kb.focused && kb.role === 'button' && kb.tab === 0 && kb.crumb.includes('›'),
    `focus=${kb.focused} role=${kb.role} tab=${kb.tab} 面包屑="${kb.crumb}"`);

  // 2d) 省卡正文必须是手写的那一句，不是维基行政首段。
  //     省份文案原先优先取 region-desc-db.js 的维基首段（"北京市，简称「京」，旧称
  //     「北平」，是中华人民共和国首都及直辖市，也是中国的政治…"），手写的
  //     "燕赵大地，承德避暑与北戴河听涛。"只当兜底 —— 34 张省卡于是全成了被截到
  //     40 字、断在半句上的套话，和城市卡的"东方威尼斯，园林之城。"两种风格；
  //     进省前还得先等这份 9KB 库到货才画得出卡片。
  const provCopyRaw = await cdp.eval(`(() => {
    const body = [...document.querySelectorAll('.spot-card .spot-body p')]
      .map(p => (p.textContent || '').trim());
    return JSON.stringify({
      n: body.length,
      empty: body.filter(t => !t).length,
      boring: body.filter(t => /简称|中华人民共和国|地处|下辖|总面积/.test(t)),
      cut: body.filter(t => !t.endsWith('。') || t.includes('…')),
      sample: body[0] || '',
    });
  })()`);
  const pc = JSON.parse(provCopyRaw);
  check('省卡正文是手写的一句，不是维基行政首段',
    pc.n >= 30 && pc.empty === 0 && pc.boring.length === 0 && pc.cut.length === 0,
    `${pc.n} 张，空 ${pc.empty}，套话 ${pc.boring.length}，截断 ${pc.cut.length}，例："${pc.sample}"`);

  // 2e) 从省份层退回全国，横幅要跟着回正。
  //     全国那一档的文案原先只写在 renderHome() 里，而面包屑点「全国」走的是
  //     renderNav() —— 34 张省卡已经铺开，标题却还留着上个省的"北京 · 1 市"。
  const heroBackRaw = await cdp.eval(`(() => {
    const line = document.getElementById('hero-line');
    const crumb = (document.getElementById('breadcrumb').textContent || '').trim();
    const rs = performance.getEntriesByType('resource').map(r => r.name);
    return JSON.stringify({
      crumb,
      text: (line ? line.innerText : '').replace(/\\n/g, ' | '),
      lines: (line ? line.innerText : '').split('\\n').filter(Boolean).length,
      regionDb: rs.some(u => /region-desc-db\.js/.test(u)),
    });
  })()`);
  const hb = JSON.parse(heroBackRaw);
  // 判据用行数：全国那句是「两行告白 + 一行统计」共三行，省/市层级只有两行
  // （"北京 · 1 市" / "江苏 苏州 · 12 处风景"）。不去比对文案，改了词也不会误红。
  check('退回全国横幅回正（不是留着上个省的层级行）',
    hb.crumb === '全国' && /已收录/.test(hb.text) && hb.lines === 3,
    `面包屑="${hb.crumb}" 行数=${hb.lines} 横幅="${hb.text}"`);
  check('省份文案不再拉 region-desc-db.js', hb.regionDb === false,
    '已请求=' + hb.regionDb);

  // 地址栏层级（#/省 = 1，#/省/市 = 2）。用它判断"真的进到下一层了"，
  // 比 sleep 固定毫秒可靠 —— 线上首屏要等图库，固定等待会偶发失败。
  const hashDepth = () => cdp.eval(
    "decodeURIComponent(location.hash).replace(/^#\\/?/,'').split('/').filter(Boolean).length");
  const waitDepth = n => waitFor(async () => (await hashDepth()) >= n, 12000);

  // 3) 省卡 → 城市列表（直辖市只有 1 个市属正常，故只断言 >0）
  await cdp.eval("document.querySelector('.spot-card').click()");
  await waitDepth(1);
  const cityCards = await cdp.eval("document.querySelectorAll('.spot-card').length");
  check('点击省卡进入城市列表', cityCards > 0, cityCards + ' 张');
  const hash1 = await cdp.eval("location.hash");
  check('URL hash 同步', !!hash1 && hash1.startsWith('#/'), hash1);

  // 3a) 城市卡的文案来自省市简介库，仍然用不上 590KB 的景点简介库。
  //     它以前在进站那一刻就被拉下来，到货后把同样的省卡原样重绘一遍。
  const descDbAtCity = await cdp.eval(
    "performance.getEntriesByType('resource').some(r => /spot-desc-(db|shard-\\d+)\\.js/.test(r.name))");
  check('城市层不拉景点简介（分片也不拉）', descDbAtCity === false, '已拉=' + descDbAtCity);

  // 3b) 图库的预热点就在城市层：再点一次就是景点列表，那一屏要用它画主图。
  //     等 idle 回调（timeout 4s）落下来，别用固定 sleep 猜。
  const imgDbAtCity = await waitFor(async () => cdp.eval(
    "performance.getEntriesByType('resource').some(r => /spot-img-shard-\\d+\\.js/.test(r.name))"), 8000);
  check('进入城市层后开始预热本省主图分片（下一层画主图要用）', imgDbAtCity === true,
    '已请求=' + imgDbAtCity);
  const imgShardAtCity = JSON.parse(await cdp.eval(`(() => {
    const rs = performance.getEntriesByType('resource');
    const sh = rs.filter(r => /spot-img-shard-\\d+\\.js/.test(r.name));
    return JSON.stringify({
      n: sh.length,
      kb: Math.round(sh.reduce((s, r) => s + (r.transferSize || r.encodedBodySize || 0), 0) / 1024 * 10) / 10,
      full: rs.some(r => /spot-images-db\\.js/.test(r.name)),
    });
  })()`));
  check('城市层只预热本省一片主图分片（≤16KB，不再整库 123KB）',
    imgShardAtCity.n === 1 && !imgShardAtCity.full && imgShardAtCity.kb <= 16,
    `分片 ${imgShardAtCity.n} 个 / ${imgShardAtCity.kb}KB，整库=${imgShardAtCity.full}`);

  // 4) 城市卡 → 景点列表
  await cdp.eval("document.querySelector('.spot-card').click()");
  await waitDepth(2);
  const spotCards = await cdp.eval("document.querySelectorAll('.spot-card').length");
  check('点击市卡进入景点列表', spotCards > 0, spotCards + ' 张');

  // 4a) 到了景点层才该拉简介，而且只拉「当前这一省」那一片（一省一片，6~40KB），
  //     不是整库 680KB。整库只有搜索的正文匹配才用得上。
  //     卡片摘要判据用长度：手写兜底简介全部 ≤29 字（1891 处里只有 1 处到 30 字），
  //     词条首段截到 44 字，所以 ≥30 字基本只可能来自库里。
  const descShape = `(() => {
    const all = performance.getEntriesByType('resource');
    const rs = all.filter(r => /spot-desc-shard-\\d+\\.js/.test(r.name));
    return JSON.stringify({
      shards: rs.length,
      bytes: rs.reduce((s, r) => s + (r.transferSize || r.encodedBodySize || 0), 0),
      full: all.some(u => /spot-desc-db\\.js/.test(u.name)),
    });
  })()`;
  const descAtSpotRaw = await waitFor(async () => {
    const o = JSON.parse(await cdp.eval(descShape));
    if (!o.shards) return null;
    const r = await cdp.eval(`(() => {
      const ds = [...document.querySelectorAll('#spot-grid .spot-card p')].map(p => p.textContent.trim());
      return JSON.stringify({ n: ds.length, ge30: ds.filter(d => d.length >= 30).length,
        first: ds[0] || '' });
    })()`);
    const d = JSON.parse(r);
    return d.n > 0 && d.ge30 >= Math.ceil(d.n * 0.6) ? r : null;
  }, 15000);
  const dsp = descAtSpotRaw ? JSON.parse(descAtSpotRaw) : { n: 0, ge30: 0, first: '' };
  check('景点层才拉简介，卡片摘要换成词条原文',
    !!descAtSpotRaw && dsp.ge30 >= Math.ceil(dsp.n * 0.6),
    `${dsp.ge30}/${dsp.n} 条为词条原文，首条：${dsp.first.slice(0, 20)}`);

  const shardNow = JSON.parse(await cdp.eval(descShape));
  check('景点层只拉当前省那一片简介（不下整库，单片 ≤56KB）',
    shardNow.shards === 1 && shardNow.full === false
      && shardNow.bytes > 0 && shardNow.bytes <= 56 * 1024,
    `分片请求 ${shardNow.shards} 个，${(shardNow.bytes / 1024).toFixed(1)}KB，整库已拉=${shardNow.full}`);

  const imgDbLoaded = await cdp.eval(
    "performance.getEntriesByType('resource').some(r => /spot-img-shard-\\d+\\.js/.test(r.name))");
  check('进入景点层后主图分片已加载', imgDbLoaded === true, String(imgDbLoaded));

  // 图片必须真的解码出来（naturalWidth>0），而不只是 src 有值。
  // 这条是本轮的关键回归点：Wikimedia 域名在国内不可达时，
  // src 看着正常、图片却全是空白，只有 naturalWidth 能测出来。
  await sleep(2500);
  const imgReal = await cdp.eval(`(() => {
    const imgs = [...document.querySelectorAll('.spot-card img')].filter(i => i.src && !i.src.startsWith('data:'));
    const loaded = imgs.filter(i => i.naturalWidth > 0);
    return JSON.stringify({ total: imgs.length, loaded: loaded.length,
      host: imgs[0] ? new URL(imgs[0].src).host : '', sample: loaded[0] ? loaded[0].naturalWidth : 0 });
  })()`);
  const ir = JSON.parse(imgReal);
  check('景点封面图片真实解码', ir.total > 0 && ir.loaded > 0,
    `${ir.loaded}/${ir.total} 张 ${ir.sample}px @ ${ir.host}`);

  // 5) 景点卡 → 详情弹窗（用户反馈打不开的地方）
  //    先聚焦卡片再点，模拟键盘用户，顺便记录"打开者"，供后面验证焦点归还
  const opener = await cdp.eval(`(() => {
    const c = document.querySelector('.spot-card');
    c.focus();
    return c.querySelector('h3').textContent;
  })()`);
  // 从这一刻起的网络请求单独记一段，下面判"图组只拉本省那片"用网络层而不是
  // performance 条目：后者受资源时序缓冲区与缓存状态影响，线上偶发读不到某条，
  // 会让断言假红（同一份代码本地全绿、线上连红两次）。
  const netMarkAtSpot = cdp.net.length;
  // 判「打开了」不能只看 hidden=false：上一处详情如果还没关严（或关闭事件迟到），
  // 弹窗本来就是可见的，一次被吃掉的点击会让后面所有详情断言读到别人的内容
  // （实测后果：焦点留在卡片上、图组 0/3 解码、同城缩略图 0/6）。
  // 所以要等「标题换成我刚点的那一处」；等不到就再点一次，并在结果里说明是第几次生效。
  const modalIsThis = `(() => {
    const m = document.getElementById('intro-modal');
    const n = document.getElementById('intro-name');
    return (!m.hidden && n && n.textContent === ${JSON.stringify(opener)}) ? 1 : 0;
  })()`;
  const clickSpot = () => cdp.eval("document.querySelector('.spot-card').click()");
  await clickSpot();
  let modalOpen = await waitFor(async () => (await cdp.eval(modalIsThis)) === 1, 8000);
  let clickedTwice = false;
  if (!modalOpen) {
    clickedTwice = true;
    await clickSpot();
    modalOpen = await waitFor(async () => (await cdp.eval(modalIsThis)) === 1, 8000);
  }
  check('点击景点打开详情弹窗', modalOpen === true,
    'hidden=' + (await cdp.eval("document.getElementById('intro-modal').hidden"))
      + '，标题=' + (await cdp.eval("document.getElementById('intro-name').textContent"))
      + (clickedTwice ? '（第一次点击被上一处的迟到关闭吃掉，第二次才生效）' : ''));

  // 5b) 详情页的简介来自「该省那一片」，不该为了一个景点把 680KB 整库拖下来
  //     （这一句 await 就压在用户点下去到弹窗出现之间）
  const detailShape = await cdp.eval(`(() => {
    const rs = performance.getEntriesByType('resource').map(r => r.name);
    return JSON.stringify({
      len: (document.getElementById('intro-desc').textContent || '').trim().length,
      shards: rs.filter(u => /spot-desc-shard-\\d+\\.js/.test(u)).length,
      full: rs.some(u => /spot-desc-db\\.js/.test(u)),
    });
  })()`);
  const dshape = JSON.parse(detailShape);
  check('详情页简介来自本省分片（没为一条简介下整库）',
    dshape.len > 20 && dshape.full === false && dshape.shards === 1,
    `简介 ${dshape.len} 字，分片 ${dshape.shards} 个，整库已拉=${dshape.full}`);

  // 5a) 对话框语义 + 焦点进入
  //     没有这些，读屏软件把弹窗当普通 div，Tab 也还在背后的卡片上走
  //     焦点迁移是弹窗 open 之后才做的（要等 inert 时序），等它落定再读，
  //     否则量到的是"还在卡片上"这个中间态。
  await waitFor(async () => (await cdp.eval(
    "document.getElementById('intro-modal').contains(document.activeElement)")) === true, 4000);
  const dlgRaw = await cdp.eval(`(() => {
    const m = document.getElementById('intro-modal');
    const a = document.activeElement;
    return JSON.stringify({
      role: m.getAttribute('role'),
      ariaModal: m.getAttribute('aria-modal'),
      labelled: m.getAttribute('aria-labelledby'),
      named: !!(m.getAttribute('aria-labelledby') || m.getAttribute('aria-label')),
      inside: m.contains(a),
      focus: a ? (a.id || a.className || a.tagName) : '',
    });
  })()`);
  const dlg = JSON.parse(dlgRaw);
  check('详情弹窗是标准对话框且焦点已进入',
    dlg.role === 'dialog' && dlg.ariaModal === 'true' && dlg.named && dlg.inside,
    `role=${dlg.role} aria-modal=${dlg.ariaModal} labelled=${dlg.labelled} 焦点=${dlg.focus}`);
  const desc = await cdp.eval("(document.getElementById('intro-desc')||{}).textContent || ''");
  check('详情有简介文本', desc.length > 8, desc.slice(0, 36) + '…');
  const galImgs = await cdp.eval("document.querySelectorAll('#intro-gallery figure img').length");
  check('图集渲染 3 格', galImgs === 3, galImgs + ' 格');
  const src = await cdp.eval("(document.querySelector('#intro-gallery img')||{}).src || ''");
  check('图集首图为真实图片', src.startsWith('http'), src.slice(0, 58));
  // 图组以前混着 wikimedia（国内打不开）和 1.2MB 原图，现在必须全是
  // 可缩放地址或同源本地图
  const galRaw = await cdp.eval(`(() => {
    const imgs = [...document.querySelectorAll('#intro-gallery figure img')];
    return JSON.stringify(imgs.map(i => i.getAttribute('src') || ''));
  })()`);
  const galUrls = JSON.parse(galRaw);
  // data: 是占位图，属于合法兜底（景点图不足 3 张时），不算违规
  const badSrc = galUrls.filter(u => u && !u.startsWith('data:') && !u.startsWith('img/') && !u.includes('/dr/'));
  check('图组地址均已缩放/同源', badSrc.length === 0,
    badSrc.length ? badSrc[0].slice(0, 56) : galUrls.length + ' 张合规');
  const decoded = await waitFor(async () => {
    const n = await cdp.eval(
      "[...document.querySelectorAll('#intro-gallery figure img')].filter(i=>i.naturalWidth>0).length");
    return n >= 2 ? n : 0;
  }, 12000);
  check('图组图片真实解码', decoded >= 2, decoded + '/3 张已解码');

  // 5c) 图组只拉「本省」那一片。
  //     以前整库 292KB（1873 处景点的图组）一次性懒加载 —— 为了图集第 2/3 格
  //     那两张 720px 缩略图，先把全国的图组拖下来。
  //     现在一省一片（tools/shard_gallery.py）：单片 1~16KB。
  //     同时守住「整库不能再被拉一次」—— 有人把 import 改回去，这里立刻红。
  //
  //     判据取「点开这处景点之后真实发出的请求」（CDP 网络层）。
  //     原实现读 performance.getEntriesByType('resource')：那个缓冲区会随条目数
  //     与缓存状态丢记录，线上跑两次都读不到 gallery-shard-N.js（本地全绿），
  //     是判据不稳，不是真下了整库——已用网络层交叉验证过。
  const netSinceSpot = cdp.net.slice(netMarkAtSpot)
    .filter(u => /gallery-shard-\d+\.js/.test(u) || /spot-gallery-db\.js/.test(u));
  const netShards = netSinceSpot.filter(u => /gallery-shard-\d+\.js/.test(u)).map(u => u.split('/').pop());
  const netFull = netSinceSpot.some(u => /spot-gallery-db\.js/.test(u));
  const galShardRaw = await cdp.eval(`(async () => {
    const m = await import('./js/gallery-shard-map.js');
    const prov = decodeURIComponent(location.hash).replace(/^#\\/?/, '').split('/')[0];
    return JSON.stringify({ prov, want: m.GALLERY_SHARD_OF[prov] });
  })()`);
  const gs = JSON.parse(galShardRaw);
  check('图组只拉本省那一片（没为 3 张缩略图下整库）',
    netFull === false && netShards.length === 1 && netShards[0] === 'gallery-shard-' + gs.want + '.js',
    `${gs.prov} → 片${gs.want}，请求 ${netShards.join('、') || '无'}，整库已拉=${netFull}`);

  // 5c-2) 坐标 / 全景也只拉本省那一片。
  //       以前详情页要整库下 coords-db.js 64KB + panorama-db.js 26KB（gzip 19+7KB），
  //       只为了眼前这一处的一条坐标、一条全景按钮。现在按省分片（tools/shard_detail_db.py），
  //       一省一片 0.4~4KB；同样守「整库文件一个字节都不再请求」。
  const wantShard = JSON.parse(await cdp.eval(`(async () => {
    const a = await import('./js/coords-shard-map.js');
    const b = await import('./js/panorama-shard-map.js');
    const prov = decodeURIComponent(location.hash).replace(/^#\\/?/, '').split('/')[0];
    return JSON.stringify({ prov, c: a.COORD_SHARD_OF[prov], p: b.PANORAMA_SHARD_OF[prov] });
  })()`));
  const shardHits = re => cdp.net.slice(netMarkAtSpot)
    .filter(u => re.test(u)).map(u => u.split('/').pop());
  await waitFor(() => {
    const c = shardHits(/coords-shard-\d+\.js/);
    const p = shardHits(/panorama-shard-\d+\.js/);
    return (!Number.isInteger(wantShard.c) || c.length >= 1)
      && (!Number.isInteger(wantShard.p) || p.length >= 1);
  }, 8000);
  await sleep(150);   // 留出暴露"重复请求"的时间
  const coordHits = shardHits(/coords-shard-\d+\.js/);
  const panoHits = shardHits(/panorama-shard-\d+\.js/);
  const detailNet = cdp.net.slice(netMarkAtSpot);
  const coordFullHit = detailNet.some(u => /coords-db\.js/.test(u));
  const panoFullHit = detailNet.some(u => /panorama-db\.js/.test(u));
  const wantCoord = Number.isInteger(wantShard.c) ? ['coords-shard-' + wantShard.c + '.js'] : [];
  const wantPano = Number.isInteger(wantShard.p) ? ['panorama-shard-' + wantShard.p + '.js'] : [];
  check('坐标只拉本省那一片（没为小地图下整库 64KB）',
    coordFullHit === false
      && coordHits.length === wantCoord.length
      && coordHits.every((x, i) => x === wantCoord[i]),
    `${wantShard.prov} → 片${wantShard.c}，请求 ${coordHits.join('、') || '无'}，整库已拉=${coordFullHit}`);
  check('全景只拉本省那一片（没为全景按钮下整库 26KB）',
    panoFullHit === false
      && panoHits.length === wantPano.length
      && panoHits.every((x, i) => x === wantPano[i]),
    `${wantShard.prov} → 片${wantShard.p}，请求 ${panoHits.join('、') || '无'}，整库已拉=${panoFullHit}`);

  // 上一处 / 下一处：详情页里直接翻同城景点
  const beforeName = await cdp.eval("document.getElementById('intro-name').textContent");
  const stepVisible = await cdp.eval("!document.getElementById('intro-next').hidden");
  check('详情页有上一处/下一处', stepVisible === true, 'visible=' + stepVisible);
  await cdp.eval("document.getElementById('intro-next').click()");
  const afterName = await waitFor(async () => {
    const n = await cdp.eval("document.getElementById('intro-name').textContent");
    return n && n !== beforeName ? n : 0;
  }, 6000);
  check('点击下一处切换到同城另一景点', !!afterName,
    beforeName + ' → ' + (afterName || '(未变)'));
  await cdp.eval("document.getElementById('intro-prev').click()");
  const backName = await waitFor(async () => {
    const n = await cdp.eval("document.getElementById('intro-name').textContent");
    return n === beforeName ? n : 0;
  }, 6000);
  check('点上一处能回到原景点', backName === beforeName, backName || '(未回)');
  const related = await cdp.eval("document.querySelectorAll('#intro-related .rel-item').length");
  check('相关推荐渲染', related >= 1, related + ' 项');

  // 5a-2)「同城别处」那 6 个格子只有 104×78（2x 屏 208×156），却一直去下
  //       getSpotCover() 的 800px 原图：单张 32~118KB，一屏 404KB，占详情弹窗
  //       图片字节的六成。2026-12-02 起走 img/thumb/...@240.webp（~8KB/张）。
  //       这里量的是**真实传输字节**（transferSize），不是看地址像不像。
  //
  //       先把这一排滚进视口：它排在历史沿革之后（实测距弹窗顶部 1800px 上下，
  //       而视口只有 450px），图片是 loading=lazy —— 不滚过去就不会开始下载，
  //       currentSrc 一直为空，量到的自然是 0 张。这条断言守的是"缩略图不是原图"，
  //       不该赌浏览器懒加载的那 1250px 边距（布局长一行就会翻红）。
  await cdp.eval(`(() => {
    const row = document.querySelector('#intro-related .rel-row');
    if (row) row.scrollIntoView({ block: 'center' });
  })()`);
  await waitFor(async () => {
    const n = await cdp.eval("([...document.querySelectorAll('#intro-related img')].filter(i => i.naturalWidth > 0).length)");
    return n >= 6 ? n : 0;
  }, 8000);
  const relThumbs = JSON.parse(await cdp.eval(`(() => {    const sz = {};
    performance.getEntriesByType('resource').forEach(e => { sz[e.name] = e.transferSize || e.encodedBodySize || 0; });
    const imgs = [...document.querySelectorAll('#intro-related img')];
    const real = imgs.filter(i => i.currentSrc && !i.currentSrc.startsWith('data:'));
    const bad = real.filter(i => !/\\/img\\/thumb\\/|\\/dr\\/240_240_\\//.test(i.currentSrc));
    const kb = real.reduce((a, i) => a + (sz[i.currentSrc] || 0), 0) / 1024;
    return JSON.stringify({ n: imgs.length, real: real.length, bad: bad.length,
      kb: Math.round(kb), maxW: Math.max(0, ...real.map(i => i.naturalWidth)) });
  })()`));
  check('「同城别处」走 240px 缩略图（104×78 的格子不下 800px 原图）',
    relThumbs.real >= 1 && relThumbs.bad === 0 && relThumbs.maxW <= 240,
    `${relThumbs.real}/${relThumbs.n} 张有图，非缩略图 ${relThumbs.bad} 张，最大宽 ${relThumbs.maxW}px`);
  check('六张缩略图合计不到 80KB（原为 404KB）',
    relThumbs.kb > 0 && relThumbs.kb <= 80,
    relThumbs.kb + 'KB');
  const srcLink = await cdp.eval("(document.querySelector('#intro-source a')||{}).href || ''");
  check('来源标注链接', srcLink.includes('baike.baidu.com'), srcLink ? '有' : '无（该景点无真实简介时隐藏）');

  // 5b) 历史沿革长介绍（按省分片，按需加载）
  //     这里以前是 sleep(1200) 后直接读文本：本地（0ms RTT）够用，线上不够。
  //     本机到 GitHub Pages 边缘实测 1.4s/请求，long-db-N.js 落地要 2s 上下，
  //     读到的就是"区块已显示、正文还是空"——把"还没到"当成了"没有"。
  //     等状态，不猜时间（与全局 waitFor 的理由一致）。
  const histText = await waitFor(async () => {
    const t = await cdp.eval("(document.getElementById('hist-text')||{}).textContent || ''");
    return t.length > 60 ? t : null;
  }, 9000) || await cdp.eval("(document.getElementById('hist-text')||{}).textContent || ''");
  const histVisible = await cdp.eval("!document.getElementById('intro-history').hidden");
  check('历史沿革区块显示', histVisible === true, 'hidden=' + histVisible);
  check('历史沿革有内容', histText.length > 60, histText.length + ' 字：' + histText.slice(0, 30) + '…');
  const histTitle = await cdp.eval("(document.getElementById('hist-title')||{}).textContent || ''");
  check('区块标题正确', histTitle.includes('来历') || histTitle.includes('历史'), histTitle);
  // 5b-1) 历史沿革只拉「本市」那一片（一市一片，单片 188B~30KB / 中位 4KB）。
  //       粒度演变：首字 8 片（213~411KB）→ 一省一片（最大 138KB，但江苏 96KB
  //       只为看中山陵那几百字）→ 一市一片（南京 18KB）。
  //       片号来自 js/long-shard-map.js 的「省|市」键，这里顺带验证「映射表能加载
  //       且指得对」——表错一位，那一市的历史沿革会请求成功但一条都没有。
  const longShape = await cdp.eval(`(async () => {
    const rs = performance.getEntriesByType('resource').map(r => r.name)
      .filter(u => /long-db-\\d+\\.js/.test(u));
    const m = await import('./js/long-shard-map.js');
    const parts = decodeURIComponent(location.hash).replace(/^#\\/?/, '').split('/');
    const key = parts[0] + '|' + parts[1];
    return JSON.stringify({ req: rs.map(u => u.split('/').pop()), key,
      want: m.LONG_SHARD_OF[key], n: rs.length });
  })()`);
  const ls = JSON.parse(longShape);
  check('历史沿革只拉本市那一片',
    ls.n === 1 && ls.req[0] === 'long-db-' + ls.want + '.js',
    `${ls.key} → 片${ls.want}，实际请求 ${ls.req.join('、') || '无'}`);

  // 5b-2) 有真实长文时，模板化的「详细解说」应让位给真实史料
  // （expandDesc 的模板文案对所有景点都一样，会稀释真实内容）
  const detailTpl = await cdp.eval("(document.getElementById('intro-detail')||{}).dataset ? document.getElementById('intro-detail').dataset.tpl : 'x'");
  const detailText = await cdp.eval("(document.getElementById('intro-detail')||{}).textContent || ''");
  if (histVisible) {
    check('有真实长文时模板解说让位', detailTpl !== '1' || detailText.length === 0,
      'tpl=' + JSON.stringify(detailTpl) + ' len=' + detailText.length);
  } else {
    check('无长文时保留模板解说', detailTpl === '1' || detailText.length > 0,
      'tpl=' + JSON.stringify(detailTpl) + ' len=' + detailText.length);
  }

  // 5b-3) 懒加载库统一走 lazyDB：简介库加载后 get() 应可用
  // 用 BASE 拼绝对 URL：嵌套 import() 的基准是模块自身 URL，
  // 相对路径在本地与线上部署下解析结果不同
  const LAZY_BASE = BASE.replace(/\/$/, '') + '/js/';
  const lazyOk = await cdp.eval(
    `import(${JSON.stringify(LAZY_BASE + 'lazy-db.js')}).then(m=>{`
    + `const d=m.lazyDB(()=>import(${JSON.stringify(LAZY_BASE + 'spot-desc-db.js')}),x=>x.SPOT_DESC_DB);`
    + "return d.load().then(()=>d.ready() && typeof d.get('故宫')==='string');})");
  check('lazyDB 统一懒加载可用', lazyOk === true, String(lazyOk));

  // 5c) 实景全景（故宫等名景有全景资源）
  await sleep(1500);
  const panoBtn = await cdp.eval("!document.getElementById('intro-pano').hidden");
  check('全景按钮出现（有全景资源的景点）', panoBtn === true, 'hidden=' + panoBtn);
  if (panoBtn) {
    const spotBefore = await cdp.eval("document.getElementById('intro-name').textContent");
    // 用键盘打开：先聚焦按钮再回车，等同于键盘用户的操作路径
    // （bringToFront：product 在 rAF 里落焦点，页面被挤到后台时 rAF 会被节流到
    //   几乎不触发，焦点就永远留在背后的按钮上 —— 2026-12-02 实测 3 次里挂 2 次）
    await cdp.send('Page.bringToFront');
    await cdp.eval("(()=>{const b=document.getElementById('intro-pano');b.focus();b.click();})()");
    // 全景浮层是打开的瞬间才由 panorama.js 动态创建，且要现拉 three.js；
    // 线上（非 localhost）首次加载明显更慢，等 2.2s 会假失败
    await sleep(4500);
    const panoOpen = await cdp.eval(
      "(()=>{const b=document.getElementById('pano-overlay');return !!b && !b.hidden})()");
    check('全景查看器打开', panoOpen === true, 'open=' + panoOpen);
    const canvas = await cdp.eval("!!document.querySelector('#pano-overlay canvas')");
    check('全景 WebGL 画布渲染', canvas === true, 'canvas=' + canvas);

    // 对话框语义 + 焦点落位。
    // 以前浮层是个裸 div：读屏不播报"打开了什么"，焦点还留在背后被遮住的按钮上，
    // Tab 一路在景点弹窗里走，屏幕上却只看到一张全景图。
    // 焦点是在 rAF 里落的（等画布落位），这里等状态再断言，不拿固定 sleep 赌运气。
    await waitFor(async () => {
      const ok = await cdp.eval(`(() => {
        const o = document.getElementById('pano-overlay');
        return !!o && !o.hidden && o.contains(document.activeElement);
      })()`);
      return ok ? 1 : 0;
    }, 3000);
    const pa = JSON.parse(await cdp.eval(`(() => {
      const o = document.getElementById('pano-overlay');
      const t = document.getElementById('pano-title');
      const a = document.activeElement;
      return JSON.stringify({
        role: o.getAttribute('role'), modal: o.getAttribute('aria-modal'),
        title: (t && t.textContent) || '', inPano: o.contains(a),
        active: a.className || a.id || a.tagName,
      });
    })()`));
    check('全景浮层是对话框，焦点落在画面里',
      pa.role === 'dialog' && pa.modal === 'true' && pa.title.length > 0 && pa.inPano === true,
      `role=${pa.role} modal=${pa.modal} 标题=${pa.title} 焦点=${pa.active}`);

    // Tab 不许跑到背后那层
    const trail = [];
    for (let i = 0; i < 3; i++) {
      await cdp.key('Tab', 'Tab', 9);
      await sleep(120);
      trail.push(await cdp.eval(`(() => {
        const o = document.getElementById('pano-overlay');
        const a = document.activeElement;
        return (o.contains(a) ? '内:' : '外:') + (a.className || a.id || a.tagName);
      })()`));
    }
    check('Tab 在全景浮层内循环，不落到背后的按钮', trail.every(x => x.startsWith('内:')), trail.join(' → '));
    // 全景浮层是首次打开时动态 new 的：观察者要等微任务才登记它，
    // 打开那一步若不手动同步，首开时背景不会 inert（第二次打开才正常）。
    const panoBg = JSON.parse(await cdp.eval(`(() => {
      const o = document.getElementById('pano-overlay');
      return JSON.stringify({
        stageInert: document.getElementById('stage').inert === true,
        panoInert: o.inert === true,
        modalInert: document.getElementById('intro-modal').inert === true,
      });
    })()`));
    check('全景打开时背景惰性化（首次打开即生效）',
      panoBg.stageInert && !panoBg.panoInert && !panoBg.modalInert,
      `背景=${panoBg.stageInert} 浮层=${panoBg.panoInert} 详情=${panoBg.modalInert}`);

    // 方向键只转视角，不该顺带把背后景点翻走
    // （原先 direction 事件从浮层冒泡到详情页的「← → 翻上一处」，按两下就换景点）
    await cdp.key('ArrowLeft', 'ArrowLeft', 37);
    await sleep(150);
    await cdp.key('ArrowRight', 'ArrowRight', 39);
    await sleep(250);
    const afterArrows = await cdp.eval(`(() => {
      const o = document.getElementById('pano-overlay');
      return JSON.stringify({
        name: document.getElementById('intro-name').textContent,
        open: !!o && !o.hidden,
      });
    })()`);
    const aa = JSON.parse(afterArrows);
    check('全景里按方向键不会顺带换掉背后的景点',
      aa.name === spotBefore && aa.open === true,
      `${spotBefore} → ${aa.name}，全景仍开=${aa.open}`);

    await cdp.key('Escape', 'Escape', 27);
    await sleep(600);
    const panoClosed = await cdp.eval(
      "(()=>{const b=document.getElementById('pano-overlay');return !b || b.hidden})()");
    check('全景 ESC 关闭', panoClosed === true, 'hidden=' + panoClosed);
    const backFocus = await cdp.eval(
      "(()=>{const a=document.activeElement;return a.id||a.className||a.tagName})()");
    check('关掉全景后焦点回到「全景」按钮', backFocus === 'intro-pano', '焦点=' + backFocus);
  }

  // 5d) 位置小地图（百度静态图）
  //     底图是第三方接口：AK 带 Referer 白名单、国内网络还可能直接拦。
  //     接口挂住时 <img> 既不触发 load 也不触发 error（2026-11-18 实测：请求发出后
  //     一直没有响应），所以这里断言的是「不空转」——要么真图解码出来，要么
  //     明确降级并保住不依赖静态图的「在百度地图打开」。留一块空白框 + 点不动的
  //     档位按钮算失败。接口回话却没显示图同样算失败（用 mapResponses 判定）。
  const readMap = async () => JSON.parse(await cdp.eval(`(() => {
    const box = document.getElementById('intro-map');
    const frame = document.getElementById('map-frame');
    const fail = document.getElementById('map-fail');
    const img = document.getElementById('map-img');
    const btns = [...document.querySelectorAll('#intro-map button')]
      .filter(b => /^map-view-/.test(b.id));
    return JSON.stringify({
      hidden: !box || box.hidden,
      frameHidden: !frame || frame.hidden,
      failShown: !!fail && !fail.hidden,
      failText: (fail || {}).textContent || '',
      nat: img ? (img.naturalWidth + 'x' + img.naturalHeight) : 'none',
      src: img ? img.src : '',
      liveBtns: btns.filter(b => !b.hidden).length,
      link: (document.getElementById('map-open') || {}).href || '',
    });
  })()`));
  const mapDecoded = s => !!s && /^[1-9]\d*x[1-9]/.test(s.nat);
  // 等"图解码出来"或"降级说明出现"；两者都没等到才是空转（超时 6s + 余量）
  const mapState = await waitFor(async () => {
    const s = await readMap();
    return (!s.hidden && (mapDecoded(s) || s.failShown)) ? s : 0;
  }, 14000);
  check('位置小地图不空转（真图或明确降级）', !!mapState,
    !mapState ? '区块一直挂在空白框上'
      : mapDecoded(mapState) ? '已解码 ' + mapState.nat
        : '已降级：' + mapState.failText.slice(0, 22));
  // 接口这次回了 200，就必须真把图画出来 —— 防止用"降级"掩盖加载逻辑坏了
  const mapApiHit = cdp.mapResponses.includes(200);
  check('底图接口回话时必须显示真图', !mapApiHit || mapDecoded(mapState),
    mapApiHit ? '接口 200，图 ' + (mapState ? mapState.nat : 'none') : '接口未回话（环境拦截）');
  check('位置区块始终给出可用地图出口',
    !!mapState && /api\.map\.baidu\.com\/marker/.test(mapState.link),
    mapState ? (mapState.link ? '有' : '无') : '—');
  if (mapDecoded(mapState)) {
    // 视野档位切换：街区 → 全域（静态图接口没有图层参数，只能切 zoom）
    const before = mapState.src;
    await cdp.eval("(()=>{document.getElementById('map-view-city').click();return 1})()");
    const after = await waitFor(async () => {
      const s = await cdp.eval("(document.getElementById('map-img')||{}).src || ''");
      return s && s !== before && s.includes('zoom=11') ? s : '';
    }, 6000) || '';
    check('视野档位切换生效', after.includes('zoom=11'), after.slice(-48));
    // 静态图是外网资源：解码耗时随网络浮动，不能固定 sleep 2.5s 就判死刑
    await waitFor(() => cdp.eval(
      "(()=>{const i=document.getElementById('map-img');return !!(i&&i.complete&&i.naturalWidth>0)})()"), 12000);
    const mapImg2 = await cdp.eval("(()=>{const i=document.getElementById('map-img');return i?(i.naturalWidth+'x'+i.naturalHeight):'none';})()");
    check('全域图已加载', mapImg2 !== 'none' && !/^0x/.test(mapImg2), mapImg2);
    const mapHref = await cdp.eval("(document.getElementById('map-open')||{}).href || ''");
    check('百度地图跳转链接', mapHref.includes('api.map.baidu.com/marker'), mapHref ? '有' : '无');
  } else if (mapState) {
    // 降级态：图框和档位按钮必须收起（点了没反应的按钮比没有更糟）
    check('降级时收起图框与视野按钮',
      mapState.frameHidden === true && mapState.liveBtns === 0,
      '图框隐藏=' + mapState.frameHidden + ' 残留按钮=' + mapState.liveBtns);
  }

  // 5e) 实景街景按钮：服务未开通时必须隐藏，不能显示一个点了必炸的按钮
  const streetHidden = await cdp.eval("document.getElementById('intro-street').hidden");
  const caps = await cdp.eval("import('./js/config.js').then(m=>m.BAIDU_CAPS)");
  if (caps && caps.panorama === false) {
    check('街景按钮在服务禁用时隐藏', streetHidden === true, 'hidden=' + streetHidden);
  } else {
    check('街景按钮显示（服务已开通）', streetHidden === false, 'hidden=' + streetHidden);
  }

  // 6) 灯箱
  //    先用键盘打开：图集格子必须是可聚焦按钮，否则 Tab 永远到不了
  const figA11y = await cdp.eval(`(() => {
    const f = document.querySelector('#intro-gallery figure:not(.no-zoom)');
    return f ? (f.getAttribute('role') + '|' + f.getAttribute('tabindex')) : 'none';
  })()`);
  check('图集格子可键盘聚焦', figA11y === 'button|0', String(figA11y));
  await cdp.eval(`(() => {
    const f = document.querySelector('#intro-gallery figure:not(.no-zoom)');
    f.focus();
    f.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  })()`);
  await sleep(700);
  const lb = await cdp.eval("!!document.getElementById('lightbox') && !document.getElementById('lightbox').hidden");
  check('图集灯箱打开', lb === true, 'lb=' + lb);
  const lbDlg = await cdp.eval(`(() => {
    const b = document.getElementById('lightbox');
    return b ? [b.getAttribute('role'), b.getAttribute('aria-modal'),
                b.contains(document.activeElement)].join('|') : 'none';
  })()`);
  check('灯箱是对话框且焦点已移入', lbDlg === 'dialog|true|true', String(lbDlg));

  const lbFullRaw = await cdp.eval(`(() => {
    const i = document.querySelector('#lightbox .lb-img');
    const fig = document.querySelector('#intro-gallery figure:not(.no-zoom)');
    const g = fig && fig.querySelector('img');
    return JSON.stringify({ lb: i ? (i.getAttribute('src') || '') : '',
      full: g ? (g.getAttribute('data-full') || '') : '' });
  })()`);
  const lbF = lbFullRaw ? JSON.parse(lbFullRaw) : { lb: '', full: '' };
  check('灯箱打开的是原图（data-full），不是格子里的缩略图', lbF.lb !== '' && lbF.lb === lbF.full
    && !/\/img\/(card|detail)\//.test(lbF.lb), lbF.lb.slice(0, 60));

  // 灯箱打开时，背后那一页必须真的按不动。role/aria-modal 只是"声明"，
  // 浏览器不会替你挡键盘：2026-12-02 实测修复前连按 12 次 Tab，12 次全部
  // 落在背景里（#intro-x → 展开全文 → 图集格 → 相关推荐），焦点环藏在
  // 全屏遮罩后面，键盘用户看不见自己按到了哪。真正挡住的是 inert。
  const lbBg = JSON.parse(await cdp.eval(`(() => {
    const lb = document.getElementById('lightbox');
    return JSON.stringify({
      stageInert: document.getElementById('stage').inert === true,
      lbInert: lb.inert === true,
      modalInert: document.getElementById('intro-modal').inert === true,
    });
  })()`));
  let lbEscaped = 0;
  for (let i = 0; i < 6; i++) {
    await cdp.key('Tab', 'Tab', 9);
    const inside = await cdp.eval("document.getElementById('lightbox').contains(document.activeElement)");
    if (!inside) lbEscaped++;
  }
  check('灯箱打开时背景惰性化，Tab 在灯箱内循环',
    lbBg.stageInert && !lbBg.lbInert && lbEscaped === 0,
    `背景 inert=${lbBg.stageInert} 灯箱 inert=${lbBg.lbInert} 6 次 Tab 出圈 ${lbEscaped} 次`);
  // 同一弹层里叠着的详情页不能被一起冻住：关灯箱时焦点要还回它的图集格
  check('灯箱之上不误冻同时打开的详情弹窗', lbBg.modalInert === false, `intro-modal inert=${lbBg.modalInert}`);
  // 手机上不能只有左右按钮：横向滑动也要能切图
  const beforeSwipe = await cdp.eval("document.querySelector('#lightbox .lb-count').textContent");
  await cdp.eval(`(() => {
    const b = document.getElementById('lightbox');
    const fire = (type, x) => b.dispatchEvent(new PointerEvent(type, {
      pointerType: 'touch', clientX: x, clientY: 300, bubbles: true }));
    fire('pointerdown', 320); fire('pointerup', 140);
  })()`);
  await sleep(300);
  const afterSwipe = await cdp.eval("document.querySelector('#lightbox .lb-count').textContent");
  check('灯箱可左右滑动切图', beforeSwipe !== afterSwipe, beforeSwipe + ' → ' + afterSwipe);
  await cdp.eval("document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}))");
  await sleep(400);
  const lbClosed = await cdp.eval("!document.getElementById('lightbox') || document.getElementById('lightbox').hidden");
  check('灯箱 ESC 关闭', lbClosed === true, 'closed=' + lbClosed);
  const focusBack = await cdp.eval(
    "(document.activeElement && document.activeElement.closest('#intro-gallery')) ? 'gallery' : 'body'");
  check('灯箱关闭后焦点回到图集', focusBack === 'gallery', String(focusBack));

  // 6b) Esc 关闭详情 + 焦点归还给刚才那张卡片
  await cdp.eval("document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))");
  await sleep(500);
  const escRaw = await cdp.eval(`(() => {
    const m = document.getElementById('intro-modal');
    const a = document.activeElement;
    return JSON.stringify({
      closed: m.hidden,
      backTo: a ? (a.querySelector && a.querySelector('h3') ? a.querySelector('h3').textContent : '') : '',
    });
  })()`);
  const esc = JSON.parse(escRaw);
  check('Esc 关闭详情且焦点归还原卡片',
    esc.closed === true && esc.backTo === opener,
    `closed=${esc.closed} 焦点回到="${esc.backTo}" 期望="${opener}"`);
  // 惰性化必须是可逆的：全关之后还留着 inert，整站就再也点不动、Tab 不进
  // （这类 bug 只在"开关过一轮"之后才现形，静态检查看不出来）
  const frozenLeft = await cdp.eval(
    "[...document.body.children].filter(e => e.inert).map(e => e.id || e.tagName).join(',')");
  check('关闭全部弹层后背景解冻', frozenLeft === '', '仍 inert：' + (frozenLeft || '无'));

  // 7) 搜索
  //
  // 7-0) 首条结果不能等整库简介。
  //      名称/城市/省份都在本地 china-data 里（进站就绪），只有"正文提到"
  //      的命中要 34 片简介（整库约 680KB）。以前的实现把「有没有结果」压在整库
  //      到货上：第一次搜索必须先下完整库才渲染，1Mbps 实测首条结果 5.8s。
  //      这里把分片请求扣在 Fetch 拦截里不放行，首条结果照样得出来；
  //      顺带证明「出结果时整库请求一个都没发」。
  //
  //      耗时上限放宽到 3000ms：这条是**墙钟**判据，宿主机负载敏感的。
  //      修复后实测 251ms（空载）/ 1.7~2.0s（C 盘 100% 满、浏览器解码排队的
  //      日子），同一份代码来回跳；而真正要守的是"不等分片"——下一条
  //      「出首条结果时一个简介分片请求都没发」才是硬判据。3s 仍能拦住
  //      当年 5.8s 那种"先下完 570KB 再渲染"的回归。
  descHold = true;
  descHeld.length = 0;
  const descBefore = descReqSeen;
  const sFirst = await cdp.eval(`(async()=>{
    const box = document.getElementById('search-results');
    box.innerHTML = '';
    const i = document.getElementById('search-input');
    const t0 = performance.now();
    i.value = '西湖';
    i.dispatchEvent(new Event('input', { bubbles:true }));
    for (let k = 0; k < 80; k++) {
      const it = document.querySelector('#search-results .sr-item');
      if (it) return JSON.stringify({ ms: Math.round(performance.now() - t0),
        label: it.querySelector('b').textContent, n: document.querySelectorAll('#search-results .sr-item').length,
        head: document.querySelector('.sr-head').textContent });
      await new Promise(r => setTimeout(r, 25));
    }
    return JSON.stringify({ ms: -1, label: '', n: 0, head: '' });
  })()`);
  const sf = JSON.parse(sFirst);
  const descReqBeforeFirst = descReqSeen - descBefore;
  check('首条搜索结果不等整库简介（分片被扣住时照样出名称命中）',
    sf.n > 0 && sf.label.includes('西湖') && sf.ms < 3000,
    `${sf.ms}ms 首条="${sf.label}" 共 ${sf.n} 条`);
  check('出首条结果时一个简介分片请求都没发', descReqBeforeFirst === 0,
    `请求数 ${descReqBeforeFirst}，被扣住 ${descHeld.length} 个`);

  // 7-0b) 面板静置后补入正文命中：条数变多，且"加载中"提示消失
  descHold = false;
  for (const rid of descHeld) await cdp.send('Fetch.continueRequest', { requestId: rid }).catch(() => {});
  let settled = null;
  for (let k = 0; k < 40; k++) {
    const st = await cdp.eval(`(() => { const h = document.querySelector('.sr-head');
      return JSON.stringify({ n: document.querySelectorAll('.sr-item').length,
        head: h ? h.textContent : '', loading: h ? /加载中/.test(h.textContent) : false }); })()`);
    settled = JSON.parse(st);
    if (!settled.loading) break;
    await sleep(250);
  }
  check('静置后补入正文命中，条数变多且提示收掉',
    settled && !settled.loading && settled.n > sf.n,
    `首版 ${sf.n} 条 → 补版 ${settled ? settled.n : '?'} 条，head="${settled ? settled.head.slice(0, 18) : ''}"`);

  await cdp.eval("const i=document.getElementById('search-input'); i.value='太湖'; i.dispatchEvent(new Event('input',{bubbles:true}))");
  // 搜索是防抖 + 异步查库，固定睡 900ms 会随机器负载偶发落空 → 改成轮询。
  // 首版结果用的是本地数据，正常几百毫秒内就到；上限留 6 秒给慢机器。
  let sres = 0;
  for (let i = 0; i < 24; i++) {
    sres = await cdp.eval("document.querySelectorAll('#search-results .sr-item').length");
    if (sres > 0) break;
    await sleep(250);
  }
  check('搜索实时出结果', sres > 0, sres + ' 条');
  const chips = await cdp.eval("document.querySelectorAll('#search-results .sr-chip').length");
  check('搜索筛选条渲染', chips === 4, chips + ' 个筛选按钮');

  // 7a-1) 搜索结果必须键盘可达
  //       结果项原来是纯 <div>：敲完关键词，键盘用户就断在这儿了，
  //       不开鼠标一条也打不开（站点的主要导航路径之一）。
  const srKeys = await cdp.eval(`(()=>{
    const it = document.querySelector('#search-results .sr-item');
    if (!it) return JSON.stringify({ n: 0 });
    return JSON.stringify({
      n: document.querySelectorAll('#search-results .sr-item').length,
      tabindex: it.getAttribute('tabindex'), role: it.getAttribute('role'),
      label: it.getAttribute('aria-label') || '',
    });
  })()`);
  const srk = JSON.parse(srKeys);
  check('搜索结果项可键盘聚焦且是按钮语义',
    srk.n > 0 && srk.tabindex === '0' && srk.role === 'button' && srk.label.length > 3,
    `tabindex=${srk.tabindex} role=${srk.role} name=${srk.label.slice(0, 24)}`);

  // 7a-2) 输入框按 ↓ 落进结果列表，列表内 ↑↓ 移动，顶部 ↑ 退回输入框
  const srNav = await cdp.eval(`(()=>{
    const kd = (el, key) => el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    const i = document.getElementById('search-input');
    i.focus();
    kd(i, 'ArrowDown');
    const first = document.activeElement.classList.contains('sr-item') ? document.activeElement.dataset.idx : 'none';
    kd(document.activeElement, 'ArrowDown');
    const second = document.activeElement.dataset.idx;
    kd(document.activeElement, 'ArrowUp');
    kd(document.activeElement, 'ArrowUp');
    const back = document.activeElement.id || document.activeElement.className;
    return JSON.stringify({ first, second, back });
  })()`);
  const srn = JSON.parse(srNav);
  check('搜索框 ↓ 进入结果、结果内 ↑↓ 移动、顶部 ↑ 退回输入框',
    srn.first === '0' && srn.second === '1' && srn.back === 'search-input',
    `first=${srn.first} second=${srn.second} back=${srn.back}`);

  // 7a-3) 条数靠常驻 live region 播报
  //       面板本身每次搜索都整块重建，aria-live 挂在被替换掉的节点上不会播报；
  //       挂在整块面板上又会把几十条结果当成一段话念完。
  const srLive = await cdp.eval(`(()=>{
    const st = document.getElementById('search-status');
    const box = document.getElementById('search-results');
    return JSON.stringify({ text: st ? st.textContent : '', role: st && st.getAttribute('role'),
      live: st && st.getAttribute('aria-live'), boxLive: box.getAttribute('aria-live') });
  })()`);
  const srl = JSON.parse(srLive);
  check('搜索条数由常驻 live region 播报',
    srl.role === 'status' && srl.live === 'polite' && /条结果/.test(srl.text) && srl.boxLive == null,
    `status="${srl.text.slice(0, 22)}" 面板 aria-live=${srl.boxLive}`);

  // 7a-4) 换筛选后焦点不能掉回 <body>（整块重建会把焦点一起删掉）
  const srChip = await cdp.eval(`(()=>{
    const b = document.querySelector('.sr-chip[data-type="spot"]');
    b.focus(); b.click();
    const a = document.activeElement;
    // 整块重建后旧节点已脱离文档，pressed 必须从新节点上读
    const nb = document.querySelector('.sr-chip[data-type="spot"]');
    const ok = a.classList.contains('sr-chip') && a.dataset.type === 'spot' && nb.getAttribute('aria-pressed') === 'true';
    document.querySelector('.sr-chip[data-type="all"]').click();
    return JSON.stringify({ ok, where: a.className + '/' + (a.dataset.type || ''), pressed: nb.getAttribute('aria-pressed') });
  })()`);
  const srcChip = JSON.parse(srChip);
  check('切换筛选后焦点仍在该按钮上且状态可读',
    srcChip.ok === true, `焦点=${srcChip.where} aria-pressed=${srcChip.pressed}`);

  // 7a-5) 泛名关键词：名称命中不能被前面省份的正文命中挤掉。
  //       原实现"收到 60 条就整轮退出"，而遍历顺序是省→市，搜「岛」时
  //       上海/河北/辽宁的正文命中就把配额吃满，山东的刘公岛、长岛、养马岛
  //       连前 40 条都进不去——用户搜名字却搜不到，属于"漏"不是"排得靠后"。
  const srQuota = await cdp.eval(`(async()=>{
    const i = document.getElementById('search-input');
    // 搜索是防抖的：不清掉上一轮的结果，"有 sr-item"会被旧结果直接满足，
    // 读到的还是太湖那几条。清空后面板重建才说明这一轮跑完了。
    document.getElementById('search-results').innerHTML = '';
    i.value = '岛';
    i.dispatchEvent(new Event('input', {bubbles:true}));
    for (let k = 0; k < 24; k++) {
      if (document.querySelectorAll('#search-results .sr-item').length) break;
      await new Promise(r => setTimeout(r, 250));
    }
    const labels = [...document.querySelectorAll('#search-results .sr-item b')].map(e => e.textContent);
    const want = ['刘公岛', '长岛', '养马岛'].filter(n => labels.includes(n));
    return JSON.stringify({ n: labels.length, want, head: labels.slice(0, 3) });
  })()`);
  const srq = JSON.parse(srQuota);
  check('泛名搜索不丢名称命中（搜「岛」能看到山东那几处）',
    srq.want.length === 3, `前 ${srq.n} 条命中 ${srq.want.length}/3（${srq.want.join('、') || '无'}），首三条=${srq.head.join('、')}`);

  // 7a) 搜索要能命中「简介正文」而不只是名称
  // （原实现里简介库是懒加载的，库没就绪时 get() 恒为 undefined，
  //  搜正文会全部落空 —— 这条断言专门守住这个回归）
  const hitDesc = await cdp.eval(`(async()=>{
    const db = await import(${JSON.stringify(BASE.replace(/\/$/, '') + '/js/spot-desc-db.js')});
    const entries = Object.entries(db.SPOT_DESC_DB);
    // 找一个「名称不含、但简介含」的关键字
    for (const [name, v] of entries) {
      const txt = (Array.isArray(v) ? v[0] : v) || '';
      if (txt.length < 40) continue;
      const kw = txt.slice(6, 10);
      if (!kw || name.includes(kw)) continue;
      const i = document.getElementById('search-input');
      i.value = kw;
      i.dispatchEvent(new Event('input', {bubbles:true}));
      await new Promise(r => setTimeout(r, 700));
      const n = document.querySelectorAll('#search-results .sr-item').length;
      if (n > 0) return kw + ':' + n;
    }
    return 'none';
  })()`);
  check('搜索可命中简介正文', hitDesc !== 'none' && hitDesc.split(':')[1] > 0, String(hitDesc));

  // 7a2) 拼音搜索：手边没中文输入法/不确定字怎么写时的入口
  const pyCases = [['gugong', '故宫'], ['bdlg', '布达拉宫']];
  for (const [kw, want] of pyCases) {
    const got = await cdp.eval(`(async () => {
      const i = document.getElementById('search-input');
      // 先清空，避免读到上一条查询残留的结果
      i.value = '';
      i.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise(r => setTimeout(r, 250));
      i.value = ${JSON.stringify(kw)};
      i.dispatchEvent(new Event('input', { bubbles: true }));
      for (let n = 0; n < 30; n++) {
        await new Promise(r => setTimeout(r, 200));
        const items = [...document.querySelectorAll('#search-results .sr-item b')].map(e => e.textContent);
        if (items.some(t => t.indexOf(${JSON.stringify(want)}) >= 0)) return items.slice(0, 3).join('|');
      }
      return 'none';
    })()`);
    check(`拼音搜索「${kw}」`, String(got).includes(want), String(got).slice(0, 40));
  }
  await cdp.eval("(()=>{const i=document.getElementById('search-input'); i.value=''; i.dispatchEvent(new Event('input',{bubbles:true}));})()");

  // 7b) 进入 3D 漫游：场景画布 + 实景看板
  //     记下进场前的日志位置：这条断言只该量「3D 这一段」，之前图集/小地图
  //     的外域图片加载失败也留在 logs 里，按全量过滤会把它算成 3D 的错。
  const sceneLogStart = cdp.logs.length;
  await cdp.eval("document.getElementById('intro-enter').click()");
  await sleep(3500);
  const canvas3d = await cdp.eval("(()=>{const c=document.getElementById('scene-canvas');return c? (c.width+'x'+c.height) : 'none';})()");
  check('3D 场景画布创建', canvas3d !== 'none' && !/^0x/.test(canvas3d), canvas3d);

  // 7b-1a) 换屏之后的焦点与语义
  //       从详情弹窗进来时，「进入 3D 漫游」那颗按钮随弹窗一起被隐藏，浏览器
  //       把焦点扔回 <body>（实测 activeElement=BODY）——键盘用户此刻按什么都
  //       没反应，读屏也不知道换了屏，而画布本身是 aria-hidden 的。
  const stageA11y = JSON.parse(await cdp.eval(`(() => {
    const st = document.getElementById('stage');
    const ae = document.activeElement;
    const live = document.getElementById('stage-status');
    return JSON.stringify({
      focus: ae ? (ae.id || ae.tagName) : 'null',
      role: st.getAttribute('role'),
      label: st.getAttribute('aria-label') || '',
      live: live ? (live.textContent || '') : 'MISSING',
      spot: document.getElementById('hud-spot-name').textContent,
    });
  })()`));
  check('进入 3D 后焦点落在场景屏上（不掉回 body）', stageA11y.focus === 'stage',
    '焦点=' + stageA11y.focus);
  check('3D 屏是可命名的区域，读屏知道到了哪一屏',
    stageA11y.role === 'region' && stageA11y.label.indexOf(stageA11y.spot) >= 0,
    `role=${stageA11y.role} 名称="${stageA11y.label}"`);
  check('进入 3D 有播报（说出景点名和怎么退出）',
    /3D 漫游/.test(stageA11y.live) && stageA11y.live.indexOf(stageA11y.spot) >= 0,
    `播报="${stageA11y.live.slice(0, 34)}"`);
  // 注：没有「按一次 Tab 落到 btn-back」这条断言。`#stage` 是 tabindex=-1
  // （只能由脚本聚焦，不进 Tab 序列），焦点在 body 时第一次 Tab 同样会落到
  // btn-back（页头在 #home 里已隐藏），量不出差别 —— 恒为真的断言比没有更糟。

  // 7b-1b) 切时辰 = 同一屏拆了重建，焦点不该被抢回场景屏：
  //        用户是按在「时辰」上连点几下看效果的，抢走焦点下一次 Enter 就落空了。
  const tagBeforeTheme = await cdp.eval("document.getElementById('hud-spot-tag').textContent");
  await cdp.eval("(() => { const b = document.getElementById('btn-theme'); b.focus(); b.click(); return 1; })()");
  await waitFor(async () => {
    const t = await cdp.eval("document.getElementById('hud-spot-tag').textContent");
    return t && t !== tagBeforeTheme;
  }, 8000);
  const themeFocus = await cdp.eval("(()=>{const a=document.activeElement;return a?(a.id||a.tagName):'null'})()");
  check('切换时辰重建同一屏时不抢焦点', themeFocus === 'btn-theme', '焦点=' + themeFocus);

  const threeNow = await cdp.eval(
    "performance.getEntriesByType('resource').some(r => /three\\.module(?:\\.min)?\\.js/.test(r.name))");
  check('进入 3D 后 three 已按需加载', threeNow === true, String(threeNow));

  // 7b-1b) 3D 引擎必须由本站自己发出去，不能依赖第三方 CDN
  //      以前 importmap 指向 cdn.jsdelivr.net：国内网络下这条链路经常整段超时
  //      （实测三次探活两次 25s 超时），3D 漫游和全景直接加载失败，连 GitHub
  //      Pages 上的线上站也一样。这条断言同时守住"没被改回外域"和"同源可取"。
  const threeOrigin = JSON.parse(await cdp.eval(`(() => {
    const rs = performance.getEntriesByType('resource');
    const t = rs.find(r => /three\\.module(?:\\.min)?\\.js/.test(r.name));
    const cdn = rs.filter(r => /(jsdelivr|unpkg|cdnjs|staticfile)/.test(r.name))
                  .map(r => r.name.split('/')[2]);
    return JSON.stringify({ name: t ? t.name : '', cdn: [...new Set(cdn)] });
  })()`));
  const sameOrigin = threeOrigin.name.startsWith(BASE.replace(/\/$/, '') + '/js/vendor/three/');
  check('3D 引擎同源加载，不依赖第三方 CDN',
    sameOrigin && threeOrigin.cdn.length === 0,
    `three=${threeOrigin.name.replace(BASE, '/') || '未加载'}，CDN=${threeOrigin.cdn.join(',') || '无'}`);
  const gl = await cdp.eval("(()=>{try{const c=document.getElementById('scene-canvas');return !!(c && (c.getContext('webgl2')||c.getContext('webgl')));}catch(e){return false}})()");
  check('WebGL 上下文可用', gl === true, 'gl=' + gl);
  const errsInScene = cdp.logs.slice(sceneLogStart)
    .filter(l => /error|exception/i.test(l.type) && !isExternalAssetFailure(l) && !isExtensionNoise(l));
  check('3D 场景无报错', errsInScene.length === 0, errsInScene.length ? errsInScene.slice(0, 2).map(e => (e.text || '').slice(0, 80)).join(' | ') : '干净');

  // 7b-2) GPU 资源不累积
  //      实景看板（主图贴图 + 3 个材质）和 PMREM 用的临时天空球都是每次重建现做的，
  //      不在场景材质缓存里，漏 dispose 就是每切一次时辰净增（约 3MB 贴图 / 一个球几何体）。
  //      旧版本 leaveSpotSilent 只 dispose 了几何体，这里就是那个漏点的回归测试。
  //
  //      取样口径被三次偶发失败修正过，别改回去：
  //      ① 先等计数稳定再取基线，别猜时间；
  //      ② 走完一整圈回到同一时辰再比 —— 不同时辰布景本来就不同（夜有星、昼有云），
  //         跨时辰比既会冤枉人，也漏得掉「每次重建 +1」这种小泄漏；
  //      ③ 比之前先空跑一圈预热。云、草地、屋瓦、光晕这些贴图是首次用到时才建、
  //         之后常驻模块级缓存（这是有意为之，不算泄漏）。第一次走到白天就会多出
  //         一张云贴图，若拿预热前的数当基线，回程看着就像"涨了一张"（20→21 的假失败）。
  //      ④ 看板贴图是异步加载的（新 profile 冷启实测要 0.5~1s 才上传 GPU）：
  //         加载中的计数会"稳定地少 1"，被误当成稳态 → 一圈回来 21→20 假失败。
  //         必须等 __nsMem().billboard 不再是 loading 再比。
  const settleMem = async () => {
    let prev = await cdp.eval("window.__nsMem ? window.__nsMem() : null");
    for (let i = 0; i < 25; i++) {
      await sleep(200);
      const now = await cdp.eval("window.__nsMem ? window.__nsMem() : null");
      if (!now || !prev) return null;
      if (prev.billboard === 'loading' || now.billboard === 'loading') { prev = now; continue; }
      if (now.textures === prev.textures && now.geometries === prev.geometries) return now;
      prev = now;
    }
    return prev;
  };
  const themeOrder = await cdp.eval("import('./js/scenes-meta.js').then(m => m.THEME_ORDER)");
  const cycleOrder = Array.isArray(themeOrder) && themeOrder.length ? themeOrder.length : 4;
  let tagCur = await cdp.eval("document.getElementById('hud-spot-tag').textContent");
  // 切一次时辰并等 HUD 标签真的换掉（重建是异步的，不猜时间）
  const clickTheme = async () => {
    await cdp.eval("document.getElementById('btn-theme').click()");
    const moved = await waitFor(async () => {
      const t = await cdp.eval("document.getElementById('hud-spot-tag').textContent");
      return t && t !== tagCur ? t : false;
    }, 6000);
    if (moved) tagCur = moved;
    return !!moved;
  };

  for (let i = 0; i < cycleOrder; i++) await clickTheme();   // 预热：把常驻缓存贴图都点出来
  const mem0 = await settleMem();
  const tag0 = tagCur;
  let rebuilt = 0;
  for (let i = 0; i < cycleOrder; i++) if (await clickTheme()) rebuilt++;
  const mem1 = await settleMem();
  check('切换时辰后场景已重建', rebuilt === cycleOrder, `${tag0} → ${tagCur}，重建 ${rebuilt}/${cycleOrder} 次`);
  check('切换一圈回到同一时辰', tagCur === tag0, `${tag0} vs ${tagCur}`);
  check('切换时辰不累积 GPU 贴图',
    !!(mem0 && mem1) && mem1.textures === mem0.textures,
    `贴图 ${mem0 && mem0.textures} → ${mem1 && mem1.textures}`);
  // 几何体数会随布景随机量小幅浮动（古城类模板按概率增减民居），允许 ±2；
  // 真实泄漏是每次重建 +1，一圈 +4，照样拦得住。
  const geoDelta = (mem0 && mem1) ? mem1.geometries - mem0.geometries : NaN;
  check('切换时辰不累积几何体', Math.abs(geoDelta) <= 2,
    `几何体 ${mem0 && mem0.geometries} → ${mem1 && mem1.geometries}（Δ${geoDelta}）`);

  // 7c) 场景截图不能顶掉真实封面
  //     老版本在进入 3D 2.6s 后会把 canvas 截成 400×240 JPEG 存成景点封面，
  //     于是「故宫」的封面变成一片程序生成的通用地形。等过那个时间点再看存储。
  await sleep(3200);
  const autoCover = await cdp.eval(`(() => {
    const d = JSON.parse(localStorage.getItem('other-side-wuxi-v1') || '{}');
    const c = d.covers || {};
    const bad = Object.keys(c).filter(k => String(c[k]).startsWith('data:'));
    return JSON.stringify({ total: Object.keys(c).length, bad: bad.length });
  })()`);
  const ac = JSON.parse(autoCover);
  check('进入 3D 后不会用场景截图覆盖真实封面', ac.bad === 0,
    `封面${ac.total}个，截图覆盖${ac.bad}个`);
  await cdp.eval("document.getElementById('btn-back').click()");
  await waitFor(async () => (await cdp.eval("document.getElementById('stage').hidden")) === true, 6000);
  const backFocus = JSON.parse(await cdp.eval(`(() => {
    const a = document.activeElement;
    return JSON.stringify({
      id: a ? (a.id || a.tagName) : 'null',
      card: !!(a && a.classList && a.classList.contains('spot-card')),
      label: a ? (a.getAttribute('aria-label') || '') : '',
      status: (document.getElementById('nav-status') || {}).textContent || '',
    });
  })()`));
  check('离开 3D 后焦点回到列表第一张卡（不掉回 body）',
    backFocus.card === true, `焦点=${backFocus.id} 名字="${backFocus.label.slice(0, 18)}"`);
  check('离开 3D 时读屏有播报（回到全国列表）',
    /全国/.test(backFocus.status), `播报="${backFocus.status}"`);
  const mem2 = await cdp.eval("window.__nsMem ? window.__nsMem() : null");
  check('离开 3D 后看板贴图已释放', !!(mem1 && mem2) && mem2.textures < mem1.textures,
    `贴图 ${mem1 && mem1.textures} → ${mem2 && mem2.textures}`);

  // 7d) Esc 也能离开 3D：键盘用户没有鼠标去点「回到门口」，
  //     底部的快捷键条也写着 Esc，那它就该真的能用。取刚才那一处重进。
  const reSpot = JSON.parse(await cdp.eval(`(() => {
    const t = document.getElementById('hud-spot-tag').textContent.split(' · ');
    return JSON.stringify({ prov: t[0] || '', city: t[1] || '', name: document.getElementById('hud-spot-name').textContent });
  })()`));
  await cdp.navigate(BASE.replace(/\/$/, '') + '#/'
    + [reSpot.prov, reSpot.city, reSpot.name].map(encodeURIComponent).join('/'));
  const reOpened = await waitFor(async () => (await cdp.eval("!document.getElementById('intro-modal').hidden")) === true, 15000);
  await cdp.eval("document.getElementById('intro-enter').click()");
  const reInStage = await waitFor(async () => (await cdp.eval("document.getElementById('stage').hidden")) === false, 15000);

  // 7d-1) 键盘漫游
  //       这一屏原来只有一个入口「点击画面」——一个不可聚焦的 div。指针锁又必须由
  //       一次真实点击授权，于是纯键盘/读屏用户进来之后：Tab 只到页头三颗按钮，
  //       回车空格全无反应（2026-12-12 实测按完 mask 仍挡着），画布还是 aria-hidden 的。
  //       现在锁屏层里有一颗普通按钮，回车进「键盘漫游」：不锁指针也能环视 + 走动，
  //       Esc 只退回锁屏层而不是踢出景点。
  const roamBtn = JSON.parse(await cdp.eval(`(() => {
    const b = document.getElementById('roam-start');
    if (!b) return JSON.stringify({ missing: true });
    const r = b.getBoundingClientRect();
    return JSON.stringify({
      tag: b.tagName, tab: b.tabIndex, label: b.getAttribute('aria-label') || '',
      visible: r.width > 0 && r.height > 0 && b.offsetParent !== null,
    });
  })()`));
  check('锁屏层里有键盘能到的「进入漫游」按钮',
    !roamBtn.missing && roamBtn.tag === 'BUTTON' && roamBtn.tab >= 0
      && /漫游/.test(roamBtn.label) && roamBtn.visible === true,
    `tag=${roamBtn.tag} tabindex=${roamBtn.tab} 名称="${roamBtn.label}" 可见=${roamBtn.visible}`);

  await cdp.eval("document.getElementById('stage').focus()");
  await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
  await sleep(150);
  const firstTab = await cdp.eval("(()=>{const a=document.activeElement;return a?(a.id||a.tagName):'null'})()");
  check('这一屏第一次 Tab 就落在「进入漫游」（原来只到页头按钮）',
    firstTab === 'roam-start', '焦点=' + firstTab);

  // 相机位置没有别的可观察出口（准星永远在屏幕中心），只能读只读诊断钩子
  const camObj = async () => {
    const raw = await cdp.eval("window.__nsCam ? JSON.stringify(window.__nsCam()) : ''");
    return raw ? JSON.parse(raw) : null;
  };
  await cdp.eval("document.getElementById('roam-start').focus()");
  await cdp.key('Enter', 'Enter', 13);
  const kbdOn = await waitFor(async () => { const c = await camObj(); return (c && c.kbd) ? c : 0; }, 6000);
  const kbdChrome = JSON.parse(await cdp.eval(`(() => JSON.stringify({
    mask: document.getElementById('lock-mask').hidden,
    arrow: document.getElementById('hud-arrow').hidden,
    esc: document.getElementById('hud-esc-label').textContent,
    focus: document.activeElement ? (document.activeElement.id || document.activeElement.tagName) : 'null',
    live: (document.getElementById('stage-status') || {}).textContent || '',
  }))()`));
  check('回车就进了漫游（不锁指针也能走）', !!kbdOn && kbdOn.kbd === true && kbdOn.locked === false,
    `kbd=${kbdOn && kbdOn.kbd} locked=${kbdOn && kbdOn.locked}`);
  check('进了漫游锁屏层让开、底栏补上方向键与「退出漫游」、焦点与播报都对',
    kbdChrome.mask === true && kbdChrome.arrow === false && kbdChrome.esc === '退出漫游'
      && kbdChrome.focus === 'stage' && /方向键/.test(kbdChrome.live),
    `锁屏隐藏=${kbdChrome.mask} 方向键提示=${!kbdChrome.arrow} Esc文案="${kbdChrome.esc}" `
      + `焦点=${kbdChrome.focus} 播报="${kbdChrome.live.slice(0, 22)}"`);

  // 首进 3D 的前几秒在编译着色器 / 建场景，rAF 会掉到个位数：这段时间里
  // 「按住方向键 600ms 应该转 1.1 rad」「走 0.45s 应该前进 2.3m」都会因为帧数不够
  // 而偏小（12-13 首跑 240/243，红的正是这一段三条）。
  // 还有更狠的一种：新建 profile 的 Edge 首启动弹窗会把被测页挤到后台，
  // rAF 被节流到 1 帧/300ms（12-13 实测 0.00m 位移），这时只能把它拽回前台。
  // 所以这里循环「采样 → 不在前台就 bringToFront」，直到帧率正常再开始量。
  let warmFrames = 0;
  let warmVis = '';
  for (let i = 0; i < 10; i++) {
    warmFrames = await measureRaf(300);
    warmVis = await cdp.eval("document.visibilityState + '/hasFocus=' + document.hasFocus()");
    if (warmFrames >= 12) break;
    await cdp.send('Page.bringToFront').catch(() => {});
    await sleep(400);
  }

  const camBeforeTurn = await camObj();
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 });
  await sleep(600);
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 });
  await sleep(200);
  const camAfterTurn = await camObj();
  const dYaw = Math.abs(camAfterTurn.yaw - camBeforeTurn.yaw);
  check('按住方向键真的在转视角（不是一格一格空转）', dYaw > 0.5,
    `yaw ${camBeforeTurn.yaw} → ${camAfterTurn.yaw}（Δ${dYaw.toFixed(2)} rad，`
    + `场景帧率 ${warmFrames} 帧/300ms，${warmVis}）`);

  // W 走一段，再 Shift+W 走同样时长：速度比应该接近 11.5/5.5。
  //
  // 这里的位移**不是**只由速度决定，还得先有跑道。12-13 实测：
  //   · 相机被 50m 圆形边界夹着（`roam.js` 里 boundR），撞上去以后本帧位移被夹成 0；
  //   · 场心半径约 13m 内是主建筑，走不进去。
  // 原来随手按 W 一路往外：第 1 轮 3.9m / 8.0m（比值 2.05），第 2 轮 3.9m / 6.2m（1.59），
  // 第 3 轮 0m / 0m —— 比值随相机离边界的远近变化，于是这条断言随机红，
  // 而产品里的 `speed = 11.5 : 5.5` 一次都没错。
  // 现在每测一组都先「对齐跑道」：朝向拧到背对场心（W 走出去是空地）、
  // 离场心压回 30m 以内、每段只走 0.45s；更重要的是两段**从同一个起点出发**
  // （走完普通档就按 S 退回起点），这样两段面对的跑道完全一样。
  // 再加一层兜底：视线可能正对着一栋建筑，撞上只能走 2~3m（12-13 实测比值 1.24），
  // 于是换朝向量 3 次取最好的一组。产品若没有加速，任何朝向都救不回 1.4 这个门槛。
  const keyHold = async (k, code, vk, ms, modifiers = 0) => {
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code, windowsVirtualKeyCode: vk, modifiers });
    await sleep(ms);
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk, modifiers });
    await sleep(70);
  };
  // 朝向与场心的关系：f=(-sin yaw, -cos yaw)，f·p/|p| > 0 表示正对着场外
  const outwardness = (c) => {
    const r = Math.hypot(c.x, c.z) || 1;
    return (-Math.sin(c.yaw) * c.x - Math.cos(c.yaw) * c.z) / r;
  };
  const faceOutward = async () => {
    for (let i = 0; i < 26; i++) {
      const c = await camObj();
      if (outwardness(c) > 0.9) return c;
      await keyHold('ArrowLeft', 'ArrowLeft', 37, 110);   // 1.9 rad/s × 0.11s ≈ 0.21 rad
    }
    return camObj();
  };
  const leg = async (shift, ms = 450) => {
    const a = await camObj();
    const mod = shift ? 8 : 0;
    if (shift) await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16, modifiers: 8 });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'w', code: 'KeyW', windowsVirtualKeyCode: 87, modifiers: mod });
    await sleep(ms / 2);
    const mid = await camObj();     // 前半程走完，用来判这一腿有没有半路撞墙
    await sleep(ms / 2);
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'w', code: 'KeyW', windowsVirtualKeyCode: 87, modifiers: mod });
    if (shift) await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16 });
    await sleep(200);
    const b = await camObj();
    const d1 = Math.hypot(mid.x - a.x, mid.z - a.z);
    const d2 = Math.hypot(b.x - mid.x, b.z - mid.z);
    // 匀速走的话前后半程位移相等；撞上建筑/边界就会半路停住，后半程≈0。
    // 这种腿的位移不能拿来算速度比（12-13 实测：普通腿撞墙 1.63m、疾走腿畅通 5.51m，
    // 比值 3.38 —— 断言绿得漂亮，其实什么也没证明）。
    const clean = d2 > d1 * 0.7;
    return { d: d1 + d2, d1, d2, clean, a, b };
  };
  const measurePair = async () => {
    await faceOutward();
    for (let i = 0; i < 5; i++) {
      const c = await camObj();
      if (Math.hypot(c.x, c.z) < 30) break;
      await keyHold('s', 'KeyS', 83, 700);      // 背对场心时 S 就是往场心退
      await faceOutward();
    }
    await faceOutward();
    const walk = await leg(false);
    await keyHold('s', 'KeyS', 83, 450);        // 退回起点，让疾走那段跑道一样
    const run = await leg(true);
    return { walk, run };
  };
  // 换「车道」重测：正前方撞上建筑时侧移两三米，找一条畅通的路。
  // 只采信两腿都畅通的样本；产品若真没加速，畅通样本的比值仍是 1 左右，救不回来。
  let best = null;
  for (let attempt = 1; attempt <= 6; attempt++) {
    const p = await measurePair();
    const ratio = p.run.d / p.walk.d;
    const clean = p.walk.clean && p.run.clean;
    if (!best || (clean && !best.clean) || (clean === best.clean && ratio > best.ratio)) {
      best = { ...p, ratio, attempt, clean };
    }
    if (clean && ratio >= 1.8) break;
    await keyHold('a', 'KeyA', 65, 420);        // 侧移一条车道再量
    await faceOutward();
  }
  const walkDist = best.walk.d, runDist = best.run.d;
  check('W 真的往前走（键盘用户不再原地站着）', walkDist > 1,
    `0.45s 位移 ${walkDist.toFixed(2)} m（${Math.hypot(best.walk.a.x, best.walk.a.z).toFixed(1)}m → `
    + `${Math.hypot(best.walk.b.x, best.walk.b.z).toFixed(1)}m，离场心）`);
  check('按住 Shift 是疾走（同样时长走得更远）', best.clean === true && runDist > walkDist * 1.4,
    `普通 ${walkDist.toFixed(2)} m vs 疾走 ${runDist.toFixed(2)} m`
    + `（比值 ${best.ratio.toFixed(2)}，第 ${best.attempt} 条车道，`
    + `两腿都畅通=${best.clean}）`);

  // 输入卡死：按住 W 时窗口失焦（Alt+Tab、切标签页、通知抢焦点），浏览器
  // 不会再补发那一下 keyup。残留的按键位会让人物一直自己往前走 —— 松手了
  // 却停不下来，回来按 W 才能「重新松开」。失焦时输入状态必须清零。
  await faceOutward();
  const preBlur = await camObj();
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'w', code: 'KeyW', windowsVirtualKeyCode: 87 });
  await sleep(260);
  const midBlur = await camObj();
  await cdp.eval("window.dispatchEvent(new Event('blur'))");
  await sleep(280);
  const afterBlur = await camObj();
  await sleep(420);
  const lateBlur = await camObj();
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'w', code: 'KeyW', windowsVirtualKeyCode: 87 });
  const movedBeforeBlur = Math.hypot(midBlur.x - preBlur.x, midBlur.z - preBlur.z);
  const driftAfterBlur = Math.hypot(lateBlur.x - afterBlur.x, lateBlur.z - afterBlur.z);
  check('按住 W 时窗口失焦，人物不会自己一直走（按键状态清零）',
    movedBeforeBlur > 0.25 && afterBlur.keys === 0 && driftAfterBlur < 0.2,
    `失焦前走了 ${movedBeforeBlur.toFixed(2)} m，失焦后 keys=${afterBlur.keys}、`
      + `0.42s 漂移 ${driftAfterBlur.toFixed(2)} m`);

  // 手机摇杆：系统把触摸打断（来电、通知栏下拉、边缘返回手势）时浏览器派发的是
  // touchcancel 而不是 touchend。只监听 touchend 的话，摇杆值就永远停在最后的
  // 推向上，手指早离开了人物还在走。
  const touchCancel = JSON.parse(await cdp.eval(`(() => {
    try {
      const base = document.getElementById('joystick-base');
      const knob = document.getElementById('joystick-knob');
      const r = base.getBoundingClientRect();
      const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
      const mk = (x, y) => new Touch({ identifier: 41, target: base, clientX: x, clientY: y });
      const fire = (target, type, t) => target.dispatchEvent(new TouchEvent(type, {
        bubbles: true, cancelable: true,
        touches: /end|cancel/.test(type) ? [] : [t],
        changedTouches: [t],
        targetTouches: /start|move/.test(type) ? [t] : [],
      }));
      fire(base, 'touchstart', mk(cx, cy));
      fire(document, 'touchmove', mk(cx + 30, cy + 20));
      const mid = JSON.parse(JSON.stringify(window.__nsCam())).mv;
      fire(document, 'touchcancel', mk(cx + 30, cy + 20));
      const end = JSON.parse(JSON.stringify(window.__nsCam())).mv;
      return JSON.stringify({ mid, end, knob: knob.style.transform });
    } catch (e) { return JSON.stringify({ error: String(e && e.message || e) }); }
  })()`));
  check('摇杆被系统打断（touchcancel）后输入归零、旋钮回中',
    !touchCancel.error && Math.hypot(touchCancel.mid[0], touchCancel.mid[1]) > 0.2
      && Math.hypot(touchCancel.end[0], touchCancel.end[1]) === 0
      && /translate\(0(px)?,\s*0(px)?\)/.test(touchCancel.knob || ''),
    touchCancel.error ? `异常 ${touchCancel.error}`
      : `取消前摇杆=${touchCancel.mid.join('/')}，取消后=${touchCancel.end.join('/')}，旋钮="${touchCancel.knob}"`);

  const scrolled = JSON.parse(await cdp.eval("JSON.stringify({x:scrollX,y:scrollY})"));
  check('漫游键不会顺手滚动整页（方向键被拦下了）', scrolled.x === 0 && scrolled.y === 0,
    `scroll=${scrolled.x},${scrolled.y}`);

  // Esc 只退到锁屏层：和指针锁的「松手」一个语义，不该一口气把人踢出景点
  await cdp.key('Escape', 'Escape', 27);
  const exitRoam = await waitFor(async () => {
    const c = await camObj();
    return (c && !c.kbd) ? c : 0;
  }, 6000);
  const exitChrome = JSON.parse(await cdp.eval(`(() => JSON.stringify({
    stage: !document.getElementById('stage').hidden,
    mask: document.getElementById('lock-mask').hidden,
    arrow: document.getElementById('hud-arrow').hidden,
    esc: document.getElementById('hud-esc-label').textContent,
    focus: document.activeElement ? (document.activeElement.id || document.activeElement.tagName) : 'null',
  }))()`));
  check('Esc 只退出漫游（退回锁屏层），不把人踢出景点',
    !!exitRoam && exitChrome.stage === true && exitChrome.mask === false
      && exitChrome.arrow === true && exitChrome.esc === '松手',
    `kbd=${exitRoam && exitRoam.kbd} 还在这一屏=${exitChrome.stage} 锁屏层=${!exitChrome.mask} `
      + `底栏方向键已收起=${exitChrome.arrow === true} Esc文案="${exitChrome.esc}"`);
  check('退出漫游后焦点回到那颗按钮（不掉回 body）', exitChrome.focus === 'roam-start',
    '焦点=' + exitChrome.focus);

  // 上面那次 Esc 已经用掉了「松手」的 400ms 宽限（退出漫游与解锁指针同一套时序），
  // 让它先过期，下面这条才能验到「再按一次真的离开这一屏」。
  await sleep(550);
  await cdp.key('Escape', 'Escape', 27);
  const escLeft = await waitFor(async () => (await cdp.eval("document.getElementById('stage').hidden")) === true, 6000);
  const escFocus = JSON.parse(await cdp.eval(`(() => {
    const a = document.activeElement;
    return JSON.stringify({ card: !!(a && a.classList && a.classList.contains('spot-card')), id: a ? (a.id || a.tagName) : 'null' });
  })()`));
  check('3D 屏里按 Esc 直接离开，焦点落在列表卡片上',
    !!reOpened && !!reInStage && escLeft === true && escFocus.card === true,
    `重进=${!!reOpened}/${!!reInStage} 离开=${escLeft} 焦点=${escFocus.id}`);

  // 7d-2) 3D 里按 G 打开的「解说」弹窗
  //   ① 弹窗盖上来时整屏 inert：按键属于弹窗，E 不能再叠出足迹弹窗
  //      （原来按 E 会在解说之上再弹一个「留下足迹」，两个 dialog 叠着）；
  //   ② 「继续漫游」原来写死 requestPointerLock：键盘漫游按它会被塞进指针锁
  //      （没有鼠标 = 动不了），和 returnToRoam 修过的备注弹窗是同一个毛病。
  await cdp.navigate(BASE.replace(/\/$/, '') + '?e2e=dtl#/' + encodeURIComponent('江苏') + '/'
    + encodeURIComponent('苏州') + '/' + encodeURIComponent('拙政园'));
  await waitFor(async () => (await cdp.eval("!document.getElementById('intro-modal').hidden")) === true, 15000);
  await cdp.eval("document.getElementById('intro-enter').click()");
  await waitFor(async () => (await cdp.eval("!document.getElementById('stage').hidden")) === true, 15000);
  await waitFor(async () => (await cdp.eval("!document.getElementById('roam-start').hidden")) === true, 15000);
  await cdp.eval("document.getElementById('roam-start').focus()");
  await cdp.key('Enter', 'Enter', 13);
  await waitFor(async () => { const c = await camObj(); return c && c.kbd; }, 6000);
  // 热点要走近 5m 内按 G 才有反应：从出生点朝场心退，热点提示出现即停
  let nearHot = false;
  for (let i = 0; i < 24 && !nearHot; i++) {
    await keyHold('s', 'KeyS', 83, 300);
    nearHot = (await cdp.eval("document.getElementById('hotspot-tip').hidden")) === false;
  }
  await cdp.key('g', 'KeyG', 71);
  const dtlOpen = await waitFor(async () => (await cdp.eval("!document.getElementById('spot-detail-modal').hidden")) === true, 5000);
  // 弹窗焦点是 dialog.js 在 rAF 里落的，等状态而不是立刻读（冷启时会晚一帧）
  const dtlFocus = await waitFor(async () => {
    const f = await cdp.eval("(()=>{const a=document.activeElement;return a?(a.id||a.tagName):'null'})()");
    return f === 'detail-x' ? f : 0;
  }, 3000);
  check('按 G 打开解说弹窗，焦点落进弹窗且 3D 屏 inert',
    nearHot && dtlOpen === true && dtlFocus === 'detail-x',
    `热点=${nearHot} 打开=${dtlOpen} 焦点=${dtlFocus}`);
  await sleep(300);
  await cdp.key('e', 'KeyE', 69);
  await sleep(350);
  const stackedDlg = JSON.parse(await cdp.eval(`(() => JSON.stringify({
    detail: !document.getElementById('spot-detail-modal').hidden,
    note: !document.getElementById('note-modal').hidden,
  }))()`));
  check('解说弹窗盖着时按 E 不会再叠一个足迹弹窗',
    stackedDlg.detail === true && stackedDlg.note === false,
    `解说=${stackedDlg.detail} 足迹=${stackedDlg.note}`);
  // 键盘漫游下「继续漫游」不该抢指针锁：stub 掉 requestPointerLock 记账，
  // 同时验证焦点回到 3D 屏、仍在键盘漫游态（负向注入：改回无条件锁 → 请求数 1 判红）
  await cdp.eval("window.__plAsk = 0; HTMLCanvasElement.prototype.requestPointerLock = function(){ window.__plAsk++; return Promise.resolve(); };");
  await cdp.eval("document.getElementById('detail-continue').click()");
  await sleep(350);
  const contRoam = JSON.parse(await cdp.eval(`(() => JSON.stringify({
    hidden: document.getElementById('spot-detail-modal').hidden,
    pl: window.__plAsk,
    cam: window.__nsCam ? window.__nsCam() : null,
    focus: document.activeElement ? (document.activeElement.id || document.activeElement.tagName) : 'null',
  }))()`));
  check('键盘漫游按「继续漫游」不抢指针锁，焦点回到 3D 屏继续走',
    contRoam.hidden === true && contRoam.pl === 0 && !!contRoam.cam
      && contRoam.cam.kbd === true && contRoam.cam.locked === false && contRoam.focus === 'stage',
    `弹窗关闭=${contRoam.hidden} 请求指针锁=${contRoam.pl} kbd=${contRoam.cam && contRoam.cam.kbd} `
      + `locked=${contRoam.cam && contRoam.cam.locked} 焦点=${contRoam.focus}`);
  await cdp.key('e', 'KeyE', 69);
  const noteBack = await waitFor(async () => (await cdp.eval("!document.getElementById('note-modal').hidden")) === true, 3000);
  check('解说弹窗关掉后漫游热键恢复（E 能开足迹弹窗）', noteBack === true, '足迹弹窗=' + noteBack);
  await cdp.key('Escape', 'Escape', 27);
  await sleep(300);

  // 8) 控制台报错
  //    分三类看：脚本异常与自有资源加载失败一律红；外域图床/接口（360 图床、
  //    百度静态图）连不上只作为"环境网络"计数打出来 —— 它们本来就不在站点
  //    控制范围内，混在一起会让这条闸在弱网环境里天天假红，真错误反而被淹没。
  //    浏览器扩展的报错同理单独计数，不能算到站点头上。
  const allErrs = cdp.logs.filter(l => /error|exception/i.test(l.type));
  const extErrs = allErrs.filter(isExternalAssetFailure);
  const extNoise = allErrs.filter(l => !isExternalAssetFailure(l) && isExtensionNoise(l));
  const fetchNoise = allErrs.filter(l => !isExternalAssetFailure(l) && !isExtensionNoise(l) && isThirdPartyFetchNoise(l));
  const errs = allErrs.filter(l => !isExternalAssetFailure(l) && !isExtensionNoise(l) && !isThirdPartyFetchNoise(l));
  const aside = [
    extErrs.length ? `${extErrs.length} 条外域资源不可达` : '',
    extNoise.length ? `${extNoise.length} 条浏览器扩展噪声` : '',
    fetchNoise.length ? `${fetchNoise.length} 条扩展侧栏的跨域请求` : '',
  ].filter(Boolean).join('、');
  check('无控制台错误（外域资源与扩展噪声不计）', errs.length === 0, errs.length
    ? errs.slice(0, 3).map(e => (e.text || '').slice(0, 60) + ' @' + (e.url || '').slice(-60)).join(' | ')
    : '干净' + (aside ? `（另有 ${aside}）` : ''));

  // 9) 分享链接直达：地址里带景点名，重开页面就该打开这一处
  //    （放在最后，因为这一步会重新加载整个页面）
  //    这里是「等状态」不是「等固定时间」：线上一次冷启动要先过欢迎页、再下本省
  //    简介分片，2026-12-01 实测到弹窗打开要 5.9s，原来写死 sleep(2800) 读到的是
  //    「欢迎页还没退、地址刚被改写成城市级」，于是判成打不开（本地 0ms RTT 只是侥幸）。
  await cdp.navigate(BASE.replace(/\/$/, '') + '#/' + encodeURIComponent('江苏') + '/'
    + encodeURIComponent('苏州') + '/' + encodeURIComponent('拙政园'));
  const readDeep = () => cdp.eval(`(() => {
    const m = document.getElementById('intro-modal');
    const t = (document.getElementById('intro-name') || {}).textContent || '';
    return JSON.stringify({
      open: !!m && !m.hidden,
      title: t.trim(),
      hash: location.hash,
    });
  })()`);
  const deepRaw = await waitFor(async () => {
    const raw = await readDeep();
    const o = JSON.parse(raw);
    return (o.open && o.title.indexOf('拙政园') >= 0) ? raw : 0;
  }, 15000) || await readDeep();
  const deep = JSON.parse(deepRaw);
  check('分享链接直达景点', deep.open && deep.title.indexOf('拙政园') >= 0,
    `open=${deep.open} 标题="${deep.title}" hash=${deep.hash}`);

  // 9b) 直达链接的封面必须是真照片
  //     首次进站时图片库（118KB，懒加载）还没就绪，封面会落到 canvas 占位图
  //     （src 是 data:image/jpeg;base64）。这条专门守"分享给别人打开看到渐变"。
  const deepCover = await waitFor(async () => {
    const r = await cdp.eval(`(() => {
      const i = document.querySelector('#intro-cover img');
      if (!i) return '';
      return i.src.startsWith('data:') ? '' : i.naturalWidth > 0 ? i.src : '';
    })()`);
    return r || 0;
  }, 10000);
  check('直达链接封面是真实照片', !!deepCover && !String(deepCover).startsWith('data:'),
    deepCover ? String(deepCover).slice(-52) : '仍是占位图');

  // 9b-2) 直达链接的「同城别处」也要回填
  //       图片库没就绪时 getSpotCover() 只能给 SVG 占位（naturalWidth 600，src 是 data:），
  //       而以前只有封面有人回填，这一排 6 格会一直停在「实景图加载中」——分享出去
  //       的链接，对方看到的就是六块渐变。现在库到货后按序重画（app.js renderRelated）。
  //       ⚠ 别拿"已经解码出来"当判据：这些图带 loading="lazy"，在 800×600 的窗口里
  //         本来就可能一直不请求。这里改判两件事——src 已经不是 data: 占位，
  //         且这条地址真能取到图（用 new Image 强发一次请求）。
  const deepRel = await waitFor(async () => {
    const r = await cdp.eval(`(() => {
      const imgs = [...document.querySelectorAll('#intro-related img')];
      const real = imgs.filter(i => i.src && !i.src.startsWith('data:'));
      return real.length >= Math.min(imgs.length, 6) ? real.length : 0;
    })()`);
    return r || 0;
  }, 12000);
  const deepRelProbe = await cdp.eval(`new Promise(res => {
    const im = document.querySelector('#intro-related img');
    if (!im || !im.src || im.src.startsWith('data:')) return res('placeholder');
    const p = new Image();
    p.onload = () => res('ok:' + p.naturalWidth);
    p.onerror = () => res('error');
    p.src = im.src;
    setTimeout(() => res('timeout'), 6000);
  })`);
  check('直达链接的「同城别处」会补上真图（不再停在占位）',
    deepRel >= 1 && /^ok:\d+$/.test(String(deepRelProbe)),
    deepRel ? deepRel + ' 张已回填，首图 ' + deepRelProbe : '仍是 SVG 占位');

  // 9b-3) 详情弹窗不再等本省简介分片
  //       分享直达（或本省分片还没缓存时点开）以前要 await 6~40KB 的分片才出现弹窗：
  //       弱网下慢半秒到一秒，请求被掐断/挂住时弹窗干脆不出来。现在弹窗先出
  //       （手写兜底句），分片到货后再换真实正文与来源。把四川那片扣在 Fetch 里验证。
  descHold = true;
  descHeld.length = 0;
  await cdp.navigate('about:blank');
  await cdp.navigate(BASE.replace(/\/$/, '') + '#/' + encodeURIComponent('四川') + '/'
    + encodeURIComponent('成都') + '/' + encodeURIComponent('杜甫草堂'));
  await waitFor(async () => descHeld.length > 0, 12000);
  const heldOpenRaw = await waitFor(async () => {
    const raw = await cdp.eval(`(() => {
      const m = document.getElementById('intro-modal');
      if (!m || m.hidden) return '';
      return JSON.stringify({
        title: (document.getElementById('intro-name') || {}).textContent || '',
        desc: (document.getElementById('intro-desc') || {}).textContent || '',
        srcHidden: (document.getElementById('intro-source') || {}).hidden !== false,
      });
    })()`);
    return raw || 0;
  }, 5000);
  const heldOpen = heldOpenRaw ? JSON.parse(heldOpenRaw) : null;
  const earlyDesc = heldOpen ? heldOpen.desc : '';
  check('简介分片被扣住时详情弹窗照样打开（先用手写兜底句）',
    !!heldOpen && heldOpen.title.trim() === '杜甫草堂'
      && earlyDesc.trim().length > 0 && heldOpen.srcHidden === true,
    heldOpen ? `标题="${heldOpen.title.trim()}" 兜底 ${earlyDesc.trim().length} 字，来源隐藏=${heldOpen.srcHidden}，扣住 ${descHeld.length} 片`
      : '分片仍被扣住时弹窗没有出现');
  descHold = false;
  for (const rid of descHeld) await cdp.send('Fetch.continueRequest', { requestId: rid }).catch(() => {});
  const filledOpen = await waitFor(async () => {
    const raw = await cdp.eval(`(() => {
      const m = document.getElementById('intro-modal');
      if (!m || m.hidden) return '';
      const s = document.getElementById('intro-source');
      return JSON.stringify({
        desc: (document.getElementById('intro-desc') || {}).textContent || '',
        src: !!(s && !s.hidden && s.querySelector('a')),
      });
    })()`);
    if (!raw) return 0;
    const o = JSON.parse(raw);
    return (o.src && o.desc !== earlyDesc && o.desc.trim().length > earlyDesc.trim().length) ? o : 0;
  }, 12000);
  check('简介分片到货后自动换成真实词条（正文与来源，不必重开弹窗）',
    !!filledOpen && filledOpen.src && filledOpen.desc !== earlyDesc,
    filledOpen ? `兜底 ${earlyDesc.trim().length} 字 → 真实 ${filledOpen.desc.trim().length} 字，来源已显示`
      : '分片到货后正文没有更新');

  // 9c) 没来过的访客点开分享链接
  //     最常见的分享场景：对方是全新访客（没有昵称）。原来会先撞上
  //     "怎么称呼你"的欢迎页，看不到分享的那处景点。
  await cdp.eval("localStorage.clear()");
  await cdp.navigate(BASE.replace(/\/$/, '') + '#/' + encodeURIComponent('江苏') + '/'
    + encodeURIComponent('苏州') + '/' + encodeURIComponent('拙政园'));
  const guest = await waitFor(async () => {
    const r = await cdp.eval(`(() => {
      const m = document.getElementById('intro-modal');
      if (!m || m.hidden) return '';
      const gate = document.getElementById('gate');
      return JSON.stringify({
        name: (document.getElementById('intro-name') || {}).textContent || '',
        gate: gate ? !gate.hidden : false,
        user: (JSON.parse(localStorage.getItem('other-side-wuxi-v1') || '{}').user || ''),
      });
    })()`);
    return r || 0;
  }, 15000);
  const g = guest ? JSON.parse(guest) : {};
  check('新访客点分享链接直接看到景点', g.name === '拙政园' && g.gate === false,
    `景点="${g.name || ''}" 欢迎页=${g.gate} 称呼="${g.user || ''}"`);

  // 9d) 同名景点简介不串城
  //     简介库原先只按景点名做键，惠州西湖直接复用了杭州西湖那段话
  //     （"位于浙江省杭州旧城西侧"），清远丹霞山显示的是韶关的。
  // minLen：没有维基词条的景点，详情里只剩一句手写文案（「海上仙山。」5 字）。
  // 原先写死 6 字，会把「弹窗已打开但只有手写文案」误判成没打开，断言因此假失败。
  const openSpotByHash = async (prov, city, name, minLen = 6) => {
    await cdp.navigate(BASE.replace(/\/$/, '') + '#/' + encodeURIComponent(prov) + '/'
      + encodeURIComponent(city) + '/' + encodeURIComponent(name));
    const raw = await waitFor(async () => {
      const j = await cdp.eval(`(() => {
        const m = document.getElementById('intro-modal');
        if (!m || m.hidden) return '';
        // 必须确认弹窗里是**这一处**：切景点是同文档 hash 跳转，详情页会先保留
        // 上一处的 DOM 再异步换成新的，只判"弹窗开着且有文案"会把上一处的名字
        // 和简介当成目标景点的结果（同片重试那条断言就是这样偶发假失败的）。
        if ((document.getElementById('intro-name') || {}).textContent !== ${JSON.stringify(name)}) return '';
        const d = (document.getElementById('intro-desc') || {}).textContent || '';
        if (d.length < ${minLen}) return '';
        const cv = document.querySelector('#intro-cover img');
        return JSON.stringify({
          name: (document.getElementById('intro-name') || {}).textContent || '',
          desc: d,
          // src 在桌面宽度下是 3:1 宽幅变体（img/detail/*.webp），data-orig 才是
          // 原始实景照地址（img/baike/*.jpg）——判「有本地实景照」看后者。
          cover: (cv && cv.getAttribute('src')) || '',
          coverOrig: (cv && cv.getAttribute('data-orig')) || '',
        });
      })()`);
      return j || 0;
    }, 15000);
    if (!raw) return { name: '', desc: '', cover: '', coverOrig: '' };
    const out = JSON.parse(raw);
    // 封面是异步补的：直达链接进来时图片库未必就绪，openSpot 会先铺占位、库到货后再换真图。
    // 原实现只看第一眼，线上就把「还没换上来」记成了「没有封面」。这里最多再等 3s。
    if (!out.cover) {
      const cv = await waitFor(async () => {
        const s = await cdp.eval("((document.querySelector('#intro-cover img')||{}).src) || ''");
        return s || null;
      }, 3000);
      if (cv) out.cover = cv;
    }
    if (!out.coverOrig) out.coverOrig = '';
    return out;
  };
  const hz = await openSpotByHash('广东', '惠州', '西湖');
  check('同名景点简介不串城（惠州西湖）',
    hz.name === '西湖' && hz.desc.indexOf('惠州') >= 0 && hz.desc.indexOf('杭州') < 0,
    hz.desc.slice(0, 34) || '(无简介)');

  // 9e) 重名景点的坐标也不能串城
  //     坐标库原先和简介库一样只按景点名做键，惠州西湖拿到的是杭州那条
  //     （120.14,30.24），小地图一点开就把人放到杭州西湖边上。
  //     现在按「省|市|名」分键，判不出归属的宁可不显示。
  const mapLocationOf = async () => {
    const raw = await cdp.eval(`(() => {
      const box = document.getElementById('intro-map');
      const img = document.getElementById('map-img');
      const src = (img && (img.getAttribute('data-src') || img.src)) || '';
      let loc = null;
      try { loc = new URL(src).searchParams.get('location'); } catch (e) { loc = null; }
      const xy = loc ? loc.split(',').map(Number) : null;
      return JSON.stringify({ hidden: !box || box.hidden, loc: xy && xy.length === 2 ? xy : null });
    })()`);
    return JSON.parse(raw);
  };
  await sleep(1200);
  const hzMap = await mapLocationOf();
  const hzNear = hzMap.loc && Math.abs(hzMap.loc[0] - 114.41) < 1.5
    && Math.abs(hzMap.loc[1] - 23.11) < 1.5;
  check('惠州西湖的小地图不指向杭州',
    hzMap.hidden || !!hzNear,
    hzMap.hidden ? '未显示（该处无本地坐标）' : 'location=' + String(hzMap.loc));

  const hzHome = await openSpotByHash('浙江', '杭州', '西湖');
  await sleep(1500);
  // 先等上一处的底图落定（解码完成或已明确降级），再往下注入「掐断」。
  // 固定 sleep 靠不住：本地底图有时几百毫秒就解码完，有时要等满 6s 超时；
  // 上一处请求还悬着时注入，掐断会落到它身上，故宫那条反而"正常出图"，
  // 紧接着的「不再重复请求」也会跟着误判（实测就是这样连挂三条）。
  await waitFor(async () => {
    const s = await readMap();
    return (!s.hidden && (mapDecoded(s) || s.failShown)) ? s : 0;
  }, 14000);
  const hzHomeMap = await mapLocationOf();
  const hzHomeNear = hzHomeMap.loc && Math.abs(hzHomeMap.loc[0] - 120.15) < 0.6
    && Math.abs(hzHomeMap.loc[1] - 30.25) < 0.6;
  check('杭州西湖的小地图落在杭州',
    hzHome.name === '西湖' && !!hzHomeNear,
    hzHomeMap.hidden ? '小地图未显示' : 'location=' + String(hzHomeMap.loc));

  // 9e-2) 底图接口被拦时必须降级，不能留一块空白框 + 点不动的档位按钮
  //       用 Fetch 掐断一次静态图请求（模拟国内网络拦 api.map.baidu.com 或
  //       AK 白名单对不上新域名）。降级后「在百度地图打开」必须还在 ——
  //       那条链接不走静态图接口，是这种情况下唯一还有用的出口。
  //       这条在任何网络环境下都可复现，不依赖接口到底通不通。
  // 只改 hash，不整页导航，让路由自己开详情。
  // ⚠ 切景点后，弹窗里的小地图 DOM 在新一处 renderStaticMap 跑起来之前仍是
  //   上一处的旧图（已解码，看着像"已落定"）。不等地址换代就点档位按钮，会点
  //   到上一处的闭包：掐断的是上一处的图，紧接着这一处自己的图正常加载又把降级
  //   态抹掉，整段 5 条连锁假红（2026-12-19 实测）。所以先记下旧地址，等到
  //   地图地址真的换成本处的、且已解码/降级，再动手。
  const bjPrevMapSrc = await cdp.eval("(document.getElementById('map-img')||{}).src || ''");
  const bjHash = '#/' + encodeURIComponent('北京') + '/'
    + encodeURIComponent('北京') + '/' + encodeURIComponent('故宫');
  await cdp.eval(`location.hash = ${JSON.stringify(bjHash)}`);
  await waitFor(async () => (await cdp.eval(
    "(document.getElementById('intro-name')||{}).textContent || ''")) === '故宫', 8000);
  // 故宫的底图在本会话更早的时候已经显示过（3D/全景段），同一地址会直接走
  // 浏览器的图像解码缓存、**根本不发请求**，"掐断"就无从谈起（实测 hits=0，
  // 图 1024x768 直接出来，后面三条跟着全挂）。所以先等这一处的默认底图落定
  // （解码或已降级），再切一个当前没用着的视野档，换出必然要重新下载的地址，
  // 掐断才落得到实处。
  // 两个动作不能叠在一起：切档请求若落进上一次 paint 的收尾里，掐断虽然命中，
  // 这一处的降级回调却不触发（实测 5 条连锁失败）。
  await waitFor(async () => {
    const s = await readMap();
    return (!s.hidden && s.src && s.src !== bjPrevMapSrc
      && (mapDecoded(s) || s.failShown)) ? s : 0;
  }, 14000);
  const settledBeforeBlock = await readMap();
  if (!settledBeforeBlock.failShown) {
    mapBlockOnce = true;
    await cdp.eval(`(() => {
      const btn = ['block', 'area', 'city']
        .map(k => document.getElementById('map-view-' + k))
        .find(b => b && !b.classList.contains('on'));
      if (btn) btn.click();
      return 1;
    })()`);
  }
  let blocked = await waitFor(async () => {
    const s = await readMap();
    return (!s.hidden && s.failShown) ? s : 0;
  }, 12000);
  // 若前面的失败记忆还在（5 分钟内），区块会直接降级、请求根本没发出去，
  // 那样"被掐断"这条路径就没被真正验证。点一次重试，让请求真的发出去再掐断。
  // ⚠ 重试这一次也必须重新置位 mapBlockOnce：接口本身就不通的环境里，
  //   上面「切视野档」分支根本不会执行（进段时已降级），开关一直是 false，
  //   重试发出的请求没人拦 → mapBlockHits 恒为 0，断言就按 hits===1 判红。
  //   按下重试后要等这一请求真的被掐断，再重读降级态；否则读到的是点击前的旧状态。
  if (mapBlockHits === 0) {
    mapBlockOnce = true;
    await cdp.eval("(()=>{const b=document.getElementById('map-retry'); if(b && !b.hidden) b.click(); return 1})()");
    await waitFor(async () => mapBlockHits > 0, 12000);
    blocked = await waitFor(async () => {
      const s = await readMap();
      return (!s.hidden && s.failShown) ? s : 0;
    }, 12000);
  }
  check('底图被掐断时明确降级（不留空白框）',
    !!blocked && blocked.frameHidden === true && blocked.liveBtns === 0 && mapBlockHits === 1,
    !blocked ? '等不到降级说明（区块仍空转）：底图请求 ' + mapReqSeen
      + ' 次、掐断 ' + mapBlockHits + ' 次'
      : '图框隐藏=' + blocked.frameHidden + ' 残留按钮=' + blocked.liveBtns
        + ' 掐断=' + mapBlockHits + ' 次');
  check('降级后仍留有可用的地图出口',
    !!blocked && /api\.map\.baidu\.com\/marker/.test(blocked.link),
    blocked ? (blocked.link ? '有' : '无') : '—');

  // 9e-3) 接口不可用的结论要在本会话里复用：AK 白名单对不上是全局性的，
  //       如果每换一处景点都重新等 6 秒超时，连着看几处就是一片空白骨架屏。
  //       降级后再开一处有坐标的景点，必须秒降级、且不再白发一次请求。
  const reqBeforeSecond = mapReqSeen;
  const t0 = Date.now();
  const hzHash2 = '#/' + encodeURIComponent('浙江') + '/'
    + encodeURIComponent('杭州') + '/' + encodeURIComponent('西湖');
  await cdp.eval(`location.hash = ${JSON.stringify(hzHash2)}`);
  await waitFor(async () => (await cdp.eval(
    "(document.getElementById('intro-name')||{}).textContent || ''")) === '西湖', 8000);
  const blocked2 = await waitFor(async () => {
    const s = await readMap();
    return (!s.hidden && s.failShown) ? s : 0;
  }, 9000);
  const waitMs = Date.now() - t0;
  check('已知接口不可用时立即降级（不再每处空等 6 秒）',
    !!blocked2 && waitMs < 4500, '耗时 ' + waitMs + 'ms（超时阈值 6000ms）');
  check('降级态不再重复发注定失败的底图请求',
    mapReqSeen === reqBeforeSecond, '新增请求 ' + (mapReqSeen - reqBeforeSecond) + ' 次');

  // 9e-4) 降级稿必须有「重新加载底图」：网络恢复（或换了域名/白名单修好）后
  //       不用刷新整页。点一下要真重载，成功则把图框和档位按钮一起恢复。
  //
  // ⚠ 别把"重载"等同于"发网络请求"：同一个 URL 之前已经成功解码过时，浏览器
  //   直接拿解码缓存铺图（Network.setCacheDisabled 只关 HTTP 缓存，管不到文档内
  //   的图像解码缓存），此时不会出现 Fetch.requestPaused，请求计数是 0；
  //   而接口不可达的环境里图片缓存不下来，重试必然发请求并再次失败。
  //   两种网络状态下都成立的口径是：要么有新请求，要么图真的解码出来了 —— 且
  //   (a) 解码后的自然尺寸必须不同于点击前（降级态是 0x0），否则等于没重载；
  //   (b) 铺出来的必须是**这一处**景点的小地图，不能留上一处的旧图。
  const retryShown = await cdp.eval(
    "(()=>{const b=document.getElementById('map-retry');return !!b && !b.hidden;})()");
  const beforeRetry = await readMap();
  const reqBeforeRetry = mapReqSeen;
  await cdp.eval("(()=>{const b=document.getElementById('map-retry'); if(b) b.click(); return 1})()");
  const retried = await waitFor(async () => {
    const s = await readMap();
    return (mapDecoded(s) || s.failShown) ? s : 0;
  }, 12000);
  const retryReq = mapReqSeen - reqBeforeRetry;
  const retryDecoded = !!retried && mapDecoded(retried) && retried.nat !== beforeRetry.nat;
  // 杭州西湖坐标 120.141667,30.245833（与上面 9e 的 hzHomeNear 同一处）
  const retrySameSpot = retryDecoded ? retried.src.indexOf('120.141667') >= 0 : true;
  check('降级态有「重新加载底图」且点击后确实重载',
    retryShown === true && (retryReq > 0 || (retryDecoded && retrySameSpot)),
    '按钮可见=' + retryShown + ' 网络请求=' + retryReq + ' 次'
      + (retryDecoded ? '，解码恢复 ' + beforeRetry.nat + '→' + retried.nat
        + (retrySameSpot ? '（本景点）' : '（坐标不是本景点！）') : ''));
  check('重试成功则图框与档位按钮恢复',
    !!retried && (!mapDecoded(retried) || (retried.frameHidden === false && retried.liveBtns > 0)),
    retried ? (mapDecoded(retried) ? '已恢复 ' + retried.nat : '接口仍不通，保持降级')
      : '重试后一直空转');

  // 9f) 重名景点的封面不能串城
  //     图片库和简介库一样，长期只按景点名做键：惠州西湖的封面其实是杭州西湖，
  //     武汉东湖拿到的是绍兴东湖的石壁。现在按「省|市|名」分城存，
  //     没抓到本地照的那一处显示主题占位图（data:），也不借外地照片。
  const hzCover = (hzHome.coverOrig || hzHome.cover || '').split('/').pop();
  const hzLocalCover = (hz.coverOrig || hz.cover || '').split('/').pop();
  check('同名景点封面不串城（两处西湖不同图）',
    !!hzLocalCover && !!hzCover && hzLocalCover !== hzCover
      && (hz.coverOrig || '').indexOf('img/baike/') >= 0
      && (hzHome.coverOrig || '').indexOf('img/baike/') >= 0,
    `惠州=${hzLocalCover || (hz.cover || '').slice(0, 18)} 杭州=${hzCover || (hzHome.cover || '').slice(0, 18)}`);

  // 2026-12-21：23 处缺主图景点全部补齐（马鞍山太白楼改用采石矶那处的词条图），
  // 已经没有「分城键没照片」的数据样本了——「查无此条 → 占位图」的行为由 unit_test
  // 用一个不存在的名字守着。这里改守补图后的结果：马鞍山太白楼拿到自己的本地照片，
  // 不再回落占位图，也不借用济宁太白楼那一张。
  const tb = await openSpotByHash('安徽', '马鞍山', '太白楼', 2);
  const tbJn = await openSpotByHash('山东', '济宁', '太白楼', 2);
  check('补图后的马鞍山太白楼有自己的照片，不借济宁那张',
    tb.name === '太白楼' && tbJn.name === '太白楼'
      && (tb.coverOrig || '').indexOf('img/baike/') >= 0
      && (tbJn.coverOrig || '').indexOf('img/baike/') >= 0
      && tb.coverOrig !== tbJn.coverOrig,
    `马鞍山=${(tb.coverOrig || tb.cover).split('/').pop()} 济宁=${(tbJn.coverOrig || tbJn.cover).split('/').pop()}`);

  // 2026-11-29：铜陵凤凰山原来挂的是杭州那张（标题里没有「铜陵」，闸门却放行了），
  // 换图后必须真的拿到本地实景照 —— 只改数据不重导出时这里会红。
  const tl = await openSpotByHash('安徽', '铜陵', '凤凰山', 2);
  check('换过图的铜陵凤凰山有自己的照片，不借杭州那张',
    tl.name === '凤凰山' && (tl.coverOrig || '').indexOf('img/baike/') >= 0,
    '封面=' + ((tl.coverOrig || tl.cover) ? (tl.coverOrig || tl.cover).slice(0, 34) : '(空)'));

  // 呼和浩特那座寺院本名「大召寺」（无量寺），「大昭寺」是拉萨的。
  // 以前列表里写成大昭寺，与拉萨同名，抓回来只能是拉萨的正文，所以一直只显示手写的一句话。
  // 11-13 改名重抓后它有了自己的词条，但仍不能带上拉萨的任何字眼。
  const hh = await openSpotByHash('内蒙古', '呼和浩特', '大召寺');
  check('呼和浩特的寺院用大召寺的词条，不套拉萨大昭寺',
    hh.name === '大召寺' && hh.desc.indexOf('呼和浩特') >= 0
      && hh.desc.indexOf('拉萨') < 0 && hh.desc.indexOf('八廓街') < 0,
    hh.desc.slice(0, 34) || '(无简介)');

  // 9g) 景点不能挂错城市
  //     同一处景观被顺手抄到相邻的旅游集散城市时，列表页完全看不出来（卡片只显示名字），
  //     点进详情才发现正文写着「位于石嘴山市平罗县」。11-13 逐条核过这五处：
  //     清远丹霞山（韶关）、银川沙湖（石嘴山）、三亚呀诺达（保亭）、
  //     伊犁赛里木湖（博州）、齐齐哈尔嫩江湾（白城）。
  //     这里同时守两头：错的那座城市不再列出，对的那座必须还在。
  const citySpotNames = async (prov, city) => {
    await cdp.navigate(BASE.replace(/\/$/, '') + '#/' + encodeURIComponent(prov) + '/'
      + encodeURIComponent(city));
    const raw = await waitFor(async () => {
      const j = await cdp.eval(`(() => {
        const hs = [...document.querySelectorAll('#spot-grid .spot-card .spot-body h3')];
        if (!hs.length) return '';
        return JSON.stringify(hs.map(h => h.textContent.trim()));
      })()`);
      return j || 0;
    }, 15000);
    return raw ? JSON.parse(raw) : [];
  };
  const qy = await citySpotNames('广东', '清远');
  check('挂错城市的景点已挪走（清远不再有丹霞山）',
    qy.length > 0 && qy.indexOf('丹霞山') < 0 && qy.indexOf('飞来峡') >= 0,
    '清远：' + (qy.join('、') || '(空)'));
  const sg = await citySpotNames('广东', '韶关');
  check('丹霞山仍在韶关', sg.indexOf('丹霞山') >= 0, '韶关：' + (sg.join('、') || '(空)'));
  const yc = await citySpotNames('宁夏', '银川');
  check('沙湖不再挂在银川（换成银川自己的湿地公园）',
    yc.indexOf('沙湖') < 0 && yc.indexOf('鸣翠湖') >= 0, '银川：' + (yc.join('、') || '(空)'));
  const szs = await citySpotNames('宁夏', '石嘴山');
  check('沙湖仍在石嘴山', szs.indexOf('沙湖') >= 0, '石嘴山：' + (szs.join('、') || '(空)'));

  // 泛名景点：维基词条标题与景点名一模一样，正文讲的却是别处的同一名字
  // （长岛→纽约长岛、铁塔→济宁崇觉寺铁塔）。这类错位标题层面看不出来，
  // 只有把首段挂上去才知道，所以在这一层守一道。
  // 这两处正确的结局是「没有维基词条」→ 回退手写一句话（长岛只有 5 字），
  // 所以 minLen 传 2，让断言能读到弹窗，而不是超时后误判成打不开。
  const cd = await openSpotByHash('山东', '烟台', '长岛', 2);
  check('泛名景点不套外地词条（烟台长岛）',
    cd.name === '长岛' && cd.desc.indexOf('纽约') < 0 && cd.desc.indexOf('美国') < 0,
    cd.desc.slice(0, 34) || '(弹窗未打开)');

  const kf = await openSpotByHash('河南', '开封', '铁塔', 2);
  check('泛名景点不套外地词条（开封铁塔）',
    kf.name === '铁塔' && kf.desc.indexOf('济宁') < 0 && kf.desc.indexOf('崇觉寺') < 0,
    kf.desc.slice(0, 34) || '(弹窗未打开)');

  // 详情主图的像素供给：卡片/封面在 2x 屏上渲染 316 CSS px，要 632 设备像素。
  // 开封铁塔原来挂的是图搜缩略图 400×266（放大 1.6 倍，糊），2026-11-24 起
  // 按百科原图重制成 800 宽。这条守「真到了浏览器也够大」，不只是数据层面数字好看。
  // 注意封面在 #intro-cover 里（不是 3D 场景那个 #detail-img），且图库懒加载，
  // 直达详情时先占位、库就绪后回填 —— 要等，不能立刻读。
  const kfImg = await waitFor(async () => {
    const v = await cdp.eval("(()=>{const i=document.querySelector('#intro-cover img');" +
      "return i&&i.complete&&i.naturalWidth>0?{w:i.naturalWidth,h:i.naturalHeight,dt:i.src.slice(0,5),cs:i.currentSrc||''}:0;})()");
    return v && v.w > 0 ? v : 0;
  }, 8000);
  // 桌面宽度下封面走 3:1 宽幅变体（tools/detail_webp.py），高度变成 w/3 是预期；
  // 要守的是「宽度仍是源图的 800，没有被放大的小图顶替」。窄屏/缺变体时仍验高度。
  const kfWide = !!kfImg && /\/img\/detail\/.+\.webp$/.test(kfImg.cs || '');
  check('详情主图不是被放大的小图（开封铁塔 ≥700px 宽）',
    !!kfImg && kfImg.w >= 700 && (kfWide ? Math.abs(kfImg.h - Math.round(kfImg.w / 3)) <= 1 : kfImg.h >= 400),
    kfImg ? kfImg.w + 'x' + kfImg.h + (kfWide ? '（3:1 宽幅变体）' : '') : '(主图一直没解码出来)');

  // 人工拉黑（data/desc_block.json）的两处：词条标题对得上、正文却完全是另一样东西，
  // 自动校验只能判「地域」，这两条只能靠黑名单守。西塘是宁波的西塘河、
  // 安阳岳飞庙拿到的是开封朱仙镇的庙，都属同省异市，跨省规则拦不住。
  const xt = await openSpotByHash('浙江', '嘉兴', '西塘', 2);
  check('同名异物不套别人的词条（嘉兴西塘）',
    xt.name === '西塘' && xt.desc.indexOf('宁波') < 0 && xt.desc.indexOf('西塘河') < 0,
    xt.desc.slice(0, 34) || '(弹窗未打开)');

  const yf = await openSpotByHash('河南', '安阳', '岳飞庙', 2);
  check('同名异物不套别人的词条（安阳岳飞庙）',
    yf.name === '岳飞庙' && yf.desc.indexOf('开封') < 0 && yf.desc.indexOf('朱仙镇') < 0,
    yf.desc.slice(0, 34) || '(弹窗未打开)');

  // 9f) 详情页「历史沿革」整段不能讲别的城市
  //     短简介有地域闸门，长介绍原先没有：抓回来只要不是消歧义页就入库，
  //     于是嘉兴南湖的历史沿革是唐山南湖公园的采煤沉陷区修复史、
  //     青岛金沙滩的是山西朔州金沙滩镇的镇史、梧州中山公园的是北京中山公园。
  //     整段正文全在讲别处，比没有正文糟得多，而且不报错不 404。
  const longTextOf = async (prov, city, name) => {
    await openSpotByHash(prov, city, name, 2);
    // 6s 而不是原来的 3s：本机到 GitHub Pages 边缘实测 1.3~1.5s/请求，
    // 一市一片 4~30KB，但前面几处仍在排队时，3s 会把"还在路上"读成"被清空"。
    // 判据没变（仍要求真的读到正文），只是不再用一个拍脑袋的短期限去卡它。
    // 12-01 线上慢到单页冷启动 15s，6s 又把拙政园读成"被清空"——窗口放到 15s。
    for (let i = 0; i < 60; i++) {
      const t = await cdp.eval(`(() => {
        const box = document.getElementById('intro-history');
        if (!box || box.hidden) return '';
        return (document.getElementById('hist-text') || {}).textContent || '';
      })()`);
      if (t) return t;
      await sleep(250);
    }
    return '';
  };
  const jt = await longTextOf('浙江', '嘉兴', '南湖');
  check('历史沿革不串城（嘉兴南湖不写唐山）',
    jt.indexOf('唐山') < 0 && jt.indexOf('开滦') < 0,
    jt ? jt.slice(0, 34) : '(无长介绍，符合预期)');

  const js2 = await longTextOf('山东', '青岛', '金沙滩');
  check('历史沿革不串城（青岛金沙滩不写朔州）',
    js2.indexOf('朔州') < 0 && js2.indexOf('怀仁') < 0,
    js2 ? js2.slice(0, 34) : '(无长介绍，符合预期)');

  // 9f-2) 同名异地清单页：整段是「万佛山 (东安)…万佛山 (凤冈)…」这种各地同名
  //      景点的罗列，正文里没有「可以指」，老的消歧义闸门抓不到。页面上表现为
  //      遂宁灵泉寺的历史沿革是鄂州/汕头/柳州五座寺庙的清单。
  //      另有两条是短简介对、长介绍配到了同名的另一处（潮州牌坊街 → 济宁），
  //      记在 data/long_block.json，只挡长介绍。
  const pfj = await longTextOf('广东', '潮州', '牌坊街');
  check('历史沿革不串城（潮州牌坊街不写济宁礼拜堂）',
    pfj.indexOf('济宁') < 0 && pfj.indexOf('礼拜堂') < 0,
    pfj ? pfj.slice(0, 34) : '(无长介绍，符合预期)');

  const dcs = await longTextOf('黑龙江', '齐齐哈尔', '大乘寺');
  check('历史沿革不串城（齐齐哈尔大乘寺不写邯郸）',
    dcs.indexOf('邯郸') < 0,
    dcs ? dcs.slice(0, 34) : '(无长介绍，符合预期)');

  const lqs = await longTextOf('四川', '遂宁', '灵泉寺');
  check('历史沿革不再是同名景点清单（遂宁灵泉寺不写鄂州/汕头）',
    lqs.indexOf('鄂州') < 0 && lqs.indexOf('汕头') < 0 && lqs.indexOf('柳州市') < 0,
    lqs ? lqs.slice(0, 34) : '(无长介绍，符合预期)');

  // 反向守一条：正常的景点不能因为清洗被连带清空
  const zzy = await longTextOf('江苏', '苏州', '拙政园');
  check('正常景点的历史沿革还在（拙政园）',
    zzy.length > 40 && zzy.indexOf('园林') >= 0,
    zzy.slice(0, 30) || '(被清空了)');

  // 9f-3) 正文里不许印出维基排版标记。
  //      「历史沿革」是 textContent 渲染（不解释 HTML），正文却取自维基词条全文：
  //      小节标题「== 参考资料 ==」、存档标签「（页面存档，存于互联网档案馆）」、
  //      编辑链接「[编]」都会原样上屏。盘山那一条末尾整段是「== 参考资料 ==」+
  //      书目清单，是这类的典型。
  const psh = await longTextOf('天津', '天津', '盘山');
  check('历史沿革不印出维基排版标记（盘山）',
    psh.length > 40 && !/={2,}|参考资料|页面存档|\[编\]|维基共享资源/.test(psh),
    psh ? '「' + psh.slice(0, 26) + '…」尾「' + psh.slice(-24) + '」' : '(无长介绍)');

  // 9f-4) 历史沿革开头不复读简介末句。
  //      西湖简介以「中国主要的观赏性淡水湖泊之一。」收尾，长介绍正好从这一句起，
  //      于是详情页上下两段以同一句话开头。原判据只认 ≥40 字的重复，这类十来字的
  //      判断句全被放过（190 处）。
  const xh = await longTextOf('浙江', '杭州', '西湖');
  check('历史沿革开头不复读简介末句（西湖）',
    xh.length > 40 && !xh.startsWith('中国主要的观赏性淡水湖泊之一'),
    xh.slice(0, 26) || '(无长介绍)');

  // 9g) 重名景点的历史沿革各归各城（长介绍库改成「省|市|名」之后）
  //     库里以前按裸名做键，46 组重名景点共用一条正文：惠州西湖整段是杭州的、
  //     长春南湖公园是唐山采煤沉陷区的、马鞍山太白楼是济宁的。
  //     分片是异步加载的，"读到空"既可能是真没有、也可能是还没到货，
  //     所以读到一个状态后要再确认一次稳定，别把"还没加载"当成"确实没有"。
  const longStateOf = async (prov, city, name) => {
    await openSpotByHash(prov, city, name, 2);
    // 先等「本市那一片」真的落地，再判有/没有。
    // 原实现靠「连续两次读到同样的状态就定稿」，线上（1.3~1.5s/请求）会在
    // 正文还在路上时就把「空」定稿，于是杭州西湖被判成"被清空了"。
    // 判据改成资源时间线里出现 long-db-<该市片号>.js —— 是事实，不是猜。
    const idx = await cdp.eval(
      `import('./js/long-shard-map.js').then(m => m.LONG_SHARD_OF[${JSON.stringify(prov + '|' + city)}])`);
    if (Number.isInteger(idx)) {
      await waitFor(() => cdp.eval("performance.getEntriesByType('resource')"
        + ".some(r => r.name.endsWith('long-db-" + idx + ".js'))"), 9000);
    }
    let prev = null;
    const t0 = Date.now();
    for (let i = 0; i < 16; i++) {
      const st = await cdp.eval(`(() => {
        const nm = (document.getElementById('intro-name') || {}).textContent || '';
        const box = document.getElementById('intro-history');
        const open = !!box && !box.hidden;
        return { nm: nm, open: open,
                 txt: open ? ((document.getElementById('hist-text') || {}).textContent || '') : '' };
      })()`);
      if (st.nm === name) {
        if (prev && prev.open === st.open && prev.txt === st.txt && Date.now() - t0 > 700) return st;
        prev = st;
      }
      await sleep(250);
    }
    return prev || { open: false, txt: '' };
  };
  const hzxh = await longStateOf('广东', '惠州', '西湖');
  check('历史沿革不串城（惠州西湖不写杭州）',
    !hzxh.txt.includes('杭州') && !hzxh.txt.includes('苏堤'),
    hzxh.txt ? hzxh.txt.slice(0, 30) : '(未显示历史沿革，符合预期)');
  const hzxh2 = await longStateOf('浙江', '杭州', '西湖');
  check('同名景点里对上的那处历史沿革还在（杭州西湖）',
    hzxh2.txt.length > 40 && hzxh2.txt.includes('杭州'),
    hzxh2.txt.slice(0, 30) || '(被清空了)');

  // 9g2) 历史沿革不许把简介再说一遍
  //      词条只有段首一段时，抓取管线把同一段话同时写进了两个库：简介取前 400 字、
  //      长介绍取「去掉首句的正文」。海昏侯的历史沿革 360 字一字不差是简介的后 360 字，
  //      故宫的开头 46 字是简介末句 —— 同一屏上下各一遍，读起来像重播。
  //      旧数据已按 tools/trim_dup_long.py 裁掉，这里守「不能再长回来」。
  await openSpotByHash('北京', '北京', '故宫');
  await sleep(700);
  const gdRaw = await cdp.eval(`(() => {
    const sq = t => (t || '').replace(/[\\s\\u200b]/g, '');
    const d = sq((document.getElementById('intro-desc') || {}).textContent);
    const box = document.getElementById('intro-history');
    const h = (box && !box.hidden) ? sq((document.getElementById('hist-text') || {}).textContent) : '';
    return JSON.stringify({ d: d, h: h });
  })()`);
  const gd = JSON.parse(gdRaw);
  check('历史沿革不是简介的复读（故宫）',
    gd.h.length > 40 && !gd.d.includes(gd.h) && !gd.h.startsWith(gd.d.slice(-30)),
    `沿革 ${gd.h.length} 字 / 简介 ${gd.d.length} 字，沿革被简介包含=${gd.d.includes(gd.h)}`);
  // 整条都在简介里的那些，应该连「历史沿革」这一节一起撤掉，而不是显示一段重播
  const hhh = await longStateOf('江西', '南昌', '海昏侯');
  check('整条重复的历史沿革已撤掉（海昏侯）',
    !hhh.open || hhh.txt.length === 0,
    hhh.open ? '仍显示 ' + hhh.txt.length + ' 字' : '已隐藏');

  // 9h) 分片没下下来，不能把整片景点永久判死
  //     长介绍库按**市**分片（一市一片），打开景点时才 import 本市那片。以前失败
  //     分支会把**空对象**缓存进 longChunkCache：弱网下只要有一次分片请求被中断，
  //     这一片（原先是 1/8 全国、后来整省，现在整市）的景点在本次会话里就再也看不到
  //     历史沿革，只有刷新才恢复（本套件"杭州西湖的历史沿革被清空了"偶发失败
  //     就是"杭州西湖的历史沿革被清空了"偶发失败就是这么来的）。现在失败不入缓存，
  //     这次先当没有正文，下次打开同市景点会重试。
  //     重置必须**换一个文档**：只把 hash 去掉是同文档导航，模块图（以及
  //     longChunkCache）都还在，那片根本不会再发请求，掐断/扣留就都落空
  //     （线上 12-01 实测，注入 0 次、断言假红）。带一个查询串才会真重载。
  await cdp.navigate(BASE.replace(/\/$/, '') + '/?e2e=' + Date.now());
  await sleep(3000);
  longBlockHits = 0;
  // 片号当场从映射表取：粒度改成一市一片之后「第 8 片」更没有意义，
  // 而写死一个片号会在分片规则再变时静默失效（掐的是空片，断言照样绿）。
  const zjChunk = await cdp.eval(
    "import('./js/long-shard-map.js').then(m => m.LONG_SHARD_OF['浙江|杭州'])");
  longReqCount[zjChunk] = 0;              // 只数这一小段里杭州那片的请求
  longBlockIdx = zjChunk;
  await openSpotByHash('浙江', '杭州', '西湖');
  await sleep(1500);
  const blockedHist = await cdp.eval(`(() => {
    const box = document.getElementById('intro-history');
    return !!box && !box.hidden;
  })()`);
  check('分片加载失败时历史沿革只是不显示（页面不报错）',
    longBlockHits === 1 && blockedHist === false,
    '注入失败 ' + longBlockHits + ' 次，历史沿革块可见=' + blockedHist);

  const retry = await openSpotByHash('浙江', '杭州', '灵隐寺', 2);
  // 三件事一起判，缺一条都不算恢复：
  //   ① 弹窗里确实是灵隐寺（不是上一处残留的 DOM）
  //   ② 历史沿革真的出来了
  //   ③ 浙江那片**又发了一次请求**——否则可能只是浏览器把失败结果留在了
  //      模块图里，正文来自别处（这条同时守住"失败不入缓存"的语义）
  const recovered = await waitFor(async () => {
    const raw = await cdp.eval(`(() => {
      const t = (document.getElementById('hist-text') || {}).textContent || '';
      const n = (document.getElementById('intro-name') || {}).textContent || '';
      return JSON.stringify({ n, len: t.length, t: t.slice(0, 26) });
    })()`);
    const o = JSON.parse(raw);
    return (o.n === '灵隐寺' && o.len > 40) ? o : 0;
  }, 12000);
  check('分片失败后打开同市景点能自动重试（不用刷新）',
    !!recovered && (longReqCount[zjChunk] || 0) >= 2,
    (recovered ? recovered.t : '(仍然为空，分片被永久判死了)')
      + ' / 当前景点=' + (recovered ? recovered.n : retry.name || '(空)')
      + ' / 杭州片请求 ' + (longReqCount[zjChunk] || 0) + ' 次');

  // 9i) 上一处的长文迟到返回，不能贴到当前景点头上
  //     详情页换景点是同文档 hash 跳转：DOM 原地复用，只有数据是异步换的；
  //     renderHistory 是 fire-and-forget。以前为「杭州灵隐寺」下浙江那片时，
  //     用户已经翻到「惠州西湖」，迟到的 905 字照样写进 #hist-text ——
  //     西湖本来没有这一块历史沿革，却整段显示成灵隐寺的来历（2026-12-01 实测）。
  //     现在 openSpot 每次换景点记一个序号，回调回来时序号不对就丢弃。
  //     同样要用带查询串的地址换一个文档：同一个文档里杭州那片可能已经加载过
  //     （前面几条用例翻的都是浙江景点），不重新请求就无从"扣住"。
  await cdp.navigate(BASE.replace(/\/$/, '') + '/?e2e=' + Date.now());
  await sleep(2500);
  const zjIdx2 = await cdp.eval(
    "import('./js/long-shard-map.js').then(m => m.LONG_SHARD_OF['浙江|杭州'])");
  longHeld.length = 0;
  longHoldIdx = zjIdx2;
  await openSpotByHash('浙江', '杭州', '灵隐寺', 2);
  // 等那片真的被扣住（弱网下请求要等详情打开后才发起），不猜时间
  await waitFor(() => Promise.resolve(longHeld.length ? 1 : 0), 10000);
  const heldCount = longHeld.length;
  // 翻到另一市的景点：惠州那片照常放行，只有杭州那片被扣着
  await cdp.navigate(BASE.replace(/\/$/, '') + '#/' + encodeURIComponent('广东') + '/'
    + encodeURIComponent('惠州') + '/' + encodeURIComponent('西湖'));
  await waitFor(() => cdp.eval(
    "document.getElementById('intro-name').textContent === '西湖'"), 15000);
  const readHist = () => cdp.eval(`(() => {
    const box = document.getElementById('intro-history');
    return JSON.stringify({
      name: (document.getElementById('intro-name') || {}).textContent || '',
      open: !!box && !box.hidden,
      txt: ((document.getElementById('hist-text') || {}).textContent || ''),
    });
  })()`);
  const beforeRelease = JSON.parse(await readHist());
  // 放行晚到的浙江片，等它真的把正文写进 DOM（若没有闸门，这里就会串）
  longHoldIdx = null;
  for (const rid of longHeld) {
    await cdp.send('Fetch.continueRequest', { requestId: rid }).catch(() => {});
  }
  // 放行后要等这片真的下载完（线上单请求 1.4s 上下，1.8s 太贴边）
  await sleep(3500);
  const afterRelease = JSON.parse(await readHist());
  check('上一处的长文晚到，不会串到当前景点的历史沿革',
    heldCount >= 1 && afterRelease.name === '西湖' && !afterRelease.txt.includes('灵隐'),
    `扣住浙江片 ${heldCount} 次；放行后当前=${afterRelease.name}，`
      + `正文 ${afterRelease.txt.length} 字（放行前 ${beforeRelease.txt.length} 字）`
      + (afterRelease.txt ? '：' + afterRelease.txt.slice(0, 18) : '，历史沿革未显示'));

  // 10) 欢迎页（首次访客）不做主页才用得上的下载
  //     原先是无条件 renderNav()：新访客还停在「怎么称呼你」那一屏，
  //     后台已经把简介库 615KB + 景点图库 118KB + three 内核 326KB + 省卡封面图
  //     全拉完了，合计约 1.3MB —— 这一屏一个像素都用不到。
  //     现在这些一律等真正进站后再下，这里守住"停在欢迎页时一个都不许有"。
  await cdp.eval('localStorage.clear()');
  await cdp.navigate(BASE);
  await sleep(3500);
  const gateRaw = await cdp.eval(`(() => {
    const rs = performance.getEntriesByType('resource');
    const has = re => rs.some(r => re.test(r.name));
    const heavy = [];
    if (has(/spot-desc-db\\.js/) || has(/spot-desc-shard-\\d+\\.js/)) heavy.push('简介库');
    if (has(/spot-images-db\\.js|spot-img-shard-\\d+\\.js/)) heavy.push('主图库');
    if (has(/region-desc-db\\.js/)) heavy.push('省份简介库');
    if (has(/three\\.module(?:\\.min)?\\.js/)) heavy.push('three');
    if (has(/\\/js\\/scenes\\.js/)) heavy.push('scenes.js');
    if (has(/\\/js\\/data\\/[a-z]+\\.js/)) heavy.push('地区数据');
    if (has(/img\\/cover\\//)) heavy.push('省卡封面图');
    const kb = Math.round(rs.reduce((s, r) => s + (r.transferSize || 0), 0) / 1024);
    return JSON.stringify({
      gate: !document.getElementById('gate').hidden,
      home: !document.getElementById('home').hidden,
      cards: document.querySelectorAll('.spot-card').length,
      heavy: heavy.join('+'),
      kb,
    });
  })()`);
  const gate = JSON.parse(gateRaw);
  check('欢迎页不下载主页资源（简介库/图库/three/封面/地区数据）',
    gate.gate && !gate.home && gate.cards === 0 && gate.heavy === '',
    `停在欢迎页 ${gate.kb}KB，多下载：${gate.heavy || '无'}`);

  // 10b) 进站后主页必须照常可用：卡片、真实简介都要回来（别为了省流量把功能省掉）
  await cdp.eval(`document.getElementById('gate-name').value = '测试员';
    document.getElementById('gate-enter').click();`);
  const gateCards = await waitFor(async () => {
    const n = await cdp.eval("document.querySelectorAll('.spot-card').length");
    return n > 0 ? n : 0;
  }, 15000);
  // 省卡文案来自省市简介库，不需要景点简介库；等一秒确认它没有偷偷跟过来
  // （以前这里会主动 load()，590KB 白拉一趟还重绘一次）
  await sleep(1500);
  const provDescDb = await cdp.eval(
    "performance.getEntriesByType('resource').some(r => /spot-desc-db\\.js/.test(r.name))");
  const firstDesc = await cdp.eval(
    "((document.querySelector('#spot-grid .spot-card p') || {}).textContent || '').trim()");
  check('欢迎页进站后主页照常渲染（卡片+真实简介）',
    gateCards > 0 && firstDesc.length > 10,
    gateCards + ' 张卡片，首卡简介 ' + firstDesc.length + ' 字：' + firstDesc.slice(0, 18));
  check('省份网格不拉景点简介库（590KB 空转）',
    provDescDb === false, '已拉=' + provDescDb);

  // 10c) 省卡文案走 js/data 里手写的句子，维基词条库整个不再上屏。
  //      历史上两份都下过：城市词条 94KB 从没上过屏（键前缀对不上），省份词条 9KB
  //      则是把写好的手写句顶掉了，34 张省卡全变成被截到 40 字、断在半句的行政套话。
  //      2026-12 起两份都不导出，provDesc 直接读 desc —— 判据反过来：一个请求都不该有。
  const regInfo = JSON.parse(await cdp.eval(`(() => {
    const es = performance.getEntriesByType('resource').filter(r => /region-desc-db\\.js/.test(r.name));
    const first = ((document.querySelector('#spot-grid .spot-card p') || {}).textContent || '').trim();
    return JSON.stringify({ n: es.length, kb: es.length ? +(es[0].transferSize / 1024).toFixed(1) : 0,
      desc: first });
  })()`));
  check('省份文案不再产生任何词条库请求（手写句随数据一起到）',
    regInfo.n === 0,
    `请求 ${regInfo.n} 次 / ${regInfo.kb}KB（改前省份词条 9KB、更早整库 102KB）`);
  check('省卡文案是手写的一句（不是维基首段）',
    regInfo.desc.length > 0 && regInfo.desc.length <= 30
      && /。$/.test(regInfo.desc) && !/简称|中华人民共和国/.test(regInfo.desc),
    regInfo.desc.length + ' 字：' + regInfo.desc.slice(0, 24));

  // 10d) 欢迎页不等地区数据，进站先只下省/市目录（js/spot-index.js 43KB），
  //      9 个 js/data/*.js（183KB raw / 46KB gzip 的完整景点表）等点进某市或搜索再下。
  //      把目录与景点表请求都扣在 Fetch 拦截里，逐条验证：空闲不发 / 聚焦只下目录 /
  //      目录没到进站会等 / 放行即出 34 张省卡且景点表一个文件都没动。
  await cdp.eval('localStorage.clear()');
  dataHold = true;
  dataHeld.length = 0;
  const dataSeenBefore = dataReqSeen;
  const idxSeenBefore = indexReqSeen;
  const dfSeenBefore = dataFileReqSeen;
  await cdp.navigate(BASE);
  await sleep(1200);
  const gateIdle = JSON.parse(await cdp.eval(`(() => {
    const rs = performance.getEntriesByType('resource');
    return JSON.stringify({
      gate: !document.getElementById('gate').hidden,
      home: !document.getElementById('home').hidden,
      cards: document.querySelectorAll('.spot-card').length,
      dataReq: rs.filter(r => /\\/js\\/data\\/[a-z]+\\.js/.test(r.name)).length,
      idxReq: rs.filter(r => /\\/js\\/spot-index\\.js/.test(r.name)).length,
    });
  })()`));
  const dataIdleReqs = dataReqSeen - dataSeenBefore;
  check('欢迎页空闲时不请求地区数据（省/市目录与 9 个 js/data 一个都不发）',
    gateIdle.gate && !gateIdle.home && gateIdle.cards === 0
      && gateIdle.dataReq === 0 && gateIdle.idxReq === 0 && dataIdleReqs === 0,
    `欢迎页=${gateIdle.gate} 发出=${dataIdleReqs} 完成=${gateIdle.dataReq}+${gateIdle.idxReq}`);

  await cdp.eval("document.getElementById('gate-name').focus()");
  const dataPre = await waitFor(() => dataHeld.length >= 1, 8000);
  check('聚焦称呼输入框就只后台下省/市目录（不用等点按钮，也不下景点表）',
    dataPre === true && indexReqSeen - idxSeenBefore >= 1 && dataFileReqSeen === dfSeenBefore,
    `被扣住 ${dataHeld.length} 个，目录 ${indexReqSeen - idxSeenBefore} 个，景点表 ${dataFileReqSeen - dfSeenBefore} 个`);

  await cdp.eval(`document.getElementById('gate-name').value = '测试员';
    document.getElementById('gate-enter').click();`);
  await sleep(400);
  const enterWait = JSON.parse(await cdp.eval(`JSON.stringify({
    gate: !document.getElementById('gate').hidden,
    home: !document.getElementById('home').hidden,
    cards: document.querySelectorAll('.spot-card').length })`));
  check('地区数据没到齐时点进站：先等着，不渲染空网格',
    enterWait.gate && !enterWait.home && enterWait.cards === 0,
    `欢迎页=${enterWait.gate} 主页=${enterWait.home} 卡片=${enterWait.cards}，扣住 ${dataHeld.length} 个`);

  dataHold = false;
  for (const rid of dataHeld) await cdp.send('Fetch.continueRequest', { requestId: rid }).catch(() => {});
  const enteredStr = await waitFor(async () => {
    const raw = await cdp.eval(`(() => {
      const h = document.getElementById('home');
      if (!h || h.hidden) return '';
      const n = document.querySelectorAll('#spot-grid .spot-card').length;
      if (n < 30) return '';
      return JSON.stringify({ cards: n,
        first: ((document.querySelector('#spot-grid .spot-card h3') || {}).textContent || ''),
        user: (JSON.parse(localStorage.getItem('other-side-wuxi-v1') || '{}').user || {}).name || '' });
    })()`);
    return raw || null;
  }, 15000);
  const enteredRaw = enteredStr ? JSON.parse(enteredStr) : null;
  check('放行地区数据后照常进站（34 张省卡就位）',
    !!enteredRaw && enteredRaw.cards === 34 && enteredRaw.first === '北京' && enteredRaw.user === '测试员',
    enteredRaw ? `卡片=${enteredRaw.cards} 首卡=${enteredRaw.first} 称呼=${enteredRaw.user}` : '进站超时');
  // 省网格只靠省/市目录渲染：34 张卡、卡片上的「N 市」「每市景点数」都要对，
  // 但 9 个 js/data/*.js 一个都不该被请求（那是点进某市/搜索才用的 183KB 景点表）
  await sleep(800);
  const provOnly = JSON.parse(await cdp.eval(`(() => {
    const cards = [...document.querySelectorAll('#spot-grid .spot-card')];
    const meta = cards.map(c => (c.querySelector('.spot-meta b') || {}).textContent || '');
    const rs = performance.getEntriesByType('resource');
    return JSON.stringify({
      cards: cards.length,
      withCities: meta.filter(t => /^\\d+$/.test(t)).length,
      dataReq: rs.filter(r => /\\/js\\/data\\/[a-z]+\\.js/.test(r.name)).length,
      idxReq: rs.filter(r => /\\/js\\/spot-index\\.js/.test(r.name)).length,
    });
  })()`));
  check('省网格只用省/市目录渲染（34 张省卡齐全，不下 183KB 景点表）',
    provOnly.cards === 34 && provOnly.withCities === 34
      && provOnly.dataReq === 0 && provOnly.idxReq >= 1 && dataFileReqSeen === dfSeenBefore,
    `省卡=${provOnly.cards} 市数=${provOnly.withCities} 目录=${provOnly.idxReq} 次，`
      + `景点表请求=${provOnly.dataReq}（网络层 ${dataFileReqSeen - dfSeenBefore}）`);

  // 11) 说明性文字对比度
  //     三级灰 --ink-faint 是给「还没有足迹」这类说明文字用的，13px 属于小字，
  //     必须 ≥4.5:1。以前用的 #5d594f 在页面底只有 2.75:1、卡片底 2.54:1，
  //     低视力用户基本看不清。这里直接量浏览器算出来的颜色，防止以后再被调暗。
  const contrast = await cdp.eval(`(() => {
    const parse = s => { const m = s.match(/[\\d.]+/g); return m ? m.map(Number) : null; };
    const lin = c => { c /= 255; return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };
    const lum = c => 0.2126 * lin(c[0]) + 0.7152 * lin(c[1]) + 0.0722 * lin(c[2]);
    // 背景要逐层合成：.panel 的 --card 是 rgba(20,28,25,.72)，
    // 只取最近的纯色会一路退到页面底色，算出来的对比度虚高。
    const effBg = el => {
      const stack = [];
      for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
        const p = parse(getComputedStyle(n).backgroundColor);
        if (!p) continue;
        const a = p.length > 3 ? p[3] : 1;
        if (a <= 0) continue;
        stack.push([p[0], p[1], p[2], a]);
        if (a >= 0.999) break;
      }
      let c = [11, 16, 15];
      for (let i = stack.length - 1; i >= 0; i--) {
        const [r, g, b, a] = stack[i];
        c = [r * a + c[0] * (1 - a), g * a + c[1] * (1 - a), b * a + c[2] * (1 - a)];
      }
      return c;
    };
    const out = [];
    for (const sel of ['.tl-empty', '.panel-note', '.spot-meta', '.brand-text i']) {
      for (const el of document.querySelectorAll(sel)) {
        const cs = getComputedStyle(el);
        const fg = parse(cs.color); if (!fg) continue;
        const L1 = lum(fg), L2 = lum(effBg(el));
        const ratio = (Math.max(L1, L2) + 0.05) / (Math.min(L1, L2) + 0.05);
        out.push({ sel, ratio: +ratio.toFixed(2), color: cs.color });
      }
    }
    return out;
  })()`);
  const worst = contrast.length
    ? contrast.reduce((a, b) => (b.ratio < a.ratio ? b : a))
    : { sel: '未找到待测元素', ratio: 0, color: '' };
  check('说明性文字对比度够 AA 4.5:1',
    contrast.length > 0 && worst.ratio >= 4.5,
    '最低 ' + worst.sel + ' ' + worst.ratio + ':1（' + worst.color + '），共测 ' + contrast.length + ' 处');

  // 11a) 输入框占位提示与评分星的对比度
  //      这两类颜色以前各写各的：占位符 #5d594f 落在输入框底上只有 2.3~2.5:1，
  //      评分未点亮的星 #4a463e 在弹窗底只有 1.92:1（看不清自己还能打几分）。
  //      占位提示承担文字说明，按 4.5:1 量；未点亮的星是可点的控件，按 3:1
  //      （WCAG 1.4.11）量。直接读浏览器算出来的颜色，以后被改暗就会拦住。
  const hint = JSON.parse(await cdp.eval(`(() => {
    const parse = s => { const m = String(s).match(/[\\d.]+/g); return m ? m.map(Number) : null; };
    const lin = c => { c /= 255; return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };
    const lum = c => 0.2126 * lin(c[0]) + 0.7152 * lin(c[1]) + 0.0722 * lin(c[2]);
    const effBg = el => {
      const stack = [];
      for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
        const p = parse(getComputedStyle(n).backgroundColor);
        if (!p) continue;
        const a = p.length > 3 ? p[3] : 1;
        if (a <= 0) continue;
        stack.push([p[0], p[1], p[2], a]);
        if (a >= 0.999) break;
      }
      let c = [11, 16, 15];
      for (let i = stack.length - 1; i >= 0; i--) {
        const [r, g, b, a] = stack[i];
        c = [r * a + c[0] * (1 - a), g * a + c[1] * (1 - a), b * a + c[2] * (1 - a)];
      }
      return c;
    };
    const ratioOf = (fg, bg) => { const L1 = lum(fg), L2 = lum(bg);
      return (Math.max(L1, L2) + 0.05) / (Math.min(L1, L2) + 0.05); };
    const ph = [];
    for (const el of document.querySelectorAll('input[placeholder],textarea[placeholder]')) {
      const cs = getComputedStyle(el, '::placeholder');
      const fg = parse(cs.color); if (!fg) continue;
      ph.push({ sel: el.id ? '#' + el.id : el.tagName, ratio: +ratioOf(fg, effBg(el)).toFixed(2), color: cs.color });
    }
    const offStars = [...document.querySelectorAll('#note-stars button')].filter(b => !b.classList.contains('on'));
    const star = offStars.length ? (() => {
      const st = getComputedStyle(offStars[0]);
      return { n: offStars.length, ratio: +ratioOf(parse(st.color), effBg(offStars[0])).toFixed(2), color: st.color };
    })() : null;
    return JSON.stringify({ ph, star });
  })()`));
  const worstPh = hint.ph.length
    ? hint.ph.reduce((a, b) => (b.ratio < a.ratio ? b : a))
    : { sel: '未找到', ratio: 0, color: '' };
  check('输入框占位提示对比度够 4.5:1（登录/搜索/档案/两处文本框）',
    hint.ph.length >= 5 && worstPh.ratio >= 4.5,
    `最低 ${worstPh.sel} ${worstPh.ratio}:1（${worstPh.color}），共测 ${hint.ph.length} 处`);
  check('评分未点亮的星仍看得清（控件对比度 ≥3:1）',
    !!hint.star && hint.star.n >= 1 && hint.star.ratio >= 3,
    hint.star ? `未点亮 ${hint.star.n} 颗，最低 ${hint.star.ratio}:1（${hint.star.color}）` : '未找到未点亮的星');

  // 11b) 单选控件的名字与状态
  //      足迹弹窗里的 5 个心情表情、10 颗星、档案里的 5 个心情、问卷的每道题，
  //      原来都只有 emoji /「★」当名字，选中态只靠 .on 换颜色。读屏用户听到的是
  //      「星 按钮」×10，既不知道这是打分也不知道自己打了几分，10 颗星还要按 10 次 Tab。
  //      这一组断言守住：组有名字、每项有名字、状态写在 aria-checked 上、Tab 位只有一个。
  //
  //      足迹弹窗正常要先进 3D 并拿到指针锁才打得开，无头浏览器拿不到指针锁；
  //      这里只把弹窗显示出来（不改任何业务状态），验的是控件本身的语义与键盘行为。
  await cdp.eval("document.getElementById('note-modal').hidden = false");
  await sleep(400);
  const rg = JSON.parse(await cdp.eval(`(() => {
    const stars = document.getElementById('note-stars');
    const sb = [...stars.querySelectorAll('button')];
    const moods = document.getElementById('note-moods');
    const mb = [...moods.querySelectorAll('button')];
    return JSON.stringify({
      starRole: stars.getAttribute('role'), starLabel: stars.getAttribute('aria-label') || '',
      starRoles: [...new Set(sb.map(b => b.getAttribute('role')))].join(','),
      starNames: sb.map(b => b.getAttribute('aria-label')),
      starChecked: sb.filter(b => b.getAttribute('aria-checked') === 'true').map(b => b.getAttribute('aria-label')),
      starTab: sb.filter(b => b.tabIndex === 0).length,
      moodRole: moods.getAttribute('role'), moodLabel: moods.getAttribute('aria-label') || '',
      moodNames: mb.map(b => b.getAttribute('aria-label')),
      moodChecked: mb.filter(b => b.getAttribute('aria-checked') === 'true').map(b => b.getAttribute('aria-label')),
    });
  })()`));
  check('打分是单选组：10 项各带分值，只有当前分被选中',
    rg.starRole === 'radiogroup' && rg.starLabel.length > 0 && rg.starRoles === 'radio'
      && rg.starNames.length === 10 && rg.starNames[0] === '1 分' && rg.starNames[9] === '10 分'
      && rg.starChecked.length === 1 && rg.starChecked[0] === '8 分' && rg.starTab === 1,
    `${rg.starNames.length} 项，选中 ${rg.starChecked.join('/') || '无'}，Tab 位 ${rg.starTab}`);
  check('心情按钮不再只有 emoji 当名字，选中态写在 aria-checked',
    rg.moodRole === 'radiogroup' && rg.moodLabel.length > 0 && rg.moodNames.length === 5
      && rg.moodNames.every(n => n && !/^[\u{1F300}-\u{1FAFF}]$/u.test(n))
      && rg.moodChecked.length === 1 && rg.moodChecked[0] === '还可以',
    `组名「${rg.moodLabel}」，名字 ${rg.moodNames.join('/')}，选中 ${rg.moodChecked.join('/') || '无'}`);

  // 方向键要真的能改分：焦点跟着走，视觉（.on）、语义（aria-checked）、数字三者一致。
  // 每次 event 派发到 document.activeElement —— 真键盘就是这样，焦点移了事件才落在新星上。
  const kbScore = JSON.parse(await cdp.eval(`(() => {
    const sb = [...document.querySelectorAll('#note-stars button')];
    const before = sb.find(b => b.getAttribute('aria-checked') === 'true');
    before.focus();
    const fire = k => document.activeElement.dispatchEvent(
      new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
    fire('ArrowRight'); fire('ArrowRight');
    const up = document.getElementById('note-score-num').textContent;
    const upChecked = sb.filter(b => b.getAttribute('aria-checked') === 'true').map(b => b.dataset.v).join(',');
    const upFocused = document.activeElement.dataset ? document.activeElement.dataset.v : '';
    fire('Home');
    const home = document.getElementById('note-score-num').textContent;
    fire('End');
    const end = document.getElementById('note-score-num').textContent;
    const lit = sb.filter(b => b.classList.contains('on')).length;
    return JSON.stringify({ up, upChecked, upFocused, home, end, lit, tab: sb.filter(b => b.tabIndex === 0).length });
  })()`));
  check('方向键能改分，焦点/语义/视觉三者同步',
    kbScore.up === '10' && kbScore.upChecked === '10' && kbScore.upFocused === '10'
      && kbScore.home === '1' && kbScore.end === '10' && kbScore.lit === 10 && kbScore.tab === 1,
    `→→ 后 ${kbScore.up} 分（aria=${kbScore.upChecked}，焦点=${kbScore.upFocused}），`
      + `Home=${kbScore.home} End=${kbScore.end}，点亮 ${kbScore.lit} 颗，Tab 位 ${kbScore.tab}`);
  await cdp.eval("document.getElementById('note-modal').hidden = true");

  // 11b-2) 普通 .modal 走的是同一套 dialog.js，背景也得冻上：
  //      这类弹窗不是全屏遮罩，Tab 一旦逃到背后，焦点环落在看不见的地方，
  //      用户按 Tab 就像没反应（实测修复前 6 次 Tab 全在 #stage 里）。
  await cdp.eval("document.getElementById('note-modal').hidden = false");
  await sleep(400);
  const noteFrozen = await cdp.eval(`JSON.stringify({
    stage: document.getElementById('stage').inert === true,
    modal: document.getElementById('note-modal').inert === true })`);
  let noteEscaped = 0;
  for (let i = 0; i < 6; i++) {
    await cdp.key('Tab', 'Tab', 9);
    const inside = await cdp.eval("document.getElementById('note-modal').contains(document.activeElement)");
    if (!inside) noteEscaped++;
  }
  const nf = JSON.parse(noteFrozen);
  check('普通弹窗打开时背景惰性化，Tab 不逃到背后',
    nf.stage && !nf.modal && noteEscaped === 0,
    `背景 inert=${nf.stage} 弹窗 inert=${nf.modal} 6 次 Tab 出圈 ${noteEscaped} 次`);
  await cdp.eval("document.getElementById('note-modal').hidden = true");
  await sleep(200);
  const noteThaw = await cdp.eval("document.getElementById('stage').inert === true");
  check('普通弹窗关闭后背景解冻', noteThaw === false, '#stage 仍 inert=' + noteThaw);

  // 11c) 档案弹窗：三个输入框的可见 label 必须真的关联（原来 <label> 没写 for，
  //      读屏只念 placeholder，一填字名字就没了）；心情组同样要有名字与状态。
  const prof = JSON.parse(await cdp.eval(`(() => {
    document.getElementById('profile-modal').hidden = false;
    const f = id => { const i = document.getElementById(id);
      return { n: i.labels ? i.labels.length : 0, t: i.labels && i.labels[0] ? i.labels[0].textContent.trim() : '' }; };
    const moods = document.getElementById('profile-moods');
    const mb = [...moods.querySelectorAll('button')];
    const r = {
      name: f('profile-name'), bio: f('profile-bio'), city: f('profile-city'),
      moodRole: moods.getAttribute('role'), moodLabel: moods.getAttribute('aria-label') || '',
      moodNames: mb.map(b => b.getAttribute('aria-label')),
      xLabel: document.getElementById('intro-x').getAttribute('aria-label') || '',
      detailClose: (document.querySelector('#spot-detail-modal .intro-close') || {}).ariaLabel || '',
      gateLabel: document.getElementById('gate-name').getAttribute('aria-label') || '',
      noteLabel: document.getElementById('note-text').getAttribute('aria-label') || '',
      shredLabel: document.getElementById('shred-text').getAttribute('aria-label') || '',
    };
    document.getElementById('profile-modal').hidden = true;
    return JSON.stringify(r);
  })()`));
  check('档案三个输入框的可见 label 已关联',
    prof.name.t === '称呼' && prof.bio.t === '一句话签名' && prof.city.t === '最想去的城市'
      && prof.name.n === 1 && prof.bio.n === 1 && prof.city.n === 1,
    `${prof.name.t}/${prof.bio.t}/${prof.city.t}`);
  check('档案心情组有名有状态', prof.moodRole === 'radiogroup' && prof.moodLabel.length > 0
    && prof.moodNames.length === 5 && prof.moodNames.every(Boolean),
    `组名「${prof.moodLabel}」：${prof.moodNames.join('/')}`);
  check('关闭按钮与纯 placeholder 输入框都有可读名字',
    prof.xLabel.length > 0 && prof.detailClose.length > 0
      && prof.gateLabel.length > 0 && prof.noteLabel.length > 0 && prof.shredLabel.length > 0,
    `×按=${prof.xLabel}/${prof.detailClose}，输入框=${prof.gateLabel}/${prof.noteLabel}/${prof.shredLabel}`);

  // 11d) 问卷：每道题是一组单选，组名用题干（否则读屏连念四个选项，听不出在答哪一问）
  await cdp.eval("document.getElementById('btn-mood-home').click()");
  const quiz = await waitFor(async () => {
    const r = await cdp.eval(`(() => {
      const items = [...document.querySelectorAll('#quiz-body .quiz-item')];
      if (!items.length) return null;
      const first = items[0].querySelector('.quiz-opts');
      const opt = first.querySelector('button');
      opt.click();
      const checked = [...first.querySelectorAll('button')].filter(b => b.getAttribute('aria-checked') === 'true');
      return JSON.stringify({
        n: items.length,
        roles: [...new Set(items.map(i => i.querySelector('.quiz-opts').getAttribute('role')))].join(','),
        labelsOk: items.every(i => (i.querySelector('.quiz-opts').getAttribute('aria-label') || '').indexOf('题') >= 0),
        checked: checked.length,
        checkedName: checked[0] ? checked[0].textContent : '',
        optName: opt.getAttribute('aria-label') || opt.textContent,
      });
    })()`);
    return r ? JSON.parse(r) : null;
  }, 4000);
  check('问卷每题是一个单选组，组名用题干，选项可选可读',
    !!quiz && quiz.n === 4 && quiz.roles === 'radiogroup' && quiz.labelsOk
      && quiz.checked === 1 && quiz.checkedName === quiz.optName,
    quiz ? `${quiz.n} 题，组角色 ${quiz.roles}，选中「${quiz.checkedName}」` : '没打开问卷');
  await cdp.eval("document.getElementById('quiz-close').click()");
  await sleep(300);

  // 11e 要验「开弹窗时焦点落在卡片上」，而 dialog.js 是等渲染落定、下一帧才聚焦的。
  // 页面被别的 target 挤到后台时 rAF 不跑，焦点永远不落 → 整条断言假红。
  await cdp.send('Page.bringToFront');

  // 11e) 心情鉴定卡：整份报告是画在 canvas 上的，必须有等价文字
  //      之前这张卡对读屏是隐形的 —— 弹窗名字取的是英文 id「mood-modal」，
  //      canvas 没有角色/名字/描述，焦点直接落在「收好」上：听完只知道
  //      "有张图"，类型码、判词、四项指标、宜忌、编号一个字都拿不到。
  //      这里走问卷这条路（当天没有足迹时的真实入口），并且与上一段故意选
  //      相反的选项 —— 卡面内容变了，文字版也得跟着变，写死文案过不了。
  await cdp.eval("document.getElementById('btn-mood-home').click()");
  await waitFor(async () => cdp.eval(
    "document.querySelectorAll('#quiz-body .quiz-opt').length >= 16"), 4000);
  await cdp.eval(`[...document.querySelectorAll('#quiz-body .quiz-item')]
    .forEach(it => { const b = it.querySelectorAll('.quiz-opts button'); b[b.length - 1].click(); })`);
  await waitFor(async () => cdp.eval(
    "document.getElementById('quiz-submit').disabled === false"), 4000);
  await cdp.eval("document.getElementById('quiz-submit').click()");
  const mood = await waitFor(async () => {
    const r = await cdp.eval(`(() => {
      const m = document.getElementById('mood-modal');
      if (m.hidden !== false) return null;
      const cv = document.getElementById('mood-canvas');
      const lb = m.getAttribute('aria-labelledby');
      const t = lb ? document.getElementById(lb) : null;
      const alt = document.getElementById('mood-alt');
      return JSON.stringify({
        label: m.getAttribute('aria-label') || '',
        title: t ? t.textContent.trim() : '',
        role: cv.getAttribute('role') || '',
        name: cv.getAttribute('aria-label') || '',
        desc: alt ? alt.textContent : '',
        active: document.activeElement ? document.activeElement.id : '',
        today: new Date().toISOString().slice(0, 10).replace(/-/g, ''),
      });
    })()`);
    return r ? JSON.parse(r) : null;
  }, 5000);
  check('心情鉴定弹窗的名字是人话，不再读成英文 id',
    !!mood && mood.label === '' && /^今日心情鉴定 · \S/.test(mood.title),
    mood ? `名字「${mood.title}」，aria-label=${mood.label || '（未用）'}` : '弹窗没打开');

  // 焦点是弹窗层在下一帧才移过去的（dialog.js 等渲染落定才聚焦），不能同帧读
  const moodFocus = await waitFor(async () => {
    const a = await cdp.eval("document.activeElement ? document.activeElement.id : ''");
    return a === 'mood-canvas' ? a : null;
  }, 2500);
  check('鉴定卡以图像角色暴露、有可读名，且开弹窗时焦点落在卡上',
    !!mood && mood.role === 'img' && mood.name.length > 0 && moodFocus === 'mood-canvas',
    mood ? `role=${mood.role}，名字「${mood.name}」，焦点=${moodFocus || mood.active}`
      : '弹窗没打开');

  const moodDesc = mood ? mood.desc : '';
  const moodMiss = [];
  const need = (cond, what) => { if (!cond) moodMiss.push(what); };
  need(/^精神状态鉴定卡：[EI][FD][TJ][SR]「[^」]+」/.test(moodDesc), '类型码/称号');
  need(moodDesc.includes('字母含义：'), '字母释义');
  need(moodDesc.includes('判词：'), '判词');
  need(['仙气值', '癫值', 'emo浓度', '生命力'].every(k => moodDesc.includes(k + ' ')), '四项指标');
  need(/四项指标：(?:[^，]+ \d+%，){3}[^，]+ \d+%。/.test(moodDesc), '四项百分比');
  need(moodDesc.includes('宜') && moodDesc.includes('；忌'), '宜忌');
  need(moodDesc.includes('今日幸运物：'), '幸运物');
  need(moodDesc.includes('NO.' + (mood ? mood.today : '') + '-'), '当天编号');
  need(/留下 \d+ 枚足迹后鉴定/.test(moodDesc), '足迹数');
  need(!/undefined|NaN/.test(moodDesc), '无空字段');
  check('鉴定卡的文字版与卡面逐项对应（不是写死的一句话）',
    !!mood && moodDesc.length > 60 && moodMiss.length === 0,
    mood ? `缺项 ${moodMiss.join('、') || '无'}｜${moodDesc.slice(0, 52)}…` : '弹窗没打开');
  await cdp.eval("document.getElementById('mood-close').click()");
  await sleep(250);

  // 12) 减少动效：欢迎页星空必须冻结，但不能冻结成一片空白
  //     入场星空是整站面积最大的持续动效（整屏 110 个点在漂）。之前 CSS 层
  //     已经把卡片入场/悬停/骨架屏全停了，唯独这块 canvas 自己跑 rAF，漏在外面。
  //     判定用「每行相对行首的像素偏离量」：纯渐变横平竖直，偏离量为 0；
  //     有星点就有几万，能同时守住「停了」和「没画瞎」。
  //
  //     前提是页面真的在前台：后台 target 的 rAF 被节流到约 2 次/秒，画布 450ms
  //     不带变一下，会让"静止"假通过、"恢复流动"假失败。先把它量出来当守门断言。
  await cdp.send('Page.bringToFront');
  const rafTicks = await measureRaf(300);
  check('动效测试跑在前台页面（rAF 未被节流）', rafTicks >= 10,
    '300ms 内 ' + rafTicks + ' 帧，visibility=' + await cdp.eval('document.visibilityState'));

  const STAR = `(() => {
    const c = document.querySelector('#gate-particles');
    const gate = document.querySelector('#gate');
    const vis = !!gate && !gate.hidden;
    if (!c || !c.width) return { dev: -1, vis };
    const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    let dev = 0;
    for (let y = 0; y < c.height; y += 4) {
      const off = y * c.width * 4;
      const base = d[off] + d[off + 1] + d[off + 2];
      for (let x = 0; x < c.width; x += 2) {
        const v = d[off + x * 4] + d[off + x * 4 + 1] + d[off + x * 4 + 2];
        const diff = v - base;
        dev += diff < 0 ? -diff : diff;
      }
    }
    return { dev, vis };
  })()`;
  const REDUCE = [{ name: 'prefers-reduced-motion', value: 'reduce' }];

  // 这一段量的必须是「新访客第一次进门」那张欢迎页。同文档 hash 导航不会重跑
  // 启动逻辑（returning/deep 都是旧文档算的），欢迎屏只是被旧文档又显示了一次，
  // 粒子循环却不会重启 —— 那样量到的是一张停住的旧画布，跟本站动效无关。
  // 记下 timeOrigin 就能分辨这次导航到底有没有换文档。
  const originBefore = await cdp.eval('performance.timeOrigin');
  await cdp.send('Emulation.setEmulatedMedia', { features: REDUCE });
  await cdp.eval('localStorage.clear()');
  await cdp.navigate(BASE);
  const docReloaded = originBefore !== await cdp.eval('performance.timeOrigin');
  // 冻结时的现场：媒体偏好到底是不是 reduce、门禁屏可见性、画布是否还在文档里、
  // 页面 rAF 还有没有在跑。缺了这几项，日志里只剩一个"没动"，根本分不清
  // 是产品冻住了，还是测试自己把页面搞到后台了。
  const starDiag = async () => {
    const d = await cdp.eval(`new Promise(resolve => {
      const c = document.querySelector('#gate-particles');
      const g = document.getElementById('gate');
      const t0 = performance.now(); let n = 0;
      (function f() { n++; performance.now() - t0 < 400 ? requestAnimationFrame(f)
        : resolve({ anim: matchMedia('(prefers-reduced-motion: reduce)').matches,
            gateHidden: g.hidden, connected: c.isConnected, w: c.width, h: c.height,
            frames: n, rv: document.visibilityState }); })();
    })`);
    return `诊断: 本次导航重载=${docReloaded} 媒体reduce=${d.anim} 门禁隐藏=${d.gateHidden}`
      + ` 画布在文档内=${d.connected} ${d.w}×${d.h} 400ms帧数=${d.frames} 可见性=${d.rv}`;
  };
  // 等欢迎页真的画出来，而不是赌一个固定毫秒数
  await waitFor(() => cdp.eval(
    "!document.getElementById('gate').hidden && document.querySelector('#gate-particles').width > 0"
  ), 8000);
  await sleep(600);
  const r1 = await cdp.eval(STAR); await sleep(450); const r2 = await cdp.eval(STAR);
  check('减少动效下欢迎页星空静止', r1.vis && r1.dev === r2.dev && r1.dev >= 0,
    !r1.vis ? '门禁屏没显示，量的不是欢迎页'
      : (r1.dev === r2.dev ? '两帧偏离量同为 ' + r1.dev : '仍在变化 ' + r1.dev + ' → ' + r2.dev));
  check('减少动效下星空没有画成空白', r1.vis && r1.dev > 5000,
    '偏离量 ' + r1.dev + '（纯渐变应为 0）');

  // 13) 开关中途切换要立刻生效，不能要求刷新（系统里现改现看是常态）
  await cdp.send('Emulation.setEmulatedMedia', { features: [] });
  await sleep(700);
  const n1 = await cdp.eval(STAR);
  // 等它动起来，而不是赌固定 450ms：机器慢、掉帧时 450ms 可能一帧都没画，
  // 真冻结又永远不会变，所以轮询既不会误报也不会放过。
  const n2 = await waitFor(async () => {
    const s = await cdp.eval(STAR);
    return s.dev !== n1.dev ? s : null;
  }, 2500) || await cdp.eval(STAR);
  const stalled = n1.dev === n2.dev;
  check('恢复正常动效后星空继续流动', n1.vis && !stalled,
    '偏离量 ' + n1.dev + ' → ' + n2.dev + (n1.vis ? '' : '（门禁屏没显示）')
    + (stalled ? '；' + await starDiag() : ''));
  await cdp.send('Emulation.setEmulatedMedia', { features: REDUCE });
  await sleep(700);
  const q1 = await cdp.eval(STAR); await sleep(450); const q2 = await cdp.eval(STAR);
  check('运行中切到减少动效立即冻结', q1.vis && q1.dev === q2.dev,
    q1.dev === q2.dev ? '已停于 ' + q1.dev : '仍在变化 ' + q1.dev + ' → ' + q2.dev);
  await cdp.send('Emulation.setEmulatedMedia', { features: [] });

  // 14) 浏览器后退：三层导航必须逐层退回去，而不是一按就离开站点。
  //     以前每层跳转都走 replaceState，历史里只有进站那一条 —— 手机上误触一次
  //     后退整站就没了，回来还得从首页重新点。这里守住「下钻写历史 + 后退按层退」。
  await cdp.eval(`localStorage.setItem('other-side-wuxi-v1', JSON.stringify({
    user:{name:'测试员',createdAt:Date.now()}, visits:{}, footprints:[], covers:{},
    fortunes:{}, lastTheme:'auto'
  })); localStorage.removeItem('nr_last_nav');`);
  await cdp.navigate(BASE);
  await sleep(4000);
  const introOpen = () => cdp.eval(
    "(() => { const m = document.getElementById('intro-modal'); return !!m && !m.hidden; })()");
  //     只数「本站主动推了几条」而不是 history.length：Chromium 的 history.length
  //     上限是 50，整轮用例跑下来会顶到天花板（实测 48→49→50→50），
  //     再往上一层就永远涨不上去 —— 那是浏览器的限制，不是路由没写。
  const pushCount = () => cdp.eval('window.__nrPushes || 0');
  await cdp.eval(`(() => {
    window.__nrPushes = 0;
    const raw = history.pushState.bind(history);
    history.pushState = function () { window.__nrPushes++; return raw.apply(null, arguments); };
  })()`);
  await cdp.eval("document.querySelectorAll('#spot-grid .spot-card')[0].click()");
  await waitDepth(1);
  const h1 = await pushCount();
  await cdp.eval("document.querySelectorAll('#spot-grid .spot-card')[0].click()");
  await waitDepth(2);
  const h2 = await pushCount();
  await cdp.eval("document.querySelectorAll('#spot-grid .spot-card')[0].click()");
  const opened = await waitFor(async () => (await introOpen()) === true, 10000);
  await sleep(200);            // 等 pushState 落定：弹窗先开、地址后写，抢在中间读会少一条
  const h3 = await pushCount();
  check('逐层下钻会写入历史（后退有层级可退）',
    opened === true && h1 === 1 && h2 === 2 && h3 === 3,
    `详情已开=${opened}，pushState 次数 0 → ${h1} → ${h2} → ${h3}`
      + `（history.length=${await cdp.eval('history.length')}）`);

  // 14b) 后退一次 = 关掉详情，退回本市景点列表（不离开站点、列表不重绘成空）
  await cdp.eval('history.back()');
  const backOne = await waitFor(async () => {
    const raw = await cdp.eval(`(() => {
      const m = document.getElementById('intro-modal');
      const parts = decodeURIComponent(location.hash).replace(/^#\\/?/, '').split('/').filter(Boolean);
      return JSON.stringify({
        closed: !!m && m.hidden,
        parts: parts.length,
        cards: document.querySelectorAll('#spot-grid .spot-card').length,
      });
    })()`);
    const o = JSON.parse(raw);
    return o.closed && o.parts === 2 && o.cards > 0 ? raw : 0;
  }, 10000);
  const bo = backOne ? JSON.parse(backOne) : {};
  check('后退一次退回景点列表（详情关闭，不离开站点）',
    bo.closed === true && bo.parts === 2 && bo.cards > 0,
    `关闭=${bo.closed} 层级=${bo.parts} 卡片=${bo.cards}`);

  // 14b2) 前进键也要能回到刚才那处详情。
  //      只做后退会把历史做成单向的：后退一次后再也回不到刚才看的景点。
  //      这条同时守住「popstate 与 hashchange 去重」没把前进事件误吞。
  await cdp.eval('history.forward()');
  const fwd = await waitFor(async () => {
    const raw = await cdp.eval(`(() => {
      const m = document.getElementById('intro-modal');
      return JSON.stringify({
        open: !!m && !m.hidden,
        parts: decodeURIComponent(location.hash).replace(/^#\\/?/, '').split('/').filter(Boolean).length,
      });
    })()`);
    const o = JSON.parse(raw);
    return o.open && o.parts === 3 ? raw : 0;
  }, 10000);
  const fo = fwd ? JSON.parse(fwd) : {};
  check('前进键回到刚才那处详情', fo.open === true && fo.parts === 3,
    `打开=${fo.open} 层级=${fo.parts}`);
  // 收回列表，后面的用例继续从列表层往下走
  await cdp.eval("document.getElementById('intro-x').click()");
  await waitFor(async () => (await introOpen()) === false, 8000);
  await sleep(400);

  // 14c) 关详情要连历史一起退：否则每看一处都留一条已关闭的地址，
  //      之后得按两次后退才退得出一层。（history.length 后退时不会变小，
  //      所以要靠下面「再后退一层是否直接到城市列表」来验证真的退了。）
  await cdp.eval("document.querySelectorAll('#spot-grid .spot-card')[1].click()");
  await waitFor(async () => (await introOpen()) === true, 10000);
  await cdp.eval("document.getElementById('intro-x').click()");
  await waitFor(async () => (await introOpen()) === false, 8000);
  await sleep(600);
  const closedState = await cdp.eval(`JSON.stringify({
    modal: !document.getElementById('intro-modal').hidden,
    parts: decodeURIComponent(location.hash).replace(/^#\\/?/, '').split('/').filter(Boolean).length,
  })`);
  const cs = JSON.parse(closedState);
  check('关详情后地址收回城市层', cs.modal === false && cs.parts === 2,
    `弹窗=${cs.modal} 层级=${cs.parts}`);

  // 14d) 再后退一层 = 回到省级城市列表
  await cdp.eval('history.back()');
  const backTwo = await waitFor(async () => {
    const raw = await cdp.eval(`(() => {
      const parts = decodeURIComponent(location.hash).replace(/^#\\/?/, '').split('/').filter(Boolean);
      return JSON.stringify({ parts: parts.length, cards: document.querySelectorAll('#spot-grid .spot-card').length });
    })()`);
    const o = JSON.parse(raw);
    return o.parts === 1 && o.cards > 0 ? raw : 0;
  }, 10000);
  const bt = backTwo ? JSON.parse(backTwo) : {};
  check('再后退一层回到城市列表', bt.parts === 1 && bt.cards > 0,
    `层级=${bt.parts} 卡片=${bt.cards}`);

  // 14d2) 再退一层 = 全国，横幅也要跟着回来。
  //       后退走的是 applyRoute → renderNav()，而"全国"那句文案原先只写在
  //       renderHome() 里：网格换回 34 张省卡了，标题还写着"江苏省，简称苏…"。
  await cdp.eval('history.back()');
  const backTop = await waitFor(async () => {
    const raw = await cdp.eval(`(() => {
      const parts = decodeURIComponent(location.hash).replace(/^#\\/?/, '').split('/').filter(Boolean);
      const line = document.getElementById('hero-line');
      return JSON.stringify({
        parts: parts.length,
        cards: document.querySelectorAll('#spot-grid .spot-card').length,
        text: (line ? line.innerText : '').replace(/\\n/g, ' | '),
        lines: (line ? line.innerText : '').split('\\n').filter(Boolean).length,
      });
    })()`);
    const o = JSON.parse(raw);
    return o.parts === 0 && o.cards > 0 ? raw : 0;
  }, 10000);
  const btp = backTop ? JSON.parse(backTop) : {};
  check('后退到全国：34 张省卡 + 横幅回正',
    btp.parts === 0 && btp.cards >= 30 && /已收录/.test(btp.text || '') && btp.lines === 3,
    `层级=${btp.parts} 卡片=${btp.cards} 行数=${btp.lines} 横幅="${btp.text}"`);

  // 14e) 分享链接直达（不是站内点进来的）：关详情不能在历史里凭空压一层。
  //      若是压进去的，手机上「后退」只会把弹窗关了又弹回来，像退不出去。
  //      判据不用 history.length —— 后退过一次之后再导航会把前进记录截断，
  //      长度不可比；这里直接看「关掉后按一次后退，应当离开这个直达地址」。
  //      带 query 是为了强制整页加载，别退化成同文档 hash 跳转。
  await cdp.navigate(BASE + '?direct=1#/' + encodeURIComponent('江苏') + '/'
    + encodeURIComponent('苏州') + '/' + encodeURIComponent('拙政园'));
  await sleep(3000);
  const deepOpened = await waitFor(async () => (await introOpen()) === true, 15000);
  await cdp.eval("document.getElementById('intro-x').click()");
  const deepClosed = await waitFor(async () => (await introOpen()) === false, 8000);
  await sleep(600);
  const deepBefore = JSON.parse(await cdp.eval(`JSON.stringify({
    marker: !!(history.state && history.state.spot),
    parts: decodeURIComponent(location.hash).replace(/^#\\/?/, '').split('/').filter(Boolean).length,
  })`));
  await cdp.eval('history.back()');
  await sleep(2200);
  const deepAfter = JSON.parse(await cdp.eval(`JSON.stringify({
    stillDirect: location.search.includes('direct=1'),
  })`));
  check('直达链接关详情后一次后退即离开该页',
    deepOpened === true && deepClosed === true && deepBefore.marker === false
      && deepBefore.parts === 2 && deepAfter.stillDirect === false,
    `标记=${deepBefore.marker} 层级=${deepBefore.parts} 后退后仍在直达页=${deepAfter.stillDirect}`);

  // 14f/g/h) 省/市两级链接的「落地」。
  //      以前只有三段式景点链接有落地逻辑：收到「#/广东/清远」的人（以及在市层按
  //      刷新、从收藏夹进来的老用户）会停在省份网格，地址还被改写成 #/。
  //      带 query 强制整页加载，走的正是刷新/收藏/分享的真实路径。
  const enc = encodeURIComponent;
  await cdp.navigate(BASE + '?jump=1#/' + enc('广东') + '/' + enc('清远'));
  await sleep(3000);
  const jumpCity = JSON.parse(await cdp.eval(`JSON.stringify({
    hash: decodeURIComponent(location.hash),
    cards: document.querySelectorAll('#spot-grid .spot-card').length,
    first: (document.querySelector('#spot-grid .spot-body h3') || {}).textContent || '',
  })`));
  check('市层级链接/刷新落在该市（#/广东/清远）',
    jumpCity.hash === '#/广东/清远' && jumpCity.cards === 5 && jumpCity.first === '英西峰林',
    `地址=${jumpCity.hash} 卡片=${jumpCity.cards} 首项=${jumpCity.first}`);

  await cdp.navigate(BASE + '?jump=2#/' + enc('广东'));
  await sleep(2800);
  const jumpProv = JSON.parse(await cdp.eval(`JSON.stringify({
    hash: decodeURIComponent(location.hash),
    cards: document.querySelectorAll('#spot-grid .spot-card').length,
  })`));
  check('省层级链接/刷新落在该省城市列表（#/广东）',
    jumpProv.hash === '#/广东' && jumpProv.cards === 21,
    `地址=${jumpProv.hash} 卡片=${jumpProv.cards}`);

  // 14h) 没进过站的访客带两级链接：过欢迎页后仍落在该市（走 tryEnter 那条路）
  await cdp.eval("localStorage.removeItem('other-side-wuxi-v1')");
  await cdp.navigate(BASE + '?jump=3#/' + enc('广东') + '/' + enc('清远'));
  // 等欢迎页真的出现再点，别用固定 sleep：线上冷启动 1~15s 抖动，
  // 睡早了会在页面还没解析完时点空（2026-12-05 线上这一条偶发红过）。
  const gateShown = !!(await waitFor(async () => (await cdp.eval(
    "!document.getElementById('gate').hidden")) === true, 15000));
  await cdp.eval(`document.getElementById('gate-name').value = '新客';
    document.getElementById('gate-enter').click();`);
  // 同理等「地址 + 5 张卡 + 首项」这个状态成立，而不是睡 2.8 秒再读一次
  const afterGate = await waitFor(async () => {
    const o = JSON.parse(await cdp.eval(`JSON.stringify({
      hash: decodeURIComponent(location.hash),
      cards: document.querySelectorAll('#spot-grid .spot-card').length,
      first: (document.querySelector('#spot-grid .spot-body h3') || {}).textContent || '',
    })`));
    return o.cards === 5 && o.first === '英西峰林' ? o : null;
  }, 15000) || JSON.parse(await cdp.eval(`JSON.stringify({
    hash: decodeURIComponent(location.hash),
    cards: document.querySelectorAll('#spot-grid .spot-card').length,
    first: (document.querySelector('#spot-grid .spot-body h3') || {}).textContent || '',
  })`));
  check('新访客带省市链接，过欢迎页后仍落在该市',
    gateShown === true && afterGate.hash === '#/广东/清远'
      && afterGate.cards === 5 && afterGate.first === '英西峰林',
    `欢迎页=${gateShown} 地址=${afterGate.hash} 卡片=${afterGate.cards} 首项=${afterGate.first}`);

  // 15) 图集凑不满时的占位文案
  //     9 处景点只有主图、136 处只有主图 + 1 张图组，第三格永远是占位图。
  //     占位图里以前焊死「实景图加载中…」——图库早就到货了，那几个格子再也不会变，
  //     等于让用户一直等一张不会来的图。同时占位格不可点，名称也不该像按钮。
  await cdp.navigate(BASE + '?gal=1#/' + enc('吉林') + '/' + enc('通化') + '/' + enc('三角龙湾'));
  await waitFor(() => cdp.eval("!!document.querySelector('#intro-gallery figure')"), 12000);
  const readPh = async () => {
    const s = await cdp.eval(`(() => {
      const figs = [...document.querySelectorAll('#intro-gallery figure')];
      if (figs.length !== 3) return null;
      const last = figs[2];
      const src = (last.querySelector('img') || {}).getAttribute('src') || '';
      if (!src.startsWith('data:')) return null;   // 图集库还没到货 / 该景点其实有 3 张
      const svg = decodeURIComponent(src.slice(src.indexOf(',') + 1));
      return JSON.stringify({
        hint: svg.includes('暂无更多实景'),
        loading: svg.includes('加载中'),
        zoom: last.classList.contains('no-zoom'),
        tab: last.getAttribute('tabindex'),
        aria: last.getAttribute('aria-label') || '',
      });
    })()`);
    return s ? JSON.parse(s) : null;
  };
  // 只等「第三格是占位图」会拍到过渡态：线上慢网时弹窗在本省图组分片到货前就打开，
  // 那一版占位图写「加载中」是实话（库里可能还有图没到）。必须等它切成
  // 「暂无更多实景」再判 —— 等不到才算真的谎称加载中，并把当时的状态报出来。
  const phInfo = await waitFor(async () => {
    const o = await readPh();
    return o && o.hint ? o : null;
  }, 20000);
  const phNow = phInfo || await readPh();
  check('图集凑不满时不再谎称"加载中"',
    !!phInfo && !phInfo.loading,
    phInfo ? '占位提示=暂无更多实景，仍含加载中=' + phInfo.loading
      : '20s 内一直是过渡态：' + (phNow ? JSON.stringify(phNow) : '第三格没等到占位图'));
  check('占位格不可点、名称不冒充按钮',
    !!phNow && phNow.zoom && phNow.tab === null && phNow.aria.startsWith('暂无更多实景图'),
    phNow ? 'no-zoom=' + phNow.zoom + ' tabindex=' + phNow.tab + ' aria=' + phNow.aria : '');

  // 15b) 自定义封面：编码体积 + 存储写满时的兜底
  //      自定义封面存在 localStorage（上限 5MB）。按老参数（最长边 1400 / q0.72），
  //      一张 2400×1600 的手机照片编码出来 645KB，七张就把配额吃光；而旧版
  //      store.save() 把 QuotaExceededError 直接吞掉 —— 之后写的足迹、收藏、
  //      设置全部静默丢失，界面还照说"已保存"。这里守三件事：
  //        ① 上传后体积受控（不是相机原图直接塞进去）；
  //        ② 写满时先淘汰最旧的封面，足迹一条不能少，提示要说实话；
  //        ③ 连淘汰都救不回来时如实报错，不能让用户以为存上了。
  await cdp.send('DOM.enable');
  const coverFile = join(tmpdir(), 'xd-cover-' + Date.now() + '.jpg');
  // 造一张 2400×1600 的"照片"：满屏噪声是最难压的一类，用它当最坏情况
  const bigShot = await cdp.eval(`(() => {
    const c = document.createElement('canvas'); c.width = 2400; c.height = 1600;
    const x = c.getContext('2d');
    const im = x.createImageData(c.width, c.height);
    for (let i = 0; i < im.data.length; i += 4) {
      const v = (i * 2654435761) >>> 0;
      im.data[i] = v & 255; im.data[i + 1] = (v >> 8) & 255; im.data[i + 2] = (v >> 16) & 255; im.data[i + 3] = 255;
    }
    x.putImageData(im, 0, 0);
    return c.toDataURL('image/jpeg', 0.9);
  })()`);
  writeFileSync(coverFile, Buffer.from(bigShot.split(',')[1], 'base64'));
  const spotUrl = tag => BASE.replace(/\/$/, '') + '/?c=' + tag + '#/'
    + enc('吉林') + '/' + enc('通化') + '/' + enc('三角龙湾');
  const uploadCover = async () => {
    // 等详情真的打开再投文件：bindCoverPicker 是 openSpot 里挂的，
    // 而 openSpot 头部要 await 本省简介分片。线上（1.4s/请求）navigate 返回时
    // 弹窗往往还没开，这时 setFileInputFiles 发的 change 没人接——文件"投了个寂寞"，
    // 断言只能看到"封面没存进去"。等状态，别赌时序。
    await waitFor(async () => {
      const ok = await cdp.eval(`(() => {
        const m = document.getElementById('intro-modal');
        const n = document.getElementById('intro-name');
        return !!m && !m.hidden && !!n && n.textContent === '三角龙湾';
      })()`);
      return ok || null;
    }, 12000);
    const doc = await cdp.send('DOM.getDocument', { depth: -1 });
    const q = await cdp.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#cover-input' });
    await cdp.send('DOM.setFileInputFiles', { nodeId: q.nodeId, files: [coverFile] });
  };
  const coverState = async () => JSON.parse(await cdp.eval(`(() => {
    const d = JSON.parse(localStorage.getItem('other-side-wuxi-v1') || '{}');
    const c = d.covers || {}; const ks = Object.keys(c);
    const im = document.querySelector('#intro-cover img');
    return JSON.stringify({
      keys: ks, kb: ks.map(k => Math.round(c[k].length / 1024)),
      fps: (d.footprints || []).length,
      toast: (document.getElementById('toast') || {}).textContent || '',
      imgData: !!im && im.src.startsWith('data:'),
      imgW: im ? im.naturalWidth : 0,
    });
  })()`));

  // ① 正常上传：体积要压下来
  await cdp.navigate(spotUrl('c1'));
  await cdp.eval("localStorage.clear()");
  await cdp.navigate(spotUrl('c1b'));
  await uploadCover();
  const cov1 = await waitFor(async () => {
    const s = await coverState();
    return s.keys.length === 1 && s.imgData ? s : null;
  }, 15000);
  const covKB = cov1 ? Math.max(...cov1.kb) : 0;
  check('自选封面会压到 200KB 以内再入库',
    !!cov1 && covKB > 0 && covKB <= 200 && cov1.imgW >= 600,
    cov1 ? `${covKB}KB / ${cov1.imgW}px（原参数 645KB / 1400px）` : '封面没存进去');

  // ② 存储接近写满：只淘汰最旧的一张，足迹必须还在
  await cdp.eval(`(() => {
    const K = 'other-side-wuxi-v1';
    localStorage.clear();
    const big = 'data:image/jpeg;base64,' + 'A'.repeat(600000);
    localStorage.setItem(K, JSON.stringify({
      user: { name: '测试员' }, visits: {},
      footprints: [{ id: 'fp-old', spot: 'x', place: '某处', ts: 1 }],
      covers: { old1: big, old2: big, old3: big }, coverOrder: ['old1', 'old2', 'old3'],
      fortunes: {}, lastTheme: 'auto',
    }));
    // 一小块一小块填到真写不进去为止：固定 40 块会随浏览器配额变化而填不满，
    // 那样"写满"这个前提根本没成立，断言就成了空转。
    for (let i = 0; ; i++) {
      try { localStorage.setItem('junk' + i, 'B'.repeat(50000)); } catch (e) { break; }
    }
  })()`);
  await cdp.navigate(spotUrl('c2'));
  await uploadCover();
  const cov2 = await waitFor(async () => {
    const s = await coverState();
    return s.toast ? s : null;
  }, 15000);
  check('存储写满时先淘汰最旧的封面，足迹一条不少',
    !!cov2 && cov2.fps === 1 && !cov2.keys.includes('old1') && cov2.keys.length === 3,
    cov2 ? `封面 ${cov2.keys.join('/')}，${cov2.kb.join('/')}KB，足迹 ${cov2.fps} 条` : '没等到结果');
  check('淘汰了旧封面时提示要说清楚',
    !!cov2 && /清掉了\s*\d+\s*张最旧的封面/.test(cov2.toast),
    cov2 ? '提示="' + cov2.toast + '"' : '');

  // ③ 完全写满且没有封面可淘汰：如实失败，不能假装存上了
  await cdp.eval(`(() => {
    const K = 'other-side-wuxi-v1';
    localStorage.clear();
    localStorage.setItem(K, JSON.stringify({
      user: { name: '测试员' }, visits: {},
      footprints: [{ id: 'fp-a', spot: 'x', place: '某处', ts: 1 }],
      covers: {}, coverOrder: [], fortunes: {}, lastTheme: 'auto',
    }));
    for (let i = 0; ; i++) {
      try { localStorage.setItem('junk' + i, 'C'.repeat(50000)); } catch (e) { break; }
    }
  })()`);
  await cdp.navigate(spotUrl('c3'));
  await uploadCover();
  const cov3 = await waitFor(async () => {
    const s = await coverState();
    return /存储已满/.test(s.toast) ? s : null;
  }, 15000);
  check('实在写不进时如实报错，不谎称已换封面',
    !!cov3 && cov3.keys.length === 0 && cov3.imgData === false,
    cov3 ? `提示="${cov3.toast}"，封面 ${cov3.keys.length} 张，页面图=${cov3.imgData ? '内存态' : '站点原图'}` : '没等到提示');
  try { unlinkSync(coverFile); } catch (e) { /* 临时文件删不掉不影响结论 */ }
  await cdp.eval("localStorage.clear()");

  // 16) 小屏详情页操作区：sticky 底栏的高度是永久占掉的正文高度
  //     原来 4 个次级按钮带文字要 313px，375 的可用宽度只有 287px → 折成两排，
  //     375×667 上底栏 153px（22.9%），320×568 上 153px（26.9%）。
  //     现在 ≤420 把「上一处 / 下一处」收成 34px 箭头（文字留在 DOM，aria-label 由
  //     app.js 写成「上一处：虎丘」），一行放得下，底栏 102px。
  //     断言两条：真的少了高度、真的是一行且没横向溢出（挤出去会被 overflow-x
  //     裁掉半个字，看截图才知道，所以必须量）。
  const mobile = async (w, h) => {
    await cdp.send('Emulation.setDeviceMetricsOverride',
      { width: w, height: h, deviceScaleFactor: 2, mobile: true });
    await cdp.navigate(BASE + '?narrow=' + w + '#/' + enc('江苏') + '/' + enc('苏州') + '/' + enc('拙政园'));
    await waitFor(() => cdp.eval("!document.getElementById('intro-next').hidden"), 12000);
    await sleep(300);
    const raw = await cdp.eval(`(() => {
      const bar = document.querySelector('.intro-card .intro-actions');
      const left = document.querySelector('.intro-act-left');
      const kids = [...left.children].filter(b => b.offsetWidth);
      const box = left.getBoundingClientRect();
      const btn = document.getElementById('intro-next');
      return JSON.stringify({
        h: Math.round(bar.getBoundingClientRect().height),
        pct: +(bar.getBoundingClientRect().height / innerHeight * 100).toFixed(1),
        rows: new Set(kids.map(b => Math.round(b.getBoundingClientRect().y))).size,
        over: +(Math.max(...kids.map(b => b.getBoundingClientRect().right)) - box.right).toFixed(1),
        clipped: kids.filter(b => b.scrollWidth > b.clientWidth + 1).length,
        label: getComputedStyle(document.querySelector('#intro-prev .lbl')).display,
        name: btn.getAttribute('aria-label') || '',
        w: Math.round(btn.getBoundingClientRect().width),
        pageOverflowX: document.documentElement.scrollWidth > innerWidth,
      });
    })()`);
    return JSON.parse(raw);
  };
  const m375 = await mobile(375, 667);
  check('375 下详情操作区压到一行且不超 110px',
    m375.h <= 110 && m375.rows === 1 && m375.pageOverflowX === false,
    `${m375.h}px / ${m375.pct}%（原 153px / 22.9%），${m375.rows} 行`);
  check('375 下按钮没有横向溢出或裁字',
    m375.over <= 0.5 && m375.clipped === 0,
    `溢出 ${m375.over}px，裁字 ${m375.clipped} 个`);
  check('窄屏箭头只留图形，可访问名仍带景点名',
    m375.label === 'none' && m375.w <= 40 && /上一处|下一处/.test(m375.name),
    `标签=${m375.label} 按钮宽=${m375.w}px aria="${m375.name}"`);
  // 320 是最窄的还要认真支持的宽度（iPhone SE 一代 / 安卓小屏）
  const m320 = await mobile(320, 568);
  check('320 下同样一行放得下（不靠换行兜底）',
    m320.rows === 1 && m320.over <= 0.5 && m320.h <= 110 && m320.pageOverflowX === false,
    `${m320.h}px / ${m320.pct}%（原 153px / 26.9%），${m320.rows} 行，溢出 ${m320.over}px`);
  // 反过来守一刀：宽一点的手机（421~560）不该跟着藏字，那是白白丢信息
  const m540 = await mobile(540, 800);
  check('421~560 仍显示「上一处/下一处」文字',
    m540.label === 'inline' && m540.rows === 1,
    `标签=${m540.label} ${m540.h}px，${m540.rows} 行`);
  // 34px 的箭头还得真能点：命中区缩了，别把点击也弄丢
  const mBefore = await cdp.eval("document.getElementById('intro-name').textContent");
  await cdp.eval("document.getElementById('intro-next').click()");
  const mAfter = await waitFor(async () => {
    const n = await cdp.eval("document.getElementById('intro-name').textContent");
    return n && n !== mBefore ? n : 0;
  }, 6000);
  check('窄屏箭头点击仍能翻到下一处', !!mAfter, mBefore + ' → ' + (mAfter || '(未变)'));

  // 16b)「同城别处」6 个 104px 格子 = 674px，375 上容器只有 287px：后 4 格看不见。
  //      以前这里既没有滚动条（移动端是覆盖式，不占位也不显眼）也没有任何暗示，
  //      用户只当"同城就推荐了 2 处"；而桌面上只为 20px 的溢出就支起一条
  //      15px 高的系统灰条（全局 ::-webkit-scrollbar 只写了 width，横向要 height）。
  //      现在：收掉滚动条、按真实滚动位置两端渐隐、竖滚轮在行内变横滚，
  //      并补上"Tab 到的格子整格入框"——浏览器只保证**部分**可见，
  //      实测第 3 格有 45px 在框外、scrollLeft 仍为 0，键盘用户看到的是半张卡片。
  await cdp.send('Emulation.setDeviceMetricsOverride',
    { width: 375, height: 667, deviceScaleFactor: 2, mobile: true });
  await cdp.navigate(BASE + '?rel=' + Date.now() + '#/' + enc('江苏') + '/' + enc('苏州') + '/' + enc('拙政园'));
  await waitFor(() => cdp.eval("document.querySelectorAll('#intro-related .rel-item').length >= 3"), 12000);
  await sleep(400);
  const relGeo = async () => JSON.parse(await cdp.eval(`(() => {
    const row = document.querySelector('.rel-row');
    const rr = row.getBoundingClientRect();
    const it = [...row.children];
    const box = b => b.getBoundingClientRect();
    return JSON.stringify({
      n: it.length,
      sl: Math.round(row.scrollLeft), max: row.scrollWidth - row.clientWidth,
      barH: row.offsetHeight - row.clientHeight,
      edge: row.dataset.edge || '',
      masked: getComputedStyle(row).maskImage !== 'none',
      clipped: it.filter(b => box(b).right > rr.right + 0.5 || box(b).left < rr.left - 0.5).length,
      hidden: it.filter(b => box(b).left >= rr.right).length,
      cardScroll: document.querySelector('.intro-card').scrollTop,
    });
  })()`));
  const rel0 = await relGeo();
  check('「同城别处」装不下时右端渐隐，不让人以为只推荐了 2 处',
    rel0.n >= 4 && rel0.clipped >= 1 && rel0.edge === 'r' && rel0.masked === true,
    `${rel0.n} 格，框外 ${rel0.clipped} 格（完全看不见 ${rel0.hidden}），edge=${rel0.edge} mask=${rel0.masked}`);
  check('横向滚动条不再为 20px 的溢出白占一行高度',
    rel0.barH === 0,
    `滚动条高度 ${rel0.barH}px（原 15px）`);

  // 鼠标：竖滚轮停在这一排上应该横着走，而且不能顺手把弹窗滚走
  const relBox = JSON.parse(await cdp.eval(`(() => {
    const r = document.querySelector('.rel-row');
    r.scrollIntoView({ block: 'center' });
    const b = r.getBoundingClientRect();
    return JSON.stringify({ x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) });
  })()`));
  await sleep(300);
  const relBefore = await relGeo();
  await cdp.send('Input.dispatchMouseEvent',
    { type: 'mouseWheel', x: relBox.x, y: relBox.y, deltaX: 0, deltaY: 150 });
  const relWheel = await waitFor(async () => {
    const g = await relGeo();
    return g.sl > 0 ? g : 0;
  }, 3000) || await relGeo();
  check('鼠标滚轮停在这一排上时改成横滚（原来一点反应都没有）',
    relWheel.sl > relBefore.sl && relWheel.cardScroll === relBefore.cardScroll,
    `scrollLeft ${relBefore.sl} → ${relWheel.sl}，弹窗 scrollTop ${relBefore.cardScroll}→${relWheel.cardScroll}`);

  // 键盘：Tab 到第 3 格必须是整格，不是"露出来的那 2/3"
  await cdp.eval("document.querySelectorAll('.rel-item')[0].focus()");
  for (let i = 0; i < 2; i++) {
    await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
    await sleep(200);
  }
  const relFocus = JSON.parse(await cdp.eval(`(() => {
    const a = document.activeElement, row = document.querySelector('.rel-row');
    const b = a.getBoundingClientRect(), rr = row.getBoundingClientRect();
    return JSON.stringify({
      inRow: !!a.closest('.rel-row'), idx: [...row.children].indexOf(a),
      gapR: Math.round(rr.right - b.right), sl: Math.round(row.scrollLeft),
    });
  })()`));
  check('Tab 到第 3 格时整格滚进框（原来有 45px 在框外）',
    relFocus.inRow === true && relFocus.idx === 2 && relFocus.gapR >= 0 && relFocus.gapR <= 20,
    `第 ${relFocus.idx + 1} 格，右侧余量 ${relFocus.gapR}px，scrollLeft=${relFocus.sl}`);

  // 滚到底：右端提示消失、左端出现；滚回开头再翻回来
  await cdp.eval("(() => { const r = document.querySelector('.rel-row'); r.scrollLeft = r.scrollWidth; })()");
  await sleep(300);
  const relEnd = await relGeo();
  await cdp.eval("document.querySelector('.rel-row').scrollLeft = 0");
  await sleep(300);
  const relHome = await relGeo();
  check('滚到底端不再假装右边还有，回开头也不再假装左边还有',
    relEnd.edge === 'l' && relHome.edge === 'r',
    `到底 edge=${relEnd.edge}（sl=${relEnd.sl}/${relEnd.max}），回开头 edge=${relHome.edge}`);


  // 16) 提示条（toast）：全站反馈只有这一个出口，之前两处毛病都是"越要紧越看不清"
  //     ① 居中靠 left:50% + translateX(-50%)，可入场动画 rise 的末帧是 transform:none、
  //        fill-mode 又是 both —— 动画一停位移就被覆盖，提示从屏幕中线开始往右排，
  //        390 宽实测右端超出 129px，分享链接/存储写满这类提示只剩前半句。
  //     ② 只有 white-space:nowrap 没有 max-width：最长那条（459px）在 320 屏左右各切 70px。
  //     这里不测文案，测 CSS 契约：真实长度的提示在任何宽度下都必须完整、居中。
  const TOAST_LONG = '已按链接直达。称呼用的是「旅人」，可在「我的」里修改。';
  const TOAST_SHORT = '已恢复站点默认封面';
  const toastBox = async (msg, w, h) => {
    await cdp.send('Emulation.setDeviceMetricsOverride',
      { width: w, height: h, deviceScaleFactor: 1, mobile: w < 600 });
    const raw = await cdp.eval(`(async () => {
      const t = document.getElementById('toast');
      t.hidden = true; void t.offsetWidth;        // display:none 会重置入场动画，与真实再次弹出一致
      t.textContent = ${JSON.stringify(msg)};
      t.hidden = false;
      await new Promise(r => setTimeout(r, 420)); // .3s 动画跑完再量，专门抓"末帧覆盖居中"
      const b = t.getBoundingClientRect();
      return JSON.stringify({
        w: Math.round(b.width), h: Math.round(b.height),
        l: Math.round(b.left), r: Math.round(b.right),
        cx: +(b.left + b.width / 2).toFixed(1), vw: innerWidth,
      });
    })()`);
    await sleep(120);
    return JSON.parse(raw);
  };
  const t320 = await toastBox(TOAST_LONG, 320, 568);
  check('最窄屏的提示条完整可见且真正居中（动画结束也不跑偏）',
    t320.l >= 0 && t320.r <= t320.vw && Math.abs(t320.cx - t320.vw / 2) <= 1,
    `320 宽下 左${t320.l}/右${t320.r}，中心 ${t320.cx} vs ${t320.vw / 2}`);
  check('长提示在窄屏折行而不是被裁掉',
    t320.w <= 320 - 32 + 1 && t320.h > 50,
    `宽 ${t320.w}px（上限 288），高 ${t320.h}px（单行约 46，折行 66）`);
  // 此时提示条正压在详情操作条上（320×568 实测 442~508 完全覆盖按钮 452~485）。
  // 它是纯反馈，不该把点击吃掉 —— 否则提示挂着的 2.6 秒里按钮下半截点不动。
  const tHit = await cdp.eval(`(() => {
    const t = document.getElementById('toast');
    const b = document.getElementById('intro-next');
    if (!b || b.hidden || !b.getBoundingClientRect().height) return JSON.stringify({ skip: '按钮不可见' });
    const r = b.getBoundingClientRect(), tr = t.getBoundingClientRect();
    const x = r.left + r.width / 2, y = r.bottom - 4;
    const el = document.elementFromPoint(x, y);
    return JSON.stringify({
      overlap: Math.round(Math.min(tr.bottom, r.bottom) - Math.max(tr.top, r.top)),
      inBtn: !!(el && (el.id === 'intro-next' || el.closest('#intro-next'))),
      hit: el ? (el.id || el.className || el.tagName) : 'null',
    });
  })()`);
  const hit = JSON.parse(tHit);
  check('提示条不抢点击：盖住操作条时按钮仍点得着',
    hit.overlap > 0 && hit.inBtn === true,
    hit.skip || `重叠 ${hit.overlap}px，最底 4px 命中 ${hit.hit}`);
  // 3D 场景的热点提示是同一个毛病：base 的 translateX(-50%) 被 rise 末帧的
  // transform:none 盖掉，提示以场景中线为左缘、整块偏右半个身位（1280 宽偏 56px）。
  // 不必真进 3D（要 WebGL）：让 #stage 参与布局但不显示，量的是同一个盒模型。
  const tipBox = await cdp.eval(`(async () => {
    const st = document.getElementById('stage');
    const wasHidden = st.hidden;
    st.hidden = false;                          // 站内 [hidden] 是 display:none!important，只能摘属性
    st.style.visibility = 'hidden'; st.style.pointerEvents = 'none';
    const tip = document.getElementById('hotspot-tip');
    const keep = tip.innerHTML;
    tip.innerHTML = '<b>拙政园</b><span>按 G 看解说</span>';
    tip.hidden = true; void tip.offsetWidth; tip.hidden = false;
    await new Promise(r => setTimeout(r, 450));
    const b = tip.getBoundingClientRect(), p = st.getBoundingClientRect();
    const out = { w: Math.round(b.width), cx: Math.round(b.left + b.width / 2),
                  pc: Math.round(p.left + p.width / 2) };
    tip.innerHTML = keep; tip.hidden = true;
    st.style.visibility = ''; st.style.pointerEvents = '';
    st.hidden = wasHidden;
    return JSON.stringify(out);
  })()`);
  const tip = JSON.parse(tipBox);
  check('3D 热点提示也真正居中（同一个动画末帧覆盖问题）',
    tip.w > 0 && Math.abs(tip.cx - tip.pc) <= 1,
    `中心 ${tip.cx} vs 场景中心 ${tip.pc}（宽 ${tip.w}px）`);
  const t320s = await toastBox(TOAST_SHORT, 320, 568);
  check('短提示仍是单行胶囊，没为了长文案把观感做塌',
    t320s.h <= 48 && t320s.w < 200 && t320s.l >= 0 && t320s.r <= t320s.vw,
    `${t320s.w}×${t320s.h}px，左${t320s.l}`);
  const t1440 = await toastBox(TOAST_LONG, 1440, 900);
  check('桌面宽屏仍单行居中（原来的样子没变）',
    t1440.h <= 48 && Math.abs(t1440.cx - 720) <= 1 && t1440.w < 500,
    `${t1440.w}×${t1440.h}px，中心 ${t1440.cx}`);
  await cdp.send('Emulation.setEmulatedMedia', { features: REDUCE });
  await sleep(200);
  const tRM = await cdp.eval("getComputedStyle(document.getElementById('toast')).animationName");
  await cdp.send('Emulation.setEmulatedMedia', { features: [] });
  check('减少动效时提示条不再上滑', tRM === 'none' || tRM === '',
    'animation-name=' + (tRM || '空'));
  await cdp.send('Emulation.clearDeviceMetricsOverride');

  // 16c) 顶栏（header.home-head）在窄屏 / 平板的排布与吸附
  //      ① 原来只在 ≤720 才允许换行，721~1023 之间仍是不换行的 flex：flex 子项被压到
  //         min-content 后，品牌「夜游神 · 山河漫游」折成两行、徽章「昵称 / 头衔」
  //         一字一行（768 实测顶栏 363px、徽章宽 15px）。
  //      ② ≤720 虽然换行了，但 position:sticky 让 130~173px 的顶栏永久压在 320/375
  //         屏幕上（占 30% / 26%），滚景点列表时正文只剩四分之三。
  //      现在 ≤1023 统一两行（品牌一行、入口一行）+ position:static，滚动后随页面离开；
  //      ≥1024 仍是一行吸顶 85px。最坏情况用 12 字昵称 + 最高头衔（9 字）去量 —— 短名字
  //      放得过不算数（默认测试值「测试员」3 个字比真实用户短得多）。
  const LONG_NICK = '一二三四五六七八九十甲乙';
  const headerAt = async (w, h) => {
    await cdp.send('Emulation.setDeviceMetricsOverride',
      { width: w, height: h, deviceScaleFactor: 1, mobile: w < 600 });
    await cdp.navigate(BASE);
    await cdp.eval(`localStorage.setItem('other-side-wuxi-v1', JSON.stringify({
      user:{name:${JSON.stringify(LONG_NICK)},createdAt:Date.now()}, visits:{}, covers:{},
      footprints:Array.from({length:25},(_,i)=>({id:'hf'+i,prov:'江苏',city:'苏州',spot:'拙政园',
        spotName:'拙政园',place:'东北街',text:'',mood:3,score:7,ts:Date.now()-i*3600e3}))}));
      localStorage.removeItem('nr_last_nav');`);
    await cdp.navigate(BASE);
    await waitFor(async () => (await cdp.eval(
      "document.querySelectorAll('#spot-grid .spot-card').length")) >= 10, 15000);
    return JSON.parse(await cdp.eval(`(async () => {
      const head = document.querySelector('.home-head');
      const hb = head.getBoundingClientRect();
      const bT = document.querySelector('.brand-text b').getBoundingClientRect();
      const bI = document.querySelector('.brand-text i').getBoundingClientRect();
      const badge = document.querySelector('.user-badge');
      const uS = badge.querySelector('span').getBoundingClientRect();
      const uE = badge.querySelector('em').getBoundingClientRect();
      const pos = getComputedStyle(head).position;
      const home = document.getElementById('home');
      const out = { pos, headH: Math.round(hb.height), brandB: Math.round(bT.height),
        brandI: Math.round(bI.height), badgeW: Math.round(badge.getBoundingClientRect().width),
        badgeLine: Math.round(Math.max(uS.height, uE.height)),
        nick: badge.querySelector('span').textContent.trim() };
      home.scrollTop = 500;
      await new Promise(r => setTimeout(r, 150));
      const after = head.getBoundingClientRect();
      out.scrolled = Math.round(home.scrollTop);
      out.topAfter = Math.round(after.top);
      out.bottomAfter = Math.round(after.bottom);
      home.scrollTop = 0;
      return JSON.stringify(out);
    })()`));
  };
  const hd320 = await headerAt(320, 568);
  const hd375 = await headerAt(375, 667);
  const hd768 = await headerAt(768, 900);
  const hd900 = await headerAt(900, 900);
  const hd1023 = await headerAt(1023, 900);
  const hd1280 = await headerAt(1280, 900);
  check('窄屏/平板顶栏不再把品牌与昵称压成竖排（768 下两行 130px、昵称仍横排）',
    hd768.brandB <= 30 && hd768.brandI <= 20 && hd768.badgeW >= 150
      && hd768.badgeLine <= 24 && hd768.headH >= 100 && hd768.headH <= 150
      && hd768.nick === LONG_NICK,
    `768：顶栏 ${hd768.headH}px，品牌标题行高 ${hd768.brandB}，徽章宽 ${hd768.badgeW} / 行高 ${hd768.badgeLine}`);
  check('顶栏在 ≤1023 改为随页面滚走（不吸顶），滚 500px 后完全离开视口',
    [hd320, hd375, hd768, hd900, hd1023].every(x => x.pos !== 'sticky' && x.scrolled === 500 && x.bottomAfter <= 0),
    [hd320, hd375, hd768, hd900, hd1023]
      .map(x => `${x.pos}@bottom${x.bottomAfter}`).join(' / '),
  );
  check('桌面宽屏（≥1024）仍是一行吸顶 85px，原来的样子没变',
    hd1280.pos === 'sticky' && hd1280.headH <= 90 && hd1280.topAfter === 0
      && hd1280.brandB <= 30 && hd1280.badgeW >= 150,
    `1280：${hd1280.pos} ${hd1280.headH}px，滚 500px 后 top=${hd1280.topAfter}`);
  await cdp.send('Emulation.clearDeviceMetricsOverride');

  // 17) 3D 运行时的预热时机：主页不预支，打开景点详情才下
  //     「进入 3D 漫游」按钮只长在景点详情弹窗里（#intro-enter），在主页翻省份/
  //     城市卡片时一次都用不上。原先进站就在空闲时段预下 5 个模块 777KB
  //     （gzip 约 194KB，其中 three 内核 169KB），停在列表上的访客白付。
  //     判据只看网络层记账（cdp.net）：performance 条目会随缓冲区/缓存状态丢条目。
  //     ⚠ 必须先回 about:blank 再进站：同文档 hash 跳转不重建模块图，
  //     之前进过 3D 的话 three 已在内存里，怎么改都不会再发请求（假绿）。
  //     ⚠ 先把 Network Information API 钉成「4g、非省流量」：这台机器上 Chrome 的
  //       网络质量估计会抖成 3g（NQE 按实测 RTT 估的，headless 冷启动很容易落到 3g），
  //       而 three-loader.shouldWarmUp 对 2G/3G 是**主动放弃预热**（产品设计，
  //       不是回归）。不钉住的话这条断言测的是网络抖动，不是预热时机。
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `try {
      Object.defineProperty(navigator, 'connection', {
        configurable: true,
        get: () => ({ saveData: false, effectiveType: '4g', downlink: 10, rtt: 50 }),
      });
    } catch (e) {}`,
  });
  const netFrom = cdp.net.length;
  await cdp.navigate('about:blank');
  await cdp.navigate(BASE);
  await sleep(3500);
  const connSeen = await cdp.eval("(navigator.connection || {}).effectiveType || 'none'");
  const homeTail = cdp.net.slice(netFrom);
  const threeAtHome = homeTail.filter(u => /\/js\/(?:vendor\/three\/|scenes\.js|roam\.js|textures\.js)/.test(u));
  check('主页空闲不预下 3D 运行时（入口只在景点详情里）',
    threeAtHome.length === 0 && connSeen === '4g',
    (threeAtHome.length ? '多下载 ' + threeAtHome.length + ' 个：' + threeAtHome[0].replace(BASE, '') : '未请求')
    + '（网络判定=' + connSeen + '）');

  // 反过来也要守住：真进了详情就必须开始下，否则点「进入 3D」才现下，体验倒退。
  const spotFrom = cdp.net.length;
  await cdp.navigate(BASE + '#/江苏/苏州/拙政园');
  const threeAfter = await waitFor(() => {
    const hit = cdp.net.slice(spotFrom).some(u => /three\.module(?:\.min)?\.js/.test(u));
    return hit || null;
  }, 9000);
  const spotModalOpen = await cdp.eval("document.getElementById('intro-modal').hidden === false");
  check('打开景点详情后才开始下 3D 运行时（点按钮时不干等）',
    threeAfter === true && spotModalOpen === true,
    'three 已请求=' + !!threeAfter + '，详情已开=' + spotModalOpen);

  // 18) 景点类型标签：场馆类不再标成「公园」，长城不再标成「山岳」
  //     类型 t 同时决定卡片上那行小字和进 3D 的默认场景。目录早期没有 museum
  //     这一类，35 处博物馆/纪念馆沿用了 park、5 处长城用了 mountain —— 页面上
  //     明晃晃写着「山西博物院 · 公园」。这里真点进去，按名字读标签与解说首句。
  await cdp.navigate('about:blank');
  await cdp.navigate(BASE + '#/山西/太原');
  await waitFor(async () => (await cdp.eval(
    "document.querySelectorAll('#spot-grid .spot-card').length")) >= 5, 15000);
  const tags = JSON.parse(await cdp.eval(`JSON.stringify(
    [...document.querySelectorAll('#spot-grid .spot-card')].map(c => {
      const h = c.querySelector('.spot-body h3'), g = c.querySelector('.tag');
      return ((h && h.textContent) || '').trim() + '=' + ((g && g.textContent) || '').trim();
    }))`));
  const museumCard = tags.find(t => t.startsWith('山西博物院=')) || '';
  const parkLeft = tags.filter(t => /(博物馆|博物院|纪念馆)=公园$/.test(t));
  check('博物馆卡片标「博物馆」而不是「公园」',
    museumCard === '山西博物院=博物馆' && parkLeft.length === 0,
    museumCard + (parkLeft.length ? '，仍有 ' + parkLeft.length + ' 处标公园' : ''));
  await cdp.eval(`(() => {
    const c = [...document.querySelectorAll('#spot-grid .spot-card')]
      .find(x => (((x.querySelector('h3') || {}).textContent) || '').trim() === '山西博物院');
    if (c) c.click();
    return !!c;
  })()`);
  const detMuseum = await waitFor(async () => {
    const o = JSON.parse(await cdp.eval(`(() => {
      const m = document.getElementById('intro-modal');
      if (!m || m.hidden) return JSON.stringify({ open: false });
      return JSON.stringify({
        open: true,
        tag: ((document.getElementById('intro-tag') || {}).textContent || '').trim(),
        // 整块正文一起看：类型名会同时出现在标签、解说首句和热梗里，
        // 只要还有一处写着「公园」就说明标签没换干净
        text: (m.textContent || '').replace(/\\s+/g, ''),
      });
    })()`));
    return o.open && o.tag ? o : null;
  }, 15000);
  check('详情页的类型标签与正文都用「博物馆」',
    !!detMuseum && /博物馆$/.test(detMuseum.tag) && !detMuseum.text.includes('公园类景点'),
    detMuseum ? `标签="${detMuseum.tag}"，正文含「公园」=${/公园类景点/.test(detMuseum.text)}`
              : '详情没打开');

  // 18a2) 温泉 / 溶洞也各归其类：原先 6 处温泉是 park（卡片写「公园」），
  //       27 处溶洞是 mountain（卡片写「山岳」）—— 名字一眼就能对上的高置信规则。
  const cardTag = async (provCity, name) => {
    await cdp.navigate('about:blank');
    await cdp.navigate(BASE + '#/' + provCity.split('/').map(encodeURIComponent).join('/'));
    await waitFor(async () => (await cdp.eval(
      "document.querySelectorAll('#spot-grid .spot-card').length")) >= 3, 15000);
    return waitFor(async () => {
      const o = JSON.parse(await cdp.eval(`(() => {
        const c = [...document.querySelectorAll('#spot-grid .spot-card')]
          .find(x => (((x.querySelector('h3') || {}).textContent) || '').trim() === ${JSON.stringify(name)});
        if (!c) return JSON.stringify({ ok: false });
        return JSON.stringify({ ok: true, tag: ((c.querySelector('.tag') || {}).textContent || '').trim() });
      })()`));
      return o.ok ? o : null;
    }, 15000);
  };
  const spCard = await cardTag('湖北/咸宁', '咸宁温泉谷');
  check('温泉景点卡片标「温泉」而不是「公园」',
    !!spCard && spCard.tag === '温泉', spCard ? `标签="${spCard.tag}"` : '卡片没找到');
  const caveCard = await cardTag('贵州/毕节', '织金洞');
  check('溶洞景点卡片标「溶洞」而不是「山岳」',
    !!caveCard && caveCard.tag === '溶洞', caveCard ? `标签="${caveCard.tag}"` : '卡片没找到');

  // 18b) 简介讲的得是这处风景，不是同名的行政区
  //      景点名常常同时是乡镇/街道/县的名字，维基对这些名字只有行政区词条。
  //      「千山」以前卡面上写着「千山区是辽宁省鞍山市下辖的一个市辖区」，
  //      甚至把「千山区下辖 2 个街道办事处…」当成历史沿革。fix_admin_desc 换成了
  //      「千山景区」那条并把区划表删掉 —— 这里读**页面上的文字**守门。
  await cdp.navigate('about:blank');
  await cdp.navigate(BASE + '#/辽宁/鞍山');
  await waitFor(async () => (await cdp.eval(
    "document.querySelectorAll('#spot-grid .spot-card').length")) >= 3, 15000);
  const qsCard = await waitFor(async () => {
    const o = JSON.parse(await cdp.eval(`(() => {
      const c = [...document.querySelectorAll('#spot-grid .spot-card')]
        .find(x => (((x.querySelector('h3') || {}).textContent) || '').trim() === '千山');
      if (!c) return JSON.stringify({ ok: false });
      const p = c.querySelector('.spot-body p');
      return JSON.stringify({ ok: true, text: ((p || {}).textContent || '').trim() });
    })()`));
    // 卡片先用手写一句话占位，本省简介分片到了才换成词条原文：等真简介出现再判
    // （分片永远不到时 fallback 不含「千山」→ 超时照旧判红）
    return (o.ok && /千山/.test(o.text)) ? o : null;
  }, 15000);
  check('景点简介讲的是这处风景，不是同名的行政区（千山不再写「市辖区」）',
    !!qsCard && !/市辖区|下辖的一个/.test(qsCard.text) && /千山/.test(qsCard.text),
    qsCard ? `卡片简介="${qsCard.text.slice(0, 40)}"` : '千山卡片没出现');
  await cdp.eval(`(() => {
    const c = [...document.querySelectorAll('#spot-grid .spot-card')]
      .find(x => (((x.querySelector('h3') || {}).textContent) || '').trim() === '千山');
    if (c) c.click();
    return !!c;
  })()`);
  const qsHist = await waitFor(async () => {
    const o = JSON.parse(await cdp.eval(`(() => {
      const m = document.getElementById('intro-modal');
      if (!m || m.hidden) return JSON.stringify({ open: false });
      return JSON.stringify({
        open: true,
        desc: (document.getElementById('intro-desc') || {}).textContent || '',
        hist: (document.getElementById('hist-text') || {}).textContent || '',
      });
    })()`));
    return o.open ? o : null;
  }, 15000);
  check('历史沿革不再是一份行政区划表（千山那条「下辖 2 个街道」已删）',
    !!qsHist && !/街道办事处|行政村|村级行政区/.test(qsHist.hist)
      && !/市辖区/.test(qsHist.desc),
    qsHist ? `简介「${(qsHist.desc || '').slice(0, 24)}…」沿革 ${(qsHist.hist || '').length} 字`
           : '详情没打开');

  // 18b2) 俗称景点也有真简介，而不是套话
  //      百科 openapi 只认精确词条标题，「鸟巢水立方」「鸽子窝」这类俗称一律
  //      返回空 → 卡片上只能显示 lexicon.expandDesc 的通用套话
  //      （「…这里四季景致各异，晨昏光影不同」）。data/spot_alias.json 把俗称
  //      换成正式词条名后补上了真简介。这里读页面上那张卡的文字：
  //      必须提到鸟巢/国家体育场，且不再是那句套话。
  await cdp.navigate('about:blank');
  await cdp.navigate(BASE + '#/北京/北京');
  await waitFor(async () => (await cdp.eval(
    "document.querySelectorAll('#spot-grid .spot-card').length")) >= 3, 20000);
  const aliasCard = await waitFor(async () => {
    const o = JSON.parse(await cdp.eval(`(() => {
      const c = [...document.querySelectorAll('#spot-grid .spot-card')]
        .find(x => (((x.querySelector('h3') || {}).textContent) || '').trim() === '鸟巢水立方');
      if (!c) return JSON.stringify({ ok: false });
      const p = c.querySelector('.spot-body p');
      return JSON.stringify({ ok: true, text: ((p || {}).textContent || '').trim() });
    })()`));
    // 同上：等本省简介分片把真词条换上来（fallback 的通用套话不含「鸟巢」→ 超时判红）
    return (o.ok && /鸟巢|国家体育场/.test(o.text)) ? o : null;
  }, 15000);
  check('俗称景点补上了真简介（鸟巢水立方不再显示通用套话）',
    !!aliasCard && /鸟巢|国家体育场/.test(aliasCard.text)
      && !/四季景致各异|晨昏光影不同/.test(aliasCard.text),
    aliasCard ? `卡片简介="${aliasCard.text.slice(0, 40)}…"` : '鸟巢水立方卡片没出现');

  // 18c) 历史沿革不能是境外的同名事物
  //      维基按标题给正文，景点名与境外事物同名就串味：常德「诗墙」挂的是荷兰
  //      莱顿的诗墙（「莱顿市」「特根-贝尔德基金会」），抚州「梦湖」挂的是月球
  //      月海（Lacus Somniorum），烟台「长岛」挂的是纽约长岛（冰川堆积、威斯康星
  //      冰期）。首句闸门只读 80 字、只认「位于/是 + 国名」，这类开篇全放行。
  //      裁定表 data/long_subject_judge.json 里：诗墙/梦湖整条撤稿，长岛换成
  //      「长岛县」。这里读**页面上的文字**守门。
  //      撤稿的两处「没有沿革」与「分片还没到」外观相同，所以等本省长介绍分片
  //      真的发出请求之后再读，并且给一个 2.5s 的有界静置（等到就算，等不到按
  //      「本来就没有」处理）；长岛是换稿，直接等正文出现，不存在歧义。
  const HIST_CASES = [
    { path: '#/湖南/常德', name: '诗墙', bad: /莱顿|荷兰|特根|西班牙语诗歌/, good: /常德|沅江|诗墙/ },
    { path: '#/江西/抚州', name: '梦湖', bad: /月海|月球|Lacus|陨石坑/, good: /抚州|梦湖|湖/ },
    { path: '#/山东/烟台', name: '长岛', bad: /美洲|威斯康星|冰川堆积|纽约/, good: /长岛|烟台|山东/, mustHave: true },
  ];
  for (const hc of HIST_CASES) {
    await cdp.navigate('about:blank');
    await cdp.navigate(BASE + hc.path);
    await waitFor(async () => (await cdp.eval(
      "document.querySelectorAll('#spot-grid .spot-card').length")) >= 3, 20000);
    const netFrom = cdp.net.length;
    const hcClicked = await cdp.eval(`(() => {
      const c = [...document.querySelectorAll('#spot-grid .spot-card')]
        .find(x => (((x.querySelector('h3') || {}).textContent) || '').trim() === ${JSON.stringify(hc.name)});
      if (c) c.click();
      return !!c;
    })()`);
    const hcT0 = Date.now();
    const hcDet = hcClicked ? await waitFor(async () => {
      const o = JSON.parse(await cdp.eval(`(() => {
        const m = document.getElementById('intro-modal');
        if (!m || m.hidden) return JSON.stringify({ open: false });
        return JSON.stringify({
          open: true,
          hist: ((document.getElementById('hist-text') || {}).textContent || '').trim(),
        });
      })()`));
      if (!o.open) return null;
      if (o.hist) return o;
      // 没有正文：等长介绍分片确实请求过，再给 2.5s 让渲染落地，之后按「本来就没有」算
      const asked = cdp.net.slice(netFrom).some(u => /long-db-/.test(u));
      return asked && Date.now() - hcT0 > 2500 ? o : null;
    }, 20000) : null;
    const hcHist = (hcDet && hcDet.hist) || '';
    check(`历史沿革讲的是本地这一处，不是境外的同名事物（${hc.name}）`,
      !!hcDet && !hc.bad.test(hcHist)
        && (hc.mustHave ? hc.good.test(hcHist) : (!hcHist || hc.good.test(hcHist))),
      hcDet ? `沿革 ${hcHist.length} 字：${hcHist.slice(0, 28)}` : '详情没打开');
  }

  // 长城在 3D 里该走遗址模板：标签跟着类型走，名字里带长城的不许再是「山岳」。
  await cdp.navigate('about:blank');
  await cdp.navigate(BASE + '#/北京/北京');
  await waitFor(async () => (await cdp.eval(
    "document.querySelectorAll('#spot-grid .spot-card').length")) >= 5, 15000);
  const bjTags = JSON.parse(await cdp.eval(`JSON.stringify(
    [...document.querySelectorAll('#spot-grid .spot-card')].map(c => {
      const h = c.querySelector('.spot-body h3'), g = c.querySelector('.tag');
      return ((h && h.textContent) || '').trim() + '=' + ((g && g.textContent) || '').trim();
    }))`));
  const wallTag = bjTags.find(t => t.includes('长城')) || '';
  check('长城卡片标「遗址古迹」而不是「山岳」',
    wallTag.endsWith('=遗址古迹'), wallTag || '没找到长城卡片');

  // 18d) 同名异物：卡面简介讲的得是这处风景，不是同名的商品/设施/人物
  //      景点名同时是商品名、设施名、人物名时，按名字命中的词条与风景毫不相干。
  //      12-08 全量扫了一遍：「桃花潭」拿到的是泾县出产的桃花潭酒（白酒），
  //      「沙县」拿到的是三明沙县机场，「海伦」拿到的是海伦·凯勒的生平，
  //      「格萨尔」拿到的是史诗《格萨尔王传》。前两条改成词条里的景区正文，
  //      后两条与「海昏侯」（列侯爵位）、「中山纪念堂」（全球综述）一起撤稿回退手写。
  //      这里读**页面上的文字**守门，不看库里有没有那条记录。
  await cdp.navigate('about:blank');
  await cdp.navigate(BASE + '#/安徽/宣城');
  await waitFor(async () => (await cdp.eval(
    "document.querySelectorAll('#spot-grid .spot-card').length")) >= 4, 15000);
  const peachCard = await waitFor(async () => {
    const o = JSON.parse(await cdp.eval(`(() => {
      const c = [...document.querySelectorAll('#spot-grid .spot-card')]
        .find(x => (((x.querySelector('h3') || {}).textContent) || '').trim() === '桃花潭');
      if (!c) return JSON.stringify({ ok: false });
      const p = c.querySelector('.spot-body p');
      return JSON.stringify({ ok: true, text: ((p || {}).textContent || '').trim() });
    })()`));
    return o.ok ? o : null;
  }, 15000);
  check('简介讲的是本处风景，不是同名的商品（桃花潭不再是「桃花潭酒」）',
    !!peachCard && !/酒厂|白酒|酿酒/.test(peachCard.text) && /潭|泾县|李白/.test(peachCard.text),
    peachCard ? `卡片简介="${peachCard.text.slice(0, 42)}"` : '桃花潭卡片没出现');

  // 18e) 景点名不许带编辑记号 / 同城不许挂别处的景点
  //      「日月潭（部分）」是写稿时标注「这条只写一部分」的记号，被当成景点名
  //      挂到了嘉义（日月潭在南投，台中的那处才是正主），它的主图标题还是
  //      《嘉義市區夜景鳥瞰》—— 名字和图同时对不上。整条已删除：同一个潭在
  //      台中还有一条，留着只会让嘉义多出一处不在嘉义的景点。
  await cdp.navigate('about:blank');
  await cdp.navigate(BASE + '#/台湾/嘉义');
  await waitFor(async () => (await cdp.eval(
    "document.querySelectorAll('#spot-grid .spot-card').length")) >= 4, 15000);
  const cyInfo = await waitFor(async () => {
    const o = JSON.parse(await cdp.eval(`(() => JSON.stringify({
      names: [...document.querySelectorAll('#spot-grid .spot-card h3')]
        .map(h => (h.textContent || '').trim()),
    }))()`));
    return o.names.length ? o : null;
  }, 20000);
  check('景点名不带编辑记号、也不把别处的景点挂在名下（嘉义不再有「日月潭（部分）」）',
    !!cyInfo && !cyInfo.names.some(n => /（部分）|\(部分\)/.test(n))
      && !cyInfo.names.some(n => /日月潭/.test(n)),
    cyInfo ? `嘉义 ${cyInfo.names.length} 处：${cyInfo.names.join('、')}` : '嘉义景点列表没加载');

  // 18f) 同一处景观不许在列表里数两遍 / 不许挂到集散地城市
  //      「天池」与「天山天池」是博格达峰下的同一座湖，却分别挂在昌吉和乌鲁木齐；
  //      昌吉那条的长介绍整篇在讲长白山的火山口湖（唯一的「新疆」出现在
  //      「远远超过新疆的天山天池」这种比较句里，旧闸门把它当成了本地证据）。
  //      「大竹海」与「安吉竹海」同是安吉的中国大竹海，湖州列表并排两张卡。
  const cityNames = async (prov, city, min) => {
    await cdp.navigate('about:blank');
    await cdp.navigate(BASE + '#/' + prov + '/' + city);
    await waitFor(async () => (await cdp.eval(
      "document.querySelectorAll('#spot-grid .spot-card').length")) >= min, 20000);
    return waitFor(async () => {
      const o = JSON.parse(await cdp.eval(`(() => JSON.stringify({
        names: [...document.querySelectorAll('#spot-grid .spot-card h3')]
          .map(h => (h.textContent || '').trim()),
      }))()`));
      return o.names.length ? o.names : null;
    }, 20000);
  };
  const cjNames = await cityNames('新疆', '昌吉', 4);
  check('昌吉把「天池」并成「天山天池」，同一座湖不再两条',
    !!cjNames && cjNames.includes('天山天池') && !cjNames.includes('天池'),
    cjNames ? `昌吉 ${cjNames.length} 处：${cjNames.join('、')}` : '昌吉景点列表没加载');
  const wlmqNames = await cityNames('新疆', '乌鲁木齐', 3);
  check('天山天池不再挂在乌鲁木齐（乌鲁木齐只是集散地）',
    !!wlmqNames && !wlmqNames.includes('天山天池'),
    wlmqNames ? `乌鲁木齐 ${wlmqNames.length} 处：${wlmqNames.join('、')}` : '乌鲁木齐景点列表没加载');
  const hzNames = await cityNames('浙江', '湖州', 3);
  check('湖州同一处竹海不再数两遍（安吉竹海 / 大竹海只留一条）',
    !!hzNames && hzNames.includes('安吉竹海') && !hzNames.includes('大竹海'),
    hzNames ? `湖州 ${hzNames.length} 处：${hzNames.join('、')}` : '湖州景点列表没加载');

  // 天山天池的历史沿革必须讲阜康那座湖，而不是长白山的火山口湖
  await cdp.navigate('about:blank');
  await cdp.navigate(BASE + '#/新疆/昌吉/天山天池');
  const tsHist = await waitFor(async () => {
    const o = JSON.parse(await cdp.eval(`(() => JSON.stringify({
      hist: (document.getElementById('hist-text') || {}).textContent || '',
      desc: (document.getElementById('spot-desc') || {}).textContent || '',
    }))()`));
    return o.hist.length > 200 ? o : null;
  }, 20000);
  check('天山天池的沿革讲的是阜康那座湖，不是长白山天池',
    !!tsHist && /阜康|博格达/.test(tsHist.hist) && !/长白山/.test(tsHist.hist),
    tsHist ? `沿革 ${tsHist.hist.length} 字：${tsHist.hist.slice(0, 40)}…`
           : '天山天池详情没打开或沿革为空');

  // ── 换层的焦点管理 ──────────────────────────────────────────────
  // 列表是整块重画的，被聚焦的那张卡连同 DOM 一起没了。修复前实测：
  // 在省卡上按 Enter 进市列表，焦点掉回 <body>，要连按 5 次 Tab 才碰得到第一张卡；
  // 面包屑返回同理，而且回不到原来那张。现在下钻落第一张、上行落回原卡，
  // 同层重绘（简介分片到货）也按 navKey 把焦点还回去。
  const activeInfo = () => cdp.eval(`(() => {
    const a = document.activeElement, g = document.getElementById('spot-grid');
    if (!a || a === document.body || !a.classList) return JSON.stringify({ body: true });
    const first = g.querySelector('.spot-card');
    const r = a.getBoundingClientRect();
    return JSON.stringify({
      label: a.getAttribute('aria-label') || '',
      card: a.classList.contains('spot-card'),
      isFirst: a === first,
      inView: r.top >= -1 && r.bottom <= innerHeight + 1,
      status: (document.getElementById('nav-status').textContent || '').trim(),
    });
  })()`);

  await cdp.navigate('about:blank');
  await cdp.navigate(BASE);
  await sleep(400);
  // 还没登录就先过一道欢迎页；已登录则直接落在省份网格
  await cdp.eval(`(() => {
    const g = document.getElementById('gate');
    if (g && !g.hidden) { document.getElementById('gate-name').value = '测试员';
      document.getElementById('gate-enter').click(); }
    return 1;
  })()`);
  await waitFor(async () => (await cdp.eval(
    "document.querySelectorAll('#spot-grid .spot-card').length")) >= 10, 15000);
  const provFocus = await cdp.eval(`(() => {
    const c = [...document.querySelectorAll('#spot-grid .spot-card')]
      .find(x => (x.getAttribute('aria-label') || '').startsWith('江苏，'));
    if (!c) return '';
    c.focus(); return c.getAttribute('aria-label');
  })()`);
  await cdp.key('Enter', 'Enter', 13);
  const dived = await waitFor(async () => {
    const s = JSON.parse(await activeInfo());
    return s.card && s.isFirst ? s : null;
  }, 8000);
  check('键盘下钻后焦点跟到新列表第一张卡（不再掉回 body）',
    !!provFocus && !!dived && dived.inView,
    dived ? `焦点="${dived.label}"，第一张=${dived.isFirst}，在视口内=${dived.inView}`
          : '焦点没有落在新列表的卡上');

  // 读屏播报：视觉上有横幅，读屏原本一片沉默
  const live = await cdp.eval(`(() => { const el = document.getElementById('nav-status');
    return JSON.stringify({ text: (el.textContent || '').trim(), role: el.getAttribute('role'),
      live: el.getAttribute('aria-live') }); })()`);
  const lv = JSON.parse(live);
  check('换层时读屏有播报（不只靠视觉横幅）',
    lv.role === 'status' && lv.live === 'polite' && /共 \d+ 个城市/.test(lv.text),
    `role=${lv.role} aria-live=${lv.live} 文本="${lv.text}"`);

  // 面包屑「全国」：落回刚才那个省卡，而不是新列表第一张
  await cdp.eval(`[...document.querySelectorAll('#breadcrumb a')].find(x => x.dataset.go === 'prov').click()`);
  const backUp = await waitFor(async () => {
    const s = JSON.parse(await activeInfo());
    return s.card && s.label.startsWith('江苏，') ? s : null;
  }, 8000);
  check('面包屑返回全国后焦点落回刚才那个省卡',
    !!backUp && !backUp.isFirst,
    backUp ? `焦点="${backUp.label}"，第一张=${backUp.isFirst}` : '焦点没回到江苏省卡');

  // 同层重绘：扣住简介分片，进景点层后聚焦第 3 张，放行分片（到货会整块重画）
  descHold = true;
  descHeld.length = 0;
  await cdp.navigate('about:blank');
  await cdp.navigate(BASE + '#/浙江/杭州');
  await waitFor(async () => (await cdp.eval(
    "document.querySelectorAll('#spot-grid .spot-card').length")) >= 6, 15000);
  await waitFor(async () => descHeld.length > 0, 8000);
  const heldBefore = descHeld.length;
  const cardBefore = JSON.parse(await cdp.eval(`(() => {
    const g = document.getElementById('spot-grid');
    const c = g.querySelectorAll('.spot-card')[2];
    c.focus();
    return JSON.stringify({ key: c.dataset.navKey, label: c.getAttribute('aria-label') || '',
      len: (c.querySelector('p').textContent || '').length });
  })()`));
  descHold = false;
  for (const rid of descHeld) await cdp.send('Fetch.continueRequest', { requestId: rid }).catch(() => {});
  const redrawn = await waitFor(async () => {
    const s = JSON.parse(await cdp.eval(`(() => {
      const c = document.querySelectorAll('#spot-grid .spot-card')[2];
      return JSON.stringify({ label: c.getAttribute('aria-label') || '',
        len: (c.querySelector('p').textContent || '').length,
        act: document.activeElement.getAttribute && (document.activeElement.getAttribute('aria-label') || ''),
        actCard: !!(document.activeElement && document.activeElement.classList
          && document.activeElement.classList.contains('spot-card')) });
    })()`));
    return s.len > cardBefore.len ? s : null;
  }, 12000);
  check('同层重绘（简介分片到货）不把焦点扔回 body',
    !!redrawn && redrawn.actCard && redrawn.act === cardBefore.label,
    redrawn ? `重画前焦点="${cardBefore.label}"（简介 ${cardBefore.len} 字）→ 重画后焦点="${redrawn.act}"（简介 ${redrawn.len} 字），扣住分片 ${heldBefore} 个`
            : `简介没到货（扣住 ${heldBefore} 个分片），无法判定`);

  // ── 足迹时间线：读屏能分清抹的是哪一条 + 删完焦点不丢 ──────────────
  // 时间线里每枚足迹都挂一个「×」按钮，可访问名原来就是那个字符本身：
  // 读屏念出来是一串「× 按钮」，用户不知道要删掉哪一条；删完 renderTimeline()
  // 整块重画，按钮连同焦点一起没了，焦点掉回 <body>，接着按 Tab 从页首重来。
  // 这里守住：名字唯一且带景点/时间、列表有 list 语义、删完焦点落在下一条。
  const KEY_STORE = 'other-side-wuxi-v1';
  const seedFootprints = async () => {
    await cdp.navigate(BASE);
    // 存储顺序是「先来在前」（addFootprint 用 push），时间线再 reverse 成最新在上
    await cdp.eval(`localStorage.setItem('${KEY_STORE}', JSON.stringify({
      user:{name:'测试员',createdAt:Date.now()}, visits:{}, covers:{}, footprints:[
        {id:'fp-old',prov:'江苏',city:'苏州',spot:'拙政园',spotName:'拙政园',place:'东北街',text:'',mood:3,score:7,ts:Date.now()-7200e3},
        {id:'fp-new',prov:'浙江',city:'杭州',spot:'灵隐寺',spotName:'灵隐寺',place:'飞来峰下',text:'风很凉',mood:4,score:9,ts:Date.now()-3600e3}
      ]})); localStorage.removeItem('nr_last_nav');`);
    await cdp.navigate(BASE);
    return waitFor(async () => (await cdp.eval(
      "document.querySelectorAll('#timeline .tl-del').length")) === 2, 15000);
  };
  await seedFootprints();
  const tlInfo = JSON.parse(await cdp.eval(`(() => {
    const box = document.getElementById('timeline');
    return JSON.stringify({
      boxRole: box.getAttribute('role'),
      itemRoles: [...box.querySelectorAll('.tl-item')].map(i => i.getAttribute('role')),
      names: [...box.querySelectorAll('.tl-del')].map(b => ({
        text: b.textContent.trim(),
        name: (b.getAttribute('aria-label') || b.textContent || '').trim(),
      })),
    });
  })()`));
  const names = tlInfo.names.map(n => n.name);
  check('足迹的删除按钮各有自己的名字（原来一串都叫「×」）',
    tlInfo.boxRole === 'list' && tlInfo.itemRoles.length === 2
      && tlInfo.itemRoles.every(r => r === 'listitem')
      && tlInfo.names.every(n => n.text === '×')
      // 顺序按时间倒序排，这里只要求两条名字互不相同且各自点到景点
      && names.every(n => n.includes('抹去') && n !== '×')
      && names[0] !== names[1]
      && names.some(n => n.includes('拙政园')) && names.some(n => n.includes('灵隐寺')),
    `列表=${tlInfo.boxRole}/${tlInfo.itemRoles.join(',')} 名字=${names.join(' | ')}`);

  const delFocus = JSON.parse(await cdp.eval(`(() => {
    // 删「灵隐寺」那条（最新在上，索引 0），剩下的拙政园应当接住焦点
    document.querySelectorAll('#timeline .tl-del')[0].focus();
    document.querySelectorAll('#timeline .tl-del')[0].click();
    const a = document.activeElement;
    return JSON.stringify({
      tag: a.tagName, del: a.classList.contains('tl-del'),
      name: (a.getAttribute('aria-label') || '').trim(),
      left: document.querySelectorAll('#timeline .tl-del').length,
      count: (document.getElementById('fp-count').textContent || '').trim(),
      toast: (document.getElementById('toast').textContent || '').trim(),
      onBody: a === document.body,
    });
  })()`));
  check('键盘删掉一枚足迹后焦点落到下一条，不回到页首',
    delFocus.del && !delFocus.onBody && delFocus.left === 1
      && delFocus.name.includes('拙政园') && delFocus.count === '共 1 枚足迹'
      && delFocus.toast.includes('灵隐寺'),
    `焦点=${delFocus.tag}.${delFocus.del ? 'tl-del' : '?'}「${delFocus.name}」剩余 ${delFocus.left} 条，`
      + `计数=${delFocus.count}，提示=${delFocus.toast}`);

  const emptyFocus = JSON.parse(await cdp.eval(`(() => {
    document.querySelector('#timeline .tl-del').click();
    const a = document.activeElement;
    return JSON.stringify({
      cls: a.className, tab: a.tabIndex, text: (a.textContent || '').trim().slice(0, 12),
      onBody: a === document.body,
    });
  })()`));
  check('删到一条不剩时焦点落到空态说明，而不是掉回 body',
    !emptyFocus.onBody && emptyFocus.tab === -1 && emptyFocus.text.startsWith('还没有足迹'),
    `焦点=.${emptyFocus.cls} tabindex=${emptyFocus.tab} 文本="${emptyFocus.text}"`);

  // 空态时间线里放的是说明 div，不是列表项：如果还挂着 role="list"，读屏会
  // 报「列表结构损坏」（axe aria-required-children）。空态必须摘掉列表角色，
  // 有足迹时再由 renderTimeline 挂回 list + listitem（上一条用例已核）。
  const emptyList = JSON.parse(await cdp.eval(`(() => {
    const b = document.getElementById('timeline');
    return JSON.stringify({
      role: b.getAttribute('role'),
      kids: [...b.children].map(c => c.className),
      text: (b.textContent || '').trim().slice(0, 8),
    });
  })()`));
  check('删空后时间线摘掉 list 角色（空态说明不是 listitem）',
    emptyList.role === null && emptyList.kids.length === 1
      && emptyList.kids[0] === 'tl-empty' && emptyList.text.startsWith('还没有足迹'),
    `role=${emptyList.role === null ? '无' : emptyList.role} 子节点=${emptyList.kids.join(',')}`);

  // 语义结构：卡片标题从 h4 提回 h3（上级是 hero 的 h2，h2→h4 跳级会被 axe
  // 判 heading-order）；页头/主内容归位到 banner / main 地标，读屏能按地标跳读。
  const sem = JSON.parse(await cdp.eval(`(() => {
    const vis = [...document.querySelectorAll('#home h1,#home h2,#home h3,#home h4,#home h5,#home h6')]
      .filter(h => h.getClientRects().length);
    const levels = vis.map(h => +h.tagName[1]);
    return JSON.stringify({
      levels: levels.slice(0, 6),
      skipped: levels.some((v, i) => i > 0 && v > levels[i - 1] + 1),
      cardH3: document.querySelectorAll('#spot-grid .spot-card .spot-body h3').length,
      cardH4: document.querySelectorAll('#spot-grid .spot-card h4').length,
      header: document.querySelector('#home > header.home-head') ? 1 : 0,
      main: document.querySelector('#home > main#home-main') ? 1 : 0,
      gateTag: document.getElementById('gate').tagName,
    });
  })()`));
  const axHeader = await axOf(cdp, '.home-head');
  const axMain = await axOf(cdp, '#home-main');
  check('主页有 banner / main 地标，卡片标题 h3 不跳级',
    sem.header === 1 && sem.main === 1 && sem.gateTag === 'MAIN'
      && axHeader && axHeader.role === 'banner' && axMain && axMain.role === 'main'
      && !sem.skipped && sem.cardH4 === 0 && sem.cardH3 > 0,
    `header=${axHeader && axHeader.role} main=${axMain && axMain.role} gate=${sem.gateTag} `
      + `卡片=${sem.cardH3} 个 h3/${sem.cardH4} 个 h4 标题层级=${sem.levels.join(',')}`);

  // ── 足迹时间线：一页 30 条，第 31 枚之后要能翻出来 ──────────────
  // 原实现 `fps.slice(0, 30)` 是硬截断，而计数照实写「共 N 枚」：攒了 40 枚的用户
  // 屏幕上只有 30 条，更早的那些既看不见也删不掉，界面一句提示都没有。
  await cdp.navigate(BASE);
  await cdp.eval(`localStorage.setItem('${KEY_STORE}', JSON.stringify({
    user:{name:'测试员',createdAt:Date.now()}, visits:{}, covers:{},
    footprints: Array.from({length:40}, (_, i) => ({
      id:'fp-'+i, prov:'江苏', city:'苏州', spot:'拙政园', spotName:'拙政园',
      place:'东北街', text:'', mood:3, score:7, ts: Date.now() - i*600e3
    }))
  })); localStorage.removeItem('nr_last_nav');`);
  await cdp.navigate(BASE);
  await waitFor(async () => (await cdp.eval(
    "document.querySelectorAll('#timeline .tl-item').length")) === 30, 15000);
  const tlPaged = JSON.parse(await cdp.eval(`(() => {
    const foot = document.getElementById('tl-footer');
    return JSON.stringify({
      items: document.querySelectorAll('#timeline .tl-item').length,
      count: (document.getElementById('fp-count').textContent||'').trim(),
      hidden: foot.hidden,
      label: (foot.querySelector('.tl-more-label').textContent||'').trim(),
      btnName: (foot.querySelector('.tl-more').getAttribute('aria-label')||'').trim(),
    });
  })()`));
  check('足迹超过一页时先画 30 条，并把「还剩几枚」说出来',
    tlPaged.items === 30 && tlPaged.count === '共 40 枚足迹'
      && tlPaged.hidden === false && tlPaged.label.includes('10') && tlPaged.btnName.includes('10'),
    `首屏 ${tlPaged.items} 条，计数=${tlPaged.count}，`
      + (tlPaged.hidden ? '没有翻页入口' : `按钮「${tlPaged.label}」/ 名字「${tlPaged.btnName}」`));

  const tlMore = JSON.parse(await cdp.eval(`(() => {
    document.querySelector('#tl-footer .tl-more').click();
    const a = document.activeElement;
    const foot = document.getElementById('tl-footer');
    return JSON.stringify({
      items: document.querySelectorAll('#timeline .tl-item').length,
      hidden: foot.hidden,
      focusDel: a.classList.contains('tl-del'),
      focusName: (a.getAttribute('aria-label')||'').trim(),
      toast: (document.getElementById('toast').textContent||'').trim(),
      onBody: a === document.body,
    });
  })()`));
  check('点「还有更早的」把剩下的补齐，焦点交给新补出来的那一条',
    tlMore.items === 40 && tlMore.hidden === true && tlMore.focusDel && !tlMore.onBody
      && tlMore.focusName.includes('拙政园') && tlMore.toast.includes('40'),
    `展开后 ${tlMore.items} 条，按钮=${tlMore.hidden ? '收起' : '仍在'}，`
      + `焦点=${tlMore.onBody ? 'body' : '「' + tlMore.focusName + '」'}，提示=「${tlMore.toast}」`);

  // ── 展开全文的折叠状态 ────────────────────────────────────────
  // 折叠只在 CSS 上（-webkit-line-clamp），按钮文字从「展开」换成「收起」也只是
  // 视觉线索；状态没写在 aria-expanded 上，读屏用户听到的永远是同一个「展开全文」。
  await cdp.navigate(BASE + '#/' + enc('浙江') + '/' + enc('杭州') + '/' + enc('灵隐寺'));
  const histMore = await waitFor(async () => {
    const s = await cdp.eval(`(() => {
      const m = document.getElementById('hist-more');
      if (!m || m.hidden) return '';
      return JSON.stringify({ expanded: m.getAttribute('aria-expanded'),
        controls: m.getAttribute('aria-controls'),
        clamp: document.getElementById('hist-text').classList.contains('clamp') });
    })()`);
    return s || null;
  }, 20000);
  const afterMore = histMore ? JSON.parse(await cdp.eval(`(() => {
    const m = document.getElementById('hist-more');
    m.click();
    const opened = { expanded: m.getAttribute('aria-expanded'), text: m.textContent.trim(),
      clamp: document.getElementById('hist-text').classList.contains('clamp') };
    m.click();
    const closed = { expanded: m.getAttribute('aria-expanded'),
      clamp: document.getElementById('hist-text').classList.contains('clamp') };
    return JSON.stringify({ opened, closed });
  })()`)) : null;
  const his = histMore ? JSON.parse(histMore) : null;
  check('「展开全文」把折叠状态写在 aria-expanded 上（展开→收起都同步）',
    !!his && his.expanded === 'false' && his.controls === 'hist-text' && his.clamp === true
      && afterMore.opened.expanded === 'true' && afterMore.opened.clamp === false
      && afterMore.closed.expanded === 'false' && afterMore.closed.clamp === true,
    his ? `初始=${his.expanded}/controls=${his.controls} 展开后=${afterMore.opened.expanded}`
      + ` 收起后=${afterMore.closed.expanded}` : '20s 内没等到可折叠的历史沿革');

  // ── 跳过导航 ──────────────────────────────────────────────────
  // 头部 5 个按钮挡在内容前面，键盘用户每次进站都要按 5 次 Tab 才够得着列表。
  // 跳过链接平时藏在视口上方，聚焦才滑进来；激活后落到第一张卡，且不能动地址
  // （整站地址栏是 hash 路由，锚点会把 #/省/市 冲掉）。
  await cdp.navigate(BASE);
  await waitFor(async () => (await cdp.eval(
    "document.querySelectorAll('#spot-grid .spot-card').length")) >= 10, 15000);
  const skipIdle = JSON.parse(await cdp.eval(`(() => {
    const b = document.getElementById('skip-link');
    if (!b) return JSON.stringify({ exists: false });
    const r = b.getBoundingClientRect();
    return JSON.stringify({ exists: true, top: Math.round(r.top), inView: r.bottom > 0,
      text: b.textContent.trim(), hash: decodeURIComponent(location.hash) });
  })()`));
  // 滑下来有 0.18s 过渡，聚焦与量位置必须分开两步：同一帧里读到的还是 -72。
  // 而且页面必须在最前台：后台 target 里 :focus 不生效（焦点在元素上但不匹配伪类），
  // 这一条会变成与代码无关的假红（11-30 心情卡踩过同一个坑）。
  await cdp.send('Page.bringToFront');
  await cdp.eval(`document.getElementById('skip-link').focus()`);
  await sleep(320);
  const skipFocused = JSON.parse(await cdp.eval(`(() => {
    const b = document.getElementById('skip-link');
    const r = b.getBoundingClientRect();
    return JSON.stringify({ top: Math.round(r.top), inView: r.top >= 0 && r.bottom <= innerHeight,
      outline: getComputedStyle(b).outlineWidth });
  })()`));
  const skipAct = JSON.parse(await cdp.eval(`(() => {
    const before = decodeURIComponent(location.hash);
    document.getElementById('skip-link').click();
    const a = document.activeElement;
    return JSON.stringify({ card: a.classList.contains('spot-card'),
      label: (a.getAttribute('aria-label') || '').slice(0, 20),
      hashBefore: before, hashAfter: decodeURIComponent(location.hash) });
  })()`));
  check('跳过导航：平时藏在视口外，聚焦可见，激活后直达列表第一张',
    skipIdle.exists && skipIdle.top < 0 && !skipIdle.inView
      && skipFocused.inView && skipFocused.outline !== '0px'
      && skipAct.card && skipAct.hashAfter === skipAct.hashBefore,
    skipIdle.exists
      ? `静止 top=${skipIdle.top} 聚焦 top=${skipFocused.top} 焦点环=${skipFocused.outline}`
        + ` 激活后=「${skipAct.label}」 地址 ${skipAct.hashBefore} → ${skipAct.hashAfter}`
      : '跳过链接不存在');

  // 19a-2) 卡片上印着的摘要，读屏用户也要能听到。
  //      卡片是 role=button + aria-label，名字只有「北京，省会 北京，进入城市列表」——
  //      屏幕上那行「五朝古都，皇城根下……」原本整个被名字顶掉：Tab 过去的人，
  //      和省卡上写的简介完全绝缘。判据取浏览器算出来的 AX description，
  //      不是"有没有挂 aria-describedby"（id 写错、目标被删都只有 AX 层看得见）。
  const provAx = await axOf(cdp, '#spot-grid .spot-card');
  const provShown = await cdp.eval(`(() => {
    const c = document.querySelector('#spot-grid .spot-card');
    return (c.querySelector('.spot-body p').textContent || '').trim();
  })()`);
  check('省卡的简介读屏也听得到（Tab 过去不只有一个省名）',
    !!provAx && provAx.role === 'button' && provShown.length >= 6
      && provAx.desc.indexOf(provShown) >= 0,
    provAx
      ? `AX 描述="${provAx.desc.slice(0, 30)}…"（屏上 "${provShown.slice(0, 18)}…"）`
      : '取不到省卡的 AX 节点');

  // 19b) 城市卡封面同样是 WebP 变体，且按设备像素选档（1x 屏取 320 档）。
  //      城市封面直接复用景点主图（800px JPEG，单张 50~120KB），一省 13~22 座城市，
  //      进省那一屏原本要 1.1MB+，是整站最重的一屏。挑江苏（13 市）测：
  //      直辖市只有一座城，量不出量级。
  //      1x 屏的选档要显式钉 devicePixelRatio=1（无头 Edge 默认跟宿主屏幕走，
  //      本机是 2）；改 DPR 本身不会让浏览器重选，所以紧跟一次换文档。
  await cdp.send('Emulation.setDeviceMetricsOverride',
    { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await cdp.navigate(BASE.replace(/\/$/, '') + '/?city1x=' + Date.now()
    + '#/' + encodeURIComponent('江苏'));
  const cityGridOk = await waitFor(async () => (await hashDepth()) >= 1, 12000);
  await waitFor(async () => (await cdp.eval(
    "document.querySelectorAll('.spot-card .spot-cover img').length")) >= 10, 8000);
  const cityCoverBudget = JSON.parse(await cdp.eval(`(async () => {
    const imgs = [...document.querySelectorAll('.spot-card .spot-cover img')];
    const srcs = [...new Set(imgs.map(i => i.getAttribute('src')).filter(Boolean))];
    const cur = imgs.map(i => i.currentSrc || '').filter(Boolean);
    const size = s => fetch(s).then(r => r.ok ? r.blob() : null)
      .then(b => (b ? b.size : 0)).catch(() => 0);
    const sizes = await Promise.all(srcs.map(size));
    const sum = a => a.reduce((x, y) => x + y, 0);
    return JSON.stringify({
      n: srcs.length,
      webp: srcs.filter(s => /\\.webp$/.test(s)).length,
      total: Math.round(sum(sizes) / 1024),
      avg: srcs.length ? Math.round(sum(sizes) / srcs.length / 1024) : 0,
      curSmall: cur.filter(u => /-320\\.webp$/.test(u)).length,
      curN: cur.length,
    });
  })()`));
  check('城市卡封面是 WebP 变体（进省那一屏不再整屏拉原图）',
    cityGridOk && cityCoverBudget.n >= 10
      && cityCoverBudget.webp === cityCoverBudget.n && cityCoverBudget.avg <= 45,
    `${cityCoverBudget.webp}/${cityCoverBudget.n} 张 WebP，合计 ${cityCoverBudget.total}KB，均值 ${cityCoverBudget.avg}KB`);
  check('城市卡封面 1x 屏取 320 档', cityCoverBudget.curN >= 10
      && cityCoverBudget.curSmall === cityCoverBudget.curN,
    `1x 屏实取 320 档 ${cityCoverBudget.curSmall}/${cityCoverBudget.curN} 张`);

  // 19b-2) 城市卡同样要带上「哪个省」和一句话简介（名字里只写了城市名与处数）。
  const cityAx = await axOf(cdp, '#spot-grid .spot-card');
  const cityShown = JSON.parse(await cdp.eval(`(() => {
    const c = document.querySelector('#spot-grid .spot-card');
    return JSON.stringify({
      tag: (c.querySelector('.tag').textContent || '').trim(),
      p: (c.querySelector('.spot-body p').textContent || '').trim(),
    });
  })()`));
  check('市卡把所属省份和简介挂进了读屏描述',
    !!cityAx && cityShown.tag.length >= 2 && cityShown.p.length >= 6
      && cityAx.desc.indexOf(cityShown.tag) >= 0 && cityAx.desc.indexOf(cityShown.p) >= 0,
    cityAx
      ? `AX 描述="${cityAx.desc.slice(0, 32)}…"（屏上「${cityShown.tag}｜${cityShown.p.slice(0, 14)}…」）`
      : '取不到市卡的 AX 节点');


  // 19c) 景点卡片图：同样走 640 宽 WebP 变体，详情页大图仍是原图。
  //      卡片图在页面上只有 170px 高（宽 280~400 CSS px），却一直引用 800px
  //      的 JPEG 原图。南京一层 12 张卡 930KB，比整个省网格（617KB）还重。
  //      两条一起守：卡片必须用变体（字节真的降下来），详情页必须还是原图
  //      （别为了省字节把弹窗里的大图也换糊了）。
  await cdp.navigate(BASE.replace(/\/$/, '') + '#/' + encodeURIComponent('江苏')
    + '/' + encodeURIComponent('南京'));
  await waitFor(async () => (await cdp.eval(
    "document.querySelectorAll('.spot-card .spot-cover img[src]').length")) >= 10, 10000);
  // currentSrc 要等浏览器真的开始取图（按 srcset 选完档）才有值：刚插完 src 就量
  // 会读到 0/N（1x 档还没选），等至少 10 张已开始加载再取快照
  await waitFor(async () => (await cdp.eval(
    "[...document.querySelectorAll('.spot-card .spot-cover img')].filter(i => i.currentSrc).length")) >= 10, 12000);
  const spotCardBudget = JSON.parse(await cdp.eval(`(async () => {
    const imgs = [...document.querySelectorAll('.spot-card .spot-cover img')];
    const srcs = [...new Set(imgs.map(i => i.getAttribute('src')).filter(Boolean))];
    const cur = imgs.map(i => i.currentSrc || '').filter(Boolean);
    const size = s => fetch(s).then(r => r.ok ? r.blob() : null)
      .then(b => (b ? b.size : 0)).catch(() => 0);
    const cardSizes = await Promise.all(srcs.map(size));
    const curSizes = await Promise.all([...new Set(cur)].map(size));
    const isCard = s => s.indexOf('img/card/') === 0 && s.slice(-5) === '.webp';
    const origs = srcs.map(s => (isCard(s)
      ? 'img/baike/' + s.slice(9).replace(/\.webp$/, '.jpg') : s));
    const origSizes = await Promise.all(origs.map(size));
    const sum = a => a.reduce((x, y) => x + y, 0);
    return JSON.stringify({
      n: srcs.length,
      webp: srcs.filter(isCard).length,
      total: Math.round(sum(cardSizes) / 1024),
      origTotal: Math.round(sum(origSizes) / 1024),
      avg: srcs.length ? Math.round(sum(cardSizes) / srcs.length / 1024) : 0,
      curN: cur.length,
      curSmall: cur.filter(u => /-320\.webp$/.test(u)).length,
      curAvg: cur.length ? Math.round(sum(curSizes) / cur.length / 1024) : 0,
    });
  })()`));
  check('景点卡片图是 WebP 变体（进市那一屏不再整屏拉原图）',
    spotCardBudget.n >= 10 && spotCardBudget.webp === spotCardBudget.n
      && spotCardBudget.avg <= 55 && spotCardBudget.total < spotCardBudget.origTotal * 0.7,
    `${spotCardBudget.webp}/${spotCardBudget.n} 张 WebP，合计 ${spotCardBudget.total}KB`
      + `（原图 ${spotCardBudget.origTotal}KB，-${Math.round((1 - spotCardBudget.total
        / Math.max(1, spotCardBudget.origTotal)) * 100)}%），均值 ${spotCardBudget.avg}KB`);
  check('景点卡片图 1x 屏取 320 档（字节再降一半）',
    spotCardBudget.curN >= 10 && spotCardBudget.curSmall === spotCardBudget.curN
      && spotCardBudget.curAvg > 0 && spotCardBudget.curAvg <= spotCardBudget.avg * 0.6,
    `1x 屏实取 320 档 ${spotCardBudget.curSmall}/${spotCardBudget.curN} 张，`
      + `实下均值 ${spotCardBudget.curAvg}KB（640 档 ${spotCardBudget.avg}KB）`);

  // 19c-2) 景点卡：名字只有「中山陵，查看详情」，屏幕上写着「遗址古迹」和摘要。
  //        没有描述的话，读屏用户只能把每张卡都点开才知道那是什么地方。
  const spotAx = await axOf(cdp, '#spot-grid .spot-card');
  const spotShown = JSON.parse(await cdp.eval(`(() => {
    const c = document.querySelector('#spot-grid .spot-card');
    return JSON.stringify({
      tag: (c.querySelector('.tag').textContent || '').trim(),
      p: (c.querySelector('.spot-body p').textContent || '').trim(),
    });
  })()`));
  check('景点卡的类型标签与摘要读屏也听得到（不用逐个点开）',
    !!spotAx && spotShown.tag.length >= 2 && spotShown.p.length >= 6
      && spotAx.desc.indexOf(spotShown.tag) >= 0 && spotAx.desc.indexOf(spotShown.p) >= 0,
    spotAx
      ? `AX 描述="${spotAx.desc.slice(0, 34)}…"（屏上「${spotShown.tag}｜${spotShown.p.slice(0, 14)}…」）`
      : '取不到景点卡的 AX 节点');

  // 选档量完把视口交还给固定桌面尺寸，详情弹窗用例按 1280×900 的桌面宽度跑
  await cdp.send('Emulation.setDeviceMetricsOverride',
    { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  const detailNetMark = cdp.net.length;
  await cdp.eval("document.querySelector('.spot-card').click()");
  const detailCoverRaw = await waitFor(() => cdp.eval(`(() => {
    const m = document.getElementById('intro-modal');
    if (!m || m.hidden) return '';
    const i = m.querySelector('#intro-cover img');
    if (!i || !i.complete || !i.naturalWidth) return '';
    return JSON.stringify({ src: i.getAttribute('src') || '', cur: i.currentSrc || '',
      nw: i.naturalWidth, nh: i.naturalHeight });
  })()`), 15000);
  const detailCover = detailCoverRaw ? JSON.parse(detailCoverRaw) : null;
  // 19c-1) 详情页封面（桌面）：走 3:1 宽幅 WebP 变体。
  //         弹窗封面 min(720px,94vw)×240px，object-fit:cover 把原图上下约 55% 的
  //         像素裁掉却仍整张下载（中位 76KB）；宽幅变体只编码会显示的中带。
  //         地址由 introCoverSrc 按视口直接选（不用 <picture>：Chromium 仍会
  //         先按 <img src> 把原图拉下来，反而双份）。data-orig 留着做失败回落。
  //         这里同时验证「原图没有被一起请求」：currentSrc 必须是变体、src 也是变体。
  const detailSrc = detailCover ? detailCover.src : '';
  const detailCur = detailCover ? detailCover.cur : '';
  const detailOrigGuess = detailSrc.replace('img/detail/', 'img/baike/').replace(/\.webp$/, '.jpg');
  // ⚠ 先判「原图有没有被页面请求」，再做下面 detailBytes 的自测 fetch：
  //   我们自己的 fetch(原图) 也会进 cdp.net，顺序反了会把自测当成页面行为（假红）。
  const detailOrigAsked = !!detailOrigGuess
    && cdp.net.slice(detailNetMark).some(u => u.endsWith('/' + detailOrigGuess));
  const detailBytes = (detailCover && detailOrigGuess && detailCur) ? JSON.parse(
    await cdp.eval(`(async () => {
      const g = u => fetch(u).then(r => r.ok ? r.blob() : null)
        .then(b => (b ? b.size : 0)).catch(() => 0);
      const a = await g(${JSON.stringify(detailOrigGuess)});
      const b = await g(${JSON.stringify(detailCur)});
      return JSON.stringify({ orig: a, cur: b });
    })()`)) : null;
  check('详情页封面走 3:1 宽幅 WebP 变体（桌面）',
    !!detailCover && /^img\/detail\/.+\.webp$/.test(detailSrc)
      && /\/img\/detail\/.+\.webp$/.test(detailCur)
      && detailCover.nw > 0 && Math.abs(detailCover.nh - Math.round(detailCover.nw / 3)) <= 1
      && !!detailBytes && detailBytes.cur > 0 && detailBytes.cur < detailBytes.orig * 0.75,
    detailCover
      ? `原图 ${detailBytes ? Math.round(detailBytes.orig / 1024) : '?'}KB → `
        + `变体 ${detailCur.split('/').pop()}(${detailBytes ? Math.round(detailBytes.cur / 1024) : '?'}KB)，`
        + `自然尺寸 ${detailCover.nw}×${detailCover.nh}`
      : '详情未打开');

  // 19c-1a) 桌面宽度下原图那个地址一次都不该被请求（否则省下的字节又被原图吃回去）。
  //         用 CDP 网络层（item 0 的 cdp.net 数组）核对；快照须在 detailBytes 自测 fetch 之前取。
  check('桌面打开详情不额外拉 800px 原图（只下宽幅变体）', !detailOrigAsked,
    detailOrigAsked ? '原图也被请求了：' + detailOrigGuess : '未请求原图 ' + detailOrigGuess);

  // 19c-1a2) 图集第一格（主图）同样不再吃 800px 原图：走卡片变体（320/640 按 DPR 挑），
  //          点开灯箱时才用 data-full 里的原图（上一节已有灯箱断言）。
  const galFirst = JSON.parse(await cdp.eval(`(() => {
    const g = document.querySelector('#intro-gallery figure img');
    return JSON.stringify({ src: g ? (g.getAttribute('src') || '') : '',
      full: g ? (g.getAttribute('data-full') || '') : '',
      sizes: g ? !!g.getAttribute('sizes') : false });
  })()`));
  check('图集第一格用卡片 WebP 变体（主图原图留到灯箱再下）',
    /^img\/card\/.+\.webp$/.test(galFirst.src) && /^img\/baike\/.+\.jpg$/.test(galFirst.full)
      && galFirst.sizes,
    `格子=${galFirst.src} 灯箱原图=${galFirst.full} sizes=${galFirst.sizes}`);

  // 19c-1a3) 图集第 2/3 格是 360 图床热链（/dr/720_720_/，抽样中位 67KB、最大 127KB），
  //          可格子只有 215 CSS px 宽。现在写 240/360/480/720 四档 srcset 让浏览器
  //          按屏挑（1x 桌面取 240 档，中位 12KB），灯箱仍按 data-full 取 720 档原图。
  // 图集库分片到货前第 2/3 格是 data: 占位图（同样 complete 且 naturalWidth>0），
  // 必须等 currentSrc 变成真实 http(s) 图（分片到货 rebuildGallery 之后）再取样，
  // 否则量到的是占位图（currentSrc 是 data: URI，看不出档位）。
  const galExtraRaw = await waitFor(() => cdp.eval(`(() => {
    const imgs = [...document.querySelectorAll('#intro-gallery figure img')].slice(1);
    if (imgs.length < 2 || !imgs.every(i => i.complete && i.naturalWidth > 0
      && /^https?:/.test(i.currentSrc || ''))) return '';
    return JSON.stringify(imgs.map(i => ({ src: i.getAttribute('src') || '',
      cur: i.currentSrc || '', srcset: i.getAttribute('srcset') || '',
      sizes: i.getAttribute('sizes') || '', full: i.getAttribute('data-full') || '' })));
  })()`), 12000);
  const galExtra = galExtraRaw ? JSON.parse(galExtraRaw) : [];
  const tierOf = u => ((u || '').split('/dr/')[1] || '').split('/')[0];
  check('图集外链（第2/3格）带四档 srcset，1x 屏实取 240 档、灯箱原图仍指 720',
    galExtra.length === 2 && galExtra.every(g =>
      /\/dr\/240_240_\/\S+ 240w, \S+\/dr\/360_360_\/\S+ 360w, \S+\/dr\/480_480_\/\S+ 480w, \S+\/dr\/720_720_\/\S+ 720w/.test(g.srcset)
      && /\/dr\/240_240_\//.test(g.cur) && /\/dr\/720_720_\//.test(g.src)
      && g.full === g.src && g.sizes),
    galExtra.length
      ? galExtra.map(g => '格子取 ' + tierOf(g.cur) + ' / 灯箱 ' + tierOf(g.full)).join('；')
      : '图集外链未就绪');

  // 网络层核对：这次打开详情，外链只请求了 240 档，没有把 720 档也拖下来
  const cdnExtraReq = cdp.net.slice(detailNetMark).filter(u => /qhimgs\d*\.com\/dr\//.test(u));
  check('1x 屏打开详情不下载 720 档图集外链（只要 240 档）',
    cdnExtraReq.length >= 2 && cdnExtraReq.every(u => /\/dr\/240_240_\//.test(u)),
    cdnExtraReq.length ? cdnExtraReq.map(tierOf).join('、') : '无外链请求');

  // 19c-1a4) 2x 屏（桌面 1280 宽、deviceScaleFactor 2）：格子 430 设备像素 → 取 480 档
  await cdp.send('Emulation.setDeviceMetricsOverride',
    { width: 1280, height: 900, deviceScaleFactor: 2, mobile: false });
  await cdp.navigate(BASE.replace(/\/$/, '') + '/?dpr2=' + Date.now() + '#/'
    + encodeURIComponent('江苏') + '/' + encodeURIComponent('南京') + '/'
    + encodeURIComponent('中山陵'));
  const gal2xRaw = await waitFor(() => cdp.eval(`(() => {
    const imgs = [...document.querySelectorAll('#intro-gallery figure img')].slice(1);
    if (imgs.length < 2 || !imgs.every(i => i.complete && i.naturalWidth > 0
      && /^https?:/.test(i.currentSrc || ''))) return '';
    return JSON.stringify(imgs.map(i => i.currentSrc || ''));
  })()`), 15000);
  const gal2x = gal2xRaw ? JSON.parse(gal2xRaw) : [];
  check('2x 屏图集外链改取 480 档（240 档在高分屏会糊）',
    gal2x.length === 2 && gal2x.every(u => /\/dr\/480_480_\//.test(u)),
    gal2x.length ? gal2x.map(tierOf).join('、') : '外链未就绪');

  // 19c-1a5) 小档取不到（图床抽风/限流）：退回 src 属性那一档 720，不留空框
  await cdp.send('Emulation.setDeviceMetricsOverride',
    { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  cdnFailOnce = true;
  const cdnFailBefore = cdnFailHits;
  await cdp.navigate(BASE.replace(/\/$/, '') + '/?cdnfail=' + Date.now() + '#/'
    + encodeURIComponent('江苏') + '/' + encodeURIComponent('南京') + '/'
    + encodeURIComponent('中山陵'));
  const galFbRaw = await waitFor(() => cdp.eval(`(() => {
    const imgs = [...document.querySelectorAll('#intro-gallery figure img')].slice(1);
    if (imgs.length < 2 || !imgs.every(i => i.complete && i.naturalWidth > 0
      && /^https?:/.test(i.currentSrc || ''))) return '';
    return JSON.stringify(imgs.map(i => ({ cur: i.currentSrc || '',
      srcset: i.getAttribute('srcset') || '' })));
  })()`), 15000);
  const galFb = galFbRaw ? JSON.parse(galFbRaw) : [];
  check('图集外链小档取不到时退回 720 档（不留空框）',
    cdnFailHits > cdnFailBefore && galFb.length === 2
      && galFb.some(g => /\/dr\/720_720_\//.test(g.cur) && g.srcset === ''),
    galFb.length
      ? `掐断 ${cdnFailHits - cdnFailBefore} 次后实取 ${galFb.map(g => tierOf(g.cur) || 'none').join('、')}`
      : '外链未恢复');

  // 19c-1a6) 图组里 3 张 .bmp 外链（360 图床不对 BMP 重编码，720 档 303~421KB、
  //          连 240 档也有 99~152KB）已转成站内 WebP（img/gallery/*.webp，11~21KB）。
  //          打开中华恐龙园：第 3 格应是同源 WebP 完整解码、无 srcset，且不再请求 .bmp。
  const galWebpMark = cdp.net.length;
  await cdp.navigate(BASE.replace(/\/$/, '') + '/?galwebp=' + Date.now() + '#/'
    + encodeURIComponent('江苏') + '/' + encodeURIComponent('常州') + '/'
    + encodeURIComponent('中华恐龙园'));
  const galLocalRaw = await waitFor(() => cdp.eval(`(() => {
    const m = document.getElementById('intro-modal');
    if (!m || m.hidden) return '';
    const imgs = [...document.querySelectorAll('#intro-gallery figure img')].slice(1);
    if (imgs.length < 2 || !imgs.every(i => i.complete && i.naturalWidth > 0
      && /^https?:/.test(i.currentSrc || ''))) return '';
    return JSON.stringify(imgs.map(i => ({ src: i.getAttribute('src') || '',
      cur: i.currentSrc || '', srcset: i.getAttribute('srcset') || '',
      full: i.getAttribute('data-full') || '', nw: i.naturalWidth })));
  })()`), 15000);
  const galLocal = galLocalRaw ? JSON.parse(galLocalRaw) : [];
  const localG = galLocal.find(g => /^img\/gallery\/.+\.webp$/.test(g.src));
  check('图组 .bmp 外链已换站内 WebP（同源完整解码、不再拼 srcset）',
    !!localG && localG.nw > 0 && localG.cur.endsWith(localG.src)
      && localG.srcset === '' && localG.full === localG.src,
    localG ? localG.src + ' ' + localG.nw + 'px' : '站内图组未出现（imgs=' + galLocal.length + '）');
  const bmpReq = cdp.net.slice(galWebpMark).filter(u => /\.bmp(\?|$)/i.test(u));
  check('打开该景点不再请求任何 .bmp 外链', bmpReq.length === 0,
    bmpReq.length ? bmpReq.slice(0, 2).join('、') : '0 条 .bmp 请求');

  // 19c-1b) 窄屏（<640px）仍用原图：竖屏容器约 1.5:1，3:1 横带会被裁得只剩中间一小块。
  await cdp.send('Emulation.setDeviceMetricsOverride',
    { width: 375, height: 812, deviceScaleFactor: 2, mobile: true });
  await cdp.navigate(BASE.replace(/\/$/, '') + '/?narrow=' + Date.now() + '#/'
    + encodeURIComponent('江苏') + '/' + encodeURIComponent('南京') + '/'
    + encodeURIComponent('中山陵'));
  const narrowCoverRaw = await waitFor(() => cdp.eval(`(() => {
    const m = document.getElementById('intro-modal');
    if (!m || m.hidden) return '';
    const i = m.querySelector('#intro-cover img');
    if (!i || !i.complete || !i.naturalWidth) return '';
    return JSON.stringify({ src: i.getAttribute('src') || '', cur: i.currentSrc || '', nw: i.naturalWidth });
  })()`), 15000);
  const narrowCover = narrowCoverRaw ? JSON.parse(narrowCoverRaw) : null;
  check('窄屏详情封面仍用原图（3:1 横带不裁竖屏）',
    !!narrowCover && /\/img\/baike\/.+\.jpg$/.test(narrowCover.cur) && narrowCover.nw > 0,
    narrowCover ? `窄屏实取 ${narrowCover.cur}` : '窄屏详情未打开');

  // 19c-1c) 宽幅变体取不到（旧版 Pages 缓存 / 404）：退回原图，不能变成渐变底。
  await cdp.send('Emulation.setDeviceMetricsOverride',
    { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  detailBlock = true;
  const detailHitsBefore = detailFailHits;
  await cdp.navigate(BASE.replace(/\/$/, '') + '/?dcb=' + Date.now() + '#/'
    + encodeURIComponent('江苏') + '/' + encodeURIComponent('南京') + '/'
    + encodeURIComponent('中山陵'));
  const blockedCoverRaw = await waitFor(() => cdp.eval(`(() => {
    const m = document.getElementById('intro-modal');
    if (!m || m.hidden) return '';
    const i = m.querySelector('#intro-cover img');
    if (!i || !i.complete || !i.naturalWidth) return '';
    return JSON.stringify({ src: i.getAttribute('src') || '', cur: i.currentSrc || '',
      nw: i.naturalWidth });
  })()`), 15000);
  detailBlock = false;
  const blockedCover = blockedCoverRaw ? JSON.parse(blockedCoverRaw) : null;
  check('宽幅变体取不到时详情封面退回原图（不留渐变底）',
    !!blockedCover
      && blockedCover.src.indexOf('img/baike/') === 0
      && /\/img\/baike\/.+\.jpg$/.test(blockedCover.cur) && blockedCover.nw > 0
      && detailFailHits > detailHitsBefore,
    blockedCover
      ? `掐断 ${detailFailHits - detailHitsBefore} 次后实取 ${blockedCover.cur}，自然宽 ${blockedCover.nw}`
      : '变体被掐断后封面没有恢复');
  await cdp.send('Emulation.clearDeviceMetricsOverride');

  // 19d) 变体取不到时要退回原图，而不是留一个空框。
  //      常见场景：线上 Pages 还在上一版缓存里、变体被误删、图床抽风。
  //      这里把所有 img/card/* 判失败，换一座城市重新渲染，卡片图应改指 img/baike/*.jpg。
  cardBlock = true;
  const hitsBefore = cardFailHits;
  await cdp.navigate(BASE.replace(/\/$/, '') + '#/' + encodeURIComponent('江苏')
    + '/' + encodeURIComponent('苏州'));
  const fellBack = await waitFor(async () => {
    const r = await cdp.eval(`(() => {
      const imgs = [...document.querySelectorAll('.spot-card .spot-cover img')];
      const real = imgs.filter(i => (i.getAttribute('src') || '').indexOf('img/baike/') === 0);
      return JSON.stringify({ n: imgs.length, back: real.length,
        decoded: real.filter(i => i.complete && i.naturalWidth > 0).length });
    })()`);
    const v = JSON.parse(r);
    return v.back >= 4 && v.decoded >= 4 ? r : null;
  }, 15000);
  const fb = fellBack ? JSON.parse(fellBack) : null;
  check('卡片图变体取不到时退回原图（不留空框）',
    !!fb && cardFailHits > hitsBefore && fb.decoded >= 4,
    fb ? `退回原图 ${fb.back}/${fb.n} 张，解出 ${fb.decoded} 张，掐断 ${cardFailHits - hitsBefore} 次`
      : `掐断 ${cardFailHits - hitsBefore} 次后仍未退回原图`);
  cardBlock = false;

  // 19e) 坐标分片一次没下到，不许把整个会话的小地图判死
  //      坐标库按省分片（coords-shard-N.js），只在打开景点详情时 import()，小地图和街景按钮
  //      都靠它。以前 lazyDB 的失败分支把「失败」记成终局（failed=true 后 load()
  //      直接返回 {}）：4G 上这一次 chunk 被掐断（切后台 / 进电梯 / CDN 抖一下），
  //      这一趟会话里**每一处景点**都没有小地图、也没有街景按钮，只有刷新才回来。
  //      单测覆盖不到这条（模块图与网络都在浏览器里），所以在这里真掐一次请求，
  //      再换一处景点，要求它退避后自己重新 import() 并恢复。
  await cdp.navigate(BASE.replace(/\/$/, '') + '/?e2e=' + Date.now());
  await sleep(2500);
  coordBlockOnce = true;
  const coordReqsBefore = coordReqs;
  // 同文档 hash 跳转：换文档会重置模块图，坐标库又会重新从头加载，测不出"重试"。
  const openByHashInDoc = async (prov, city, name) => {
    await cdp.eval("location.hash = '#/' + encodeURIComponent(" + JSON.stringify(prov) + ")"
      + " + '/' + encodeURIComponent(" + JSON.stringify(city) + ")"
      + " + '/' + encodeURIComponent(" + JSON.stringify(name) + ")");
    return waitFor(() => cdp.eval(
      "((document.getElementById('intro-name')||{}).textContent) === " + JSON.stringify(name)), 15000);
  };
  const opened1 = await openByHashInDoc('北京', '北京', '故宫');
  await sleep(1500);
  const deadMap = await mapLocationOf();
  check('坐标分片没下到时小地图只是不显示（页面不报错）',
    opened1 === true && coordReqs > coordReqsBefore && deadMap.hidden === true,
    `掐断 ${coordReqs - coordReqsBefore} 次，小地图 hidden=${deadMap.hidden}`);
  const coordReqAfterFail = coordReqs;
  await sleep(2300);          // 等过 lazyDB 的 2s 退避
  const opened2 = await openByHashInDoc('北京', '北京', '天坛');
  const backMap = await waitFor(async () => {
    const s = await mapLocationOf();
    return s && !s.hidden && s.loc ? s : 0;
  }, 12000);
  const tiantanNear = backMap && Math.abs(backMap.loc[0] - 116.406) < 0.3
    && Math.abs(backMap.loc[1] - 39.882) < 0.3;
  check('坐标分片退避后换一处景点自动重试（不用刷新）',
    opened2 === true && coordReqs > coordReqAfterFail && !!tiantanNear,
    `重发 ${coordReqs - coordReqAfterFail} 次，坐标=${backMap ? String(backMap.loc) : '未显示'}`);

  // 19f) 简介分片一次没下到，不能把这一省整趟会话判死。
  //      desc-shard 以前把「试过」记为永久标记：进景点列表时那一片被掐断，
  //      换市重新渲染该省列表不再发请求，卡片整趟只剩 2~4 字手写兜底。
  //      这里掐断云南那片一次，换到同省另一市，必须重新 import 并换上词条原文。
  await cdp.eval(`localStorage.setItem('other-side-wuxi-v1', JSON.stringify({
    user:{name:'测试员',createdAt:Date.now()}, visits:{}, footprints:[], covers:{},
    fortunes:{}, lastTheme:'auto'
  })); localStorage.removeItem('nr_last_nav');`);
  const ynShard = await cdp.eval(
    "import('./js/spot-desc-shard-map.js').then(m => m.DESC_SHARD_OF['云南'])");
  descBlockHits = 0;
  descBlockIdx = ynShard;
  descReqCount[ynShard] = 0;
  await cdp.navigate(BASE.replace(/\/$/, '') + '/?e2e=' + Date.now() + '#/'
    + encodeURIComponent('云南') + '/' + encodeURIComponent('昆明'));
  const descFailSeen = await waitFor(() => descBlockHits >= 1, 15000);
  const descAfterFail = JSON.parse(await waitFor(async () => {
    const raw = await cdp.eval(
      "import('./js/desc-shard.js').then(m => JSON.stringify({ has: m.descHas('云南'), tried: m.descTried('云南') }))");
    const o = JSON.parse(raw);
    return (o.has === false && o.tried === false) ? raw : 0;
  }, 5000) || '{"has":true,"tried":true}');
  check('简介分片没下到后不再被记成「已请求」（允许重试）',
    descFailSeen && descAfterFail.has === false && descAfterFail.tried === false,
    `掐断 ${descBlockHits} 次，has=${descAfterFail.has} tried=${descAfterFail.tried}`);

  await cdp.eval("location.hash = '#/' + encodeURIComponent('云南') + '/' + encodeURIComponent('大理')");
  const descRetry = await waitFor(async () => {
    const raw = await cdp.eval(`import('./js/desc-shard.js').then(m => {
      const ds = [...document.querySelectorAll('#spot-grid .spot-card p')].map(p => p.textContent.trim());
      return JSON.stringify({ has: m.descHas('云南'),
        n: ds.length, ge30: ds.filter(d => d.length >= 30).length });
    })`);
    const o = JSON.parse(raw);
    return (o.has && o.n > 0 && o.ge30 >= Math.ceil(o.n * 0.6)) ? raw : 0;
  }, 12000);
  const dr = descRetry ? JSON.parse(descRetry) : null;
  check('简介分片失败后换同省另一市会自动重试并换上词条原文',
    !!dr && (descReqCount[ynShard] || 0) >= 2 && dr.ge30 >= Math.ceil(dr.n * 0.6),
    dr ? `该片请求 ${descReqCount[ynShard] || 0} 次，词条摘要 ${dr.ge30}/${dr.n}`
      : `未恢复（该片请求 ${descReqCount[ynShard] || 0} 次）`);

  // 19g) 搜索拉整库时一片失败，loadAllDesc 不能照样置 allDone：
  //      以前整趟会话搜索都少一省的正文命中，且之后再搜也不会补拉。
  await cdp.eval(`localStorage.setItem('other-side-wuxi-v1', JSON.stringify({
    user:{name:'测试员',createdAt:Date.now()}, visits:{}, footprints:[], covers:{},
    fortunes:{}, lastTheme:'auto'
  })); localStorage.removeItem('nr_last_nav');`);
  const sdShard = await cdp.eval(
    "import('./js/spot-desc-shard-map.js').then(m => m.DESC_SHARD_OF['山东'])");
  descBlockHits = 0;
  descBlockIdx = sdShard;
  descReqCount[sdShard] = 0;
  await cdp.navigate(BASE.replace(/\/$/, '') + '/?e2e=' + Date.now());
  await cdp.eval(`(() => {
    const i = document.getElementById('search-input');
    i.value = '西湖';
    i.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  const searchFailRaw = await waitFor(async () => {
    const raw = await cdp.eval(`import('./js/desc-shard.js').then(m => {
      const h = document.querySelector('.sr-head');
      return JSON.stringify({ all: m.descAllLoaded(), has: m.descHas('山东'),
        head: h ? h.textContent : '',
        results: document.querySelectorAll('.sr-item').length });
    })`);
    const o = JSON.parse(raw);
    return (descBlockHits >= 1 && o.has === false && o.all === false
      && o.results > 0 && !/加载中/.test(o.head)) ? raw : 0;
  }, 20000);
  const sfState = searchFailRaw ? JSON.parse(searchFailRaw) : null;
  check('简介整库一片失败时不算「整库就绪」（搜索仍继续补拉）',
    !!sfState && sfState.all === false && sfState.has === false && sfState.results > 0,
    sfState ? `allDone=${sfState.all} 山东片=${sfState.has} 结果 ${sfState.results} 条`
      : '首轮搜索整库未按预期落定');

  await cdp.eval(`(() => {
    const i = document.getElementById('search-input');
    i.value = '西湖';
    i.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  const searchRetry = await waitFor(async () => {
    const raw = await cdp.eval(`import('./js/desc-shard.js').then(m => JSON.stringify({
      all: m.descAllLoaded(), has: m.descHas('山东') }))`);
    const o = JSON.parse(raw);
    return (o.all && o.has) ? raw : 0;
  }, 15000);
  check('简介整库缺片下次搜索补拉成功（山东片重发并置为整库就绪）',
    !!searchRetry && (descReqCount[sdShard] || 0) >= 2,
    `该片请求 ${descReqCount[sdShard] || 0} 次，${searchRetry ? '整库已就绪' : '仍未就绪'}`);

  // 19h) 图组分片一次没下到：占位文案不再写「加载中」（那格不会自己变），
  //      下次打开同省景点自动重试，图集补齐。
  await cdp.eval(`localStorage.setItem('other-side-wuxi-v1', JSON.stringify({
    user:{name:'测试员',createdAt:Date.now()}, visits:{}, footprints:[], covers:{},
    fortunes:{}, lastTheme:'auto'
  })); localStorage.removeItem('nr_last_nav');`);
  const zjGal = await cdp.eval(
    "import('./js/gallery-shard-map.js').then(m => m.GALLERY_SHARD_OF['浙江'])");
  galleryBlockHits = 0;
  galleryBlockIdx = zjGal;
  galleryReqCount[zjGal] = 0;
  await cdp.navigate(BASE.replace(/\/$/, '') + '/?e2e=' + Date.now() + '#/'
    + encodeURIComponent('浙江') + '/' + encodeURIComponent('杭州') + '/' + encodeURIComponent('西湖'));
  const galFailRaw = await waitFor(async () => {
    const raw = await cdp.eval(`import('./js/gallery-shard.js').then(m => {
      const modal = document.getElementById('intro-modal');
      const labels = [...document.querySelectorAll('#intro-gallery figure')]
        .map(f => f.getAttribute('aria-label') || '');
      return JSON.stringify({ failed: m.galleryShardFailed('浙江'),
        ready: m.galleryShardReady('浙江'), open: !!(modal && !modal.hidden), labels });
    })`);
    const o = JSON.parse(raw);
    return (o.failed && o.open && o.labels.length === 3) ? raw : 0;
  }, 15000);
  const gf = galFailRaw ? JSON.parse(galFailRaw) : { failed: false, open: false, labels: [] };
  check('图组分片没下到时占位文案改说「暂无更多实景」（不再挂着加载中）',
    !!galFailRaw && galleryBlockHits === 1 && gf.failed === true && gf.ready === false
      && gf.labels.some(t => /暂无更多实景/.test(t))
      && !gf.labels.some(t => /加载中/.test(t)),
    gf.labels.length ? `掐断 ${galleryBlockHits} 次，占位名=` + gf.labels.join(' | ')
      : '详情未打开或未渲染图集');

  await cdp.eval("location.hash = '#/' + encodeURIComponent('浙江') + '/' + encodeURIComponent('杭州') + '/' + encodeURIComponent('灵隐寺')");
  const galRetryRaw = await waitFor(async () => {
    const raw = await cdp.eval(`import('./js/gallery-shard.js').then(m => {
      const name = (document.getElementById('intro-name') || {}).textContent || '';
      const labels = [...document.querySelectorAll('#intro-gallery figure')]
        .map(f => f.getAttribute('aria-label') || '');
      return JSON.stringify({ name, ready: m.galleryShardReady('浙江'),
        failed: m.galleryShardFailed('浙江'), labels });
    })`);
    const o = JSON.parse(raw);
    return (o.name === '灵隐寺' && o.ready && !o.failed && o.labels.length === 3
      && o.labels.every(t => /查看大图/.test(t))) ? raw : 0;
  }, 12000);
  const gr = galRetryRaw ? JSON.parse(galRetryRaw) : null;
  check('图组分片失败后下次打开同省景点自动重试（不用刷新）',
    !!gr && gr.ready === true && !gr.failed && (galleryReqCount[zjGal] || 0) >= 2,
    gr ? `该片请求 ${galleryReqCount[zjGal] || 0} 次，图集名=${gr.labels.join(' | ')}`
      : `未恢复（该片请求 ${galleryReqCount[zjGal] || 0} 次）`);

  // 20) 输入法组字（中文用户的默认输入路径）：组字中的回车选字 / Esc 撤候选 / ↓ 翻候选
  //     是发给输入法的，不是站点指令。旧行为：
  //       · 欢迎页打昵称时按回车选字 → 直接被当成提交，用半截拼音（或空串）进了站；
  //       · 搜索框组字中 220ms 防抖拿中间态先搜一版，按 Esc 撤候选会把输入整段清空并失焦；
  //       · 组字定稿的 input 事件带 isComposing=true（且在 compositionend 之前），
  //         所以必须由 compositionend 补搜一次，否则定稿后不出结果。
  await cdp.eval('localStorage.clear(); sessionStorage.clear();');
  await cdp.navigate(BASE.replace(/\/$/, '') + '/?e2e=' + Date.now());
  const gateReady = await waitFor(() => cdp.eval(
    "!document.getElementById('gate').hidden && document.getElementById('home').hidden"), 8000);
  await cdp.eval("document.getElementById('gate-name').focus(); document.getElementById('gate-name').value = '';");
  await cdp.send('Input.imeSetComposition', { text: 'xiaoming', selectionStart: 8, selectionEnd: 8 });
  await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
  await sleep(500);
  const imeGate = JSON.parse(await cdp.eval(`JSON.stringify({
    gate: !document.getElementById('gate').hidden,
    home: !document.getElementById('home').hidden,
    active: document.activeElement && document.activeElement.id,
    val: document.getElementById('gate-name').value,
    user: (JSON.parse(localStorage.getItem('other-side-wuxi-v1') || '{}').user || {}).name || '',
  })`));
  check('欢迎页组字中按回车只是选字（不会被当成提交送进站）',
    !!gateReady && imeGate.gate && !imeGate.home && imeGate.active === 'gate-name'
      && imeGate.val === 'xiaoming' && !imeGate.user,
    `欢迎页=${imeGate.gate} 主页=${imeGate.home} 焦点=${imeGate.active} 值=${imeGate.val} 已存称呼=${imeGate.user || '无'}`);

  // 选字定稿（Input.insertText 提交组字），再按回车才是真的进站
  await cdp.send('Input.insertText', { text: '小明' });
  await sleep(150);
  await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
  const imeEntered = await waitFor(async () => {
    const raw = await cdp.eval(`(() => {
      const h = document.getElementById('home');
      if (!h || h.hidden) return '';
      const n = document.querySelectorAll('#spot-grid .spot-card').length;
      if (n < 30) return '';
      return JSON.stringify({ n,
        user: (JSON.parse(localStorage.getItem('other-side-wuxi-v1') || '{}').user || {}).name || '',
        val: document.getElementById('gate-name').value });
    })()`);
    return raw || null;
  }, 10000);
  const ie = imeEntered ? JSON.parse(imeEntered) : null;
  check('选字定稿后回车才进站，称呼存的是中文而不是拼音串',
    !!ie && ie.user === '小明' && ie.n === 34 && ie.val === '小明',
    ie ? `卡片=${ie.n} 称呼=${ie.user} 输入框=${ie.val}` : '进站超时或未进站');

  // 搜索框：组字中间态不发搜索；按 Esc 撤候选不清空、不丢焦点
  await cdp.eval("(() => { const i = document.getElementById('search-input'); i.value = ''; i.focus(); })()");
  await cdp.send('Input.imeSetComposition', { text: '西湖', selectionStart: 2, selectionEnd: 2 });
  await sleep(500);
  const srComp = JSON.parse(await cdp.eval(`JSON.stringify({
    show: document.getElementById('search-results').classList.contains('show'),
    val: document.getElementById('search-input').value,
    active: document.activeElement && document.activeElement.id })`));
  check('搜索框组字中不发搜索（等选字定稿再按最终关键词搜）',
    !srComp.show && srComp.val === '西湖' && srComp.active === 'search-input',
    `面板=${srComp.show} 值=${srComp.val} 焦点=${srComp.active}`);

  await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
  await sleep(250);
  const srEsc = JSON.parse(await cdp.eval(`JSON.stringify({
    val: document.getElementById('search-input').value,
    active: document.activeElement && document.activeElement.id })`));
  check('组字中按 Esc 撤候选不清空输入、不丢焦点',
    srEsc.val === '西湖' && srEsc.active === 'search-input',
    `值=${srEsc.val} 焦点=${srEsc.active}`);

  // 定稿（compositionend）后照常按最终关键词出结果
  await cdp.send('Input.insertText', { text: '西湖' });
  const srDoneRaw = await waitFor(async () => {
    const raw = await cdp.eval(`(() => {
      const box = document.getElementById('search-results');
      const h = box.querySelector('.sr-head');
      const n = box.querySelectorAll('.sr-item').length;
      return JSON.stringify({ show: box.classList.contains('show'), n,
        head: h ? h.textContent : '', val: document.getElementById('search-input').value });
    })()`);
    const o = JSON.parse(raw);
    return (o.show && o.n > 0) ? raw : 0;
  }, 8000);
  const sd = srDoneRaw ? JSON.parse(srDoneRaw) : null;
  check('输入法定稿后照常出搜索结果',
    !!sd && sd.show && sd.n > 0 && sd.val === '西湖',
    sd ? `结果 ${sd.n} 条，值=${sd.val}，${sd.head}` : '定稿后未出结果');

  // 21) 地区数据按层加载：省/市网格只用省/市目录（js/spot-index.js 43KB），
  //     完整景点表（9 个 js/data/*.js 183KB）等真点进某市、或开始搜索才下。
  //     验三条路径：进省网格不下景点表 → 进城市网格也不下 → 点进城市才下并出景点卡；
  //     另验停在省网格直接搜索也会自动把景点表拉下来出结果。
  await cdp.eval('localStorage.clear(); sessionStorage.clear();');
  await cdp.navigate(BASE.replace(/\/$/, '') + '/?e2e=' + Date.now());
  const gate21 = await waitFor(() => cdp.eval(
    "!document.getElementById('gate').hidden && document.getElementById('home').hidden"), 8000);
  // 上一页还在飞的异步 renderNav 可能晚于上面的 clear 才把 nr_last_nav 写回
  // （它带市名时 tryEnter 会当成「回到景点层」直接预取 9 个 js/data）；
  // 新文档加载完再清一次，保证真是无历史的新访客。
  await cdp.eval('localStorage.clear(); sessionStorage.clear();');
  await cdp.eval(`document.getElementById('gate-name').focus();
    document.getElementById('gate-name').value = '测试员';
    document.getElementById('gate-enter').click();`);
  const provStageRaw21 = await waitFor(async () => {
    const raw = await cdp.eval(`(() => {
      const h = document.getElementById('home');
      if (!h || h.hidden) return '';
      const cards = document.querySelectorAll('#spot-grid .spot-card');
      if (cards.length !== 34) return '';
      const rs = performance.getEntriesByType('resource');
      return JSON.stringify({
        cards: cards.length,
        dataReq: rs.filter(r => /\\/js\\/data\\/[a-z]+\\.js/.test(r.name)).length,
        idxReq: rs.filter(r => /\\/js\\/spot-index\\.js/.test(r.name)).length,
      });
    })()`);
    return raw || null;
  }, 12000);
  const ps21 = provStageRaw21 ? JSON.parse(provStageRaw21) : null;
  check('新访客进站到省网格：只下省/市目录，不下 9 个 js/data',
    !!gate21 && !!ps21 && ps21.cards === 34 && ps21.idxReq >= 1 && ps21.dataReq === 0,
    ps21 ? `省卡=${ps21.cards} 目录=${ps21.idxReq} 景点表=${ps21.dataReq}` : '未进站或省卡不足 34');

  // 下钻到省（城市网格）：仍然只用目录（每市景点数来自目录）
  await cdp.eval(`(() => {
    const c = [...document.querySelectorAll('#spot-grid .spot-card')]
      .find(x => ((x.querySelector('h3') || {}).textContent || '') === '江苏');
    if (c) c.click();
  })()`);
  const cityStageRaw21 = await waitFor(async () => {
    const raw = await cdp.eval(`(() => {
      const names = [...document.querySelectorAll('#spot-grid .spot-card h3')].map(x => x.textContent);
      if (!names.includes('南京')) return '';
      const rs = performance.getEntriesByType('resource');
      const nanjing = [...document.querySelectorAll('#spot-grid .spot-card')]
        .find(x => ((x.querySelector('h3') || {}).textContent || '') === '南京');
      const meta = nanjing ? (nanjing.querySelector('.spot-meta b') || {}).textContent : '';
      return JSON.stringify({
        n: names.length,
        meta,
        dataReq: rs.filter(r => /\\/js\\/data\\/[a-z]+\\.js/.test(r.name)).length,
      });
    })()`);
    return raw || null;
  }, 10000);
  const cs21 = cityStageRaw21 ? JSON.parse(cityStageRaw21) : null;
  check('进到城市网格仍不下景点表（每市景点数由目录提供）',
    !!cs21 && cs21.n > 0 && /^\d+$/.test(cs21.meta || '') && cs21.dataReq === 0,
    cs21 ? `城市卡=${cs21.n} 南京景点数=${cs21.meta} 景点表请求=${cs21.dataReq}` : '未进入城市网格');

  // 点进南京（景点网格）：这一步才该下完整景点表，并正常渲染景点卡片
  await cdp.eval(`(() => {
    const c = [...document.querySelectorAll('#spot-grid .spot-card')]
      .find(x => ((x.querySelector('h3') || {}).textContent || '') === '南京');
    if (c) c.click();
  })()`);
  const spotStageRaw21 = await waitFor(async () => {
    const raw = await cdp.eval(`(() => {
      const cards = [...document.querySelectorAll('#spot-grid .spot-card')];
      const names = cards.map(c => ((c.querySelector('h3') || {}).textContent || ''));
      if (!names.includes('中山陵')) return '';
      const rs = performance.getEntriesByType('resource');
      const data = new Set(rs.filter(r => /\\/js\\/data\\/[a-z]+\\.js/.test(r.name))
        .map(r => r.name.split('/').pop()));
      return JSON.stringify({
        n: cards.length, data: data.size,
        first: names[0] || '',
        desc: ((cards[0].querySelector('p') || {}).textContent || '').length,
      });
    })()`);
    return raw || null;
  }, 15000);
  const ss21 = spotStageRaw21 ? JSON.parse(spotStageRaw21) : null;
  check('点进城市才加载完整景点表（9 个 js/data），景点卡片正常渲染',
    !!ss21 && ss21.data === 9 && ss21.n > 0 && ss21.desc > 0,
    ss21 ? `景点卡=${ss21.n} 首卡=${ss21.first} 景点表=${ss21.data} 份 首卡文案=${ss21.desc} 字`
      : '未渲染出南京景点卡片（中山陵）');

  // 停在省网格直接搜索：名称命中要景点表，搜索自己把它拉下来并出结果
  await cdp.eval('localStorage.clear(); sessionStorage.clear();');
  await cdp.navigate(BASE.replace(/\/$/, '') + '/?e2e=' + Date.now());
  await waitFor(() => cdp.eval(
    "!document.getElementById('gate').hidden && document.getElementById('home').hidden"), 8000);
  // 同上：新文档里再清一次，避免上一页迟到的 renderNav 把 nr_last_nav 写回来
  // （否则 tryEnter 会把这次进站当成回景点层，提前把 9 个 js/data 拉下来）。
  await cdp.eval('localStorage.clear(); sessionStorage.clear();');
  await cdp.eval(`document.getElementById('gate-name').value = '测试员';
    document.getElementById('gate-enter').click();`);
  await waitFor(() => cdp.eval(
    "document.querySelectorAll('#spot-grid .spot-card').length === 34"), 12000);
  const preSearch = JSON.parse(await cdp.eval(`(() => {
    const rs = performance.getEntriesByType('resource');
    return JSON.stringify({
      dataReq: rs.filter(r => /\\/js\\/data\\/[a-z]+\\.js/.test(r.name)).length,
    });
  })()`));
  // 不聚焦输入框（不走 focus 预取），直接点搜索按钮，验证 doSearch 自己会等景点表
  await cdp.eval(`(() => {
    const i = document.getElementById('search-input');
    i.value = '故宫';
    document.getElementById('search-btn').click();
  })()`);
  const searchStageRaw21 = await waitFor(async () => {
    const raw = await cdp.eval(`(() => {
      const items = [...document.querySelectorAll('#search-results.show .sr-item')];
      if (!items.length) return '';
      const rs = performance.getEntriesByType('resource');
      const data = new Set(rs.filter(r => /\\/js\\/data\\/[a-z]+\\.js/.test(r.name))
        .map(r => r.name.split('/').pop()));
      return JSON.stringify({
        n: items.length,
        hasPalace: items.some(x => /故宫/.test(x.textContent || '')),
        data: data.size,
      });
    })()`);
    return raw || null;
  }, 12000);
  const qs21 = searchStageRaw21 ? JSON.parse(searchStageRaw21) : null;
  check('停在省网格直接搜索：自动加载景点表并用名称命中出结果',
    !!qs21 && qs21.n > 0 && qs21.hasPalace && qs21.data === 9 && preSearch.dataReq === 0,
    qs21 ? `搜前景点表=${preSearch.dataReq}，搜后=${qs21.data} 份，结果 ${qs21.n} 条（含故宫=${qs21.hasPalace}）`
      : '搜索未出结果');

  // 21b) 慢网下点进城市（要现下 9 个 js/data，183KB raw）：卡片立刻进加载态并播报、
  //      连点两座城以最后一次为准、整批失败后加载态清干净且可重试。
  await cdp.eval('localStorage.clear(); sessionStorage.clear();');
  await cdp.navigate(BASE.replace(/\/$/, '') + '/?e2e=' + Date.now());
  await waitFor(() => cdp.eval(
    "!document.getElementById('gate').hidden && document.getElementById('home').hidden"), 8000);
  await cdp.eval('localStorage.clear(); sessionStorage.clear();');
  await cdp.eval(`document.getElementById('gate-name').value = '测试员';
    document.getElementById('gate-enter').click();`);
  await waitFor(() => cdp.eval(
    "document.querySelectorAll('#spot-grid .spot-card').length === 34"), 12000);
  await cdp.eval(`(() => {
    const c = [...document.querySelectorAll('#spot-grid .spot-card')]
      .find(x => ((x.querySelector('h3') || {}).textContent || '') === '江苏');
    if (c) c.click();
  })()`);
  const cityGrid21b = await waitFor(() => cdp.eval(
    "[...document.querySelectorAll('#spot-grid .spot-card h3')].some(x => x.textContent === '南京')"), 8000);
  dataHeld.length = 0;
  dataHold = true;
  await cdp.eval(`(() => {
    const c = [...document.querySelectorAll('#spot-grid .spot-card')]
      .find(x => ((x.querySelector('h3') || {}).textContent || '') === '南京');
    if (c) c.click();
  })()`);
  const busyRaw21b = await waitFor(async () => {
    const raw = await cdp.eval(`(() => {
      const card = [...document.querySelectorAll('#spot-grid .spot-card')]
        .find(x => x.dataset.navKey === 'c:南京');
      if (!card) return '';
      const o = {
        loading: card.classList.contains('is-loading'),
        busy: card.getAttribute('aria-busy'),
        enter: ((card.querySelector('.spot-enter') || {}).textContent || ''),
        status: (document.getElementById('nav-status') || {}).textContent || '',
        cards: document.querySelectorAll('#spot-grid .spot-card').length,
      };
      return (o.loading && /南京/.test(o.status)) ? JSON.stringify(o) : '';
    })()`);
    return raw || null;
  }, 8000);
  const busy21b = busyRaw21b ? JSON.parse(busyRaw21b) : null;
  check('慢网下点进城市立即给出加载态（卡片 aria-busy + 加载中 + 读屏播报）',
    !!cityGrid21b && !!busy21b && busy21b.busy === 'true' && busy21b.enter === '加载中…'
      && /正在加载「南京」的景点/.test(busy21b.status) && busy21b.cards === 13,
    busy21b ? `busy=${busy21b.busy} 按钮=${busy21b.enter} 播报=${busy21b.status}` : '点击后没有进入加载态');

  // 加载还没完成就改点苏州：加载态要挪到苏州那张卡上，最终打开的也得是苏州
  await cdp.eval(`(() => {
    const c = [...document.querySelectorAll('#spot-grid .spot-card')]
      .find(x => ((x.querySelector('h3') || {}).textContent || '') === '苏州');
    if (c) c.click();
  })()`);
  const switched21b = JSON.parse(await cdp.eval(`(() => {
    const find = n => [...document.querySelectorAll('#spot-grid .spot-card')]
      .find(x => x.dataset.navKey === 'c:' + n);
    const nj = find('南京'), sz = find('苏州');
    return JSON.stringify({
      njLoading: nj ? nj.classList.contains('is-loading') : null,
      njBusy: nj ? nj.getAttribute('aria-busy') : null,
      njEnter: nj ? ((nj.querySelector('.spot-enter') || {}).textContent || '') : '',
      szLoading: sz ? sz.classList.contains('is-loading') : null,
      szBusy: sz ? sz.getAttribute('aria-busy') : null,
      status: (document.getElementById('nav-status') || {}).textContent || '',
    });
  })()`));
  check('加载中改点另一城：加载态随最后一次点击走，不两张卡同时转圈',
    switched21b.njLoading === false && switched21b.njBusy === null
      && switched21b.njEnter === '查看 →' && switched21b.szLoading === true
      && switched21b.szBusy === 'true' && /正在加载「苏州」的景点/.test(switched21b.status),
    `南京 loading=${switched21b.njLoading} 苏州 loading=${switched21b.szLoading} 播报=${switched21b.status}`);

  // 放行被扣住的 9 个 js/data：最终应打开最后一次点的苏州（以前是第一次点的南京）
  dataHold = false;
  for (const rid of dataHeld) await cdp.send('Fetch.continueRequest', { requestId: rid }).catch(() => {});
  const lastWinRaw21b = await waitFor(async () => {
    const raw = await cdp.eval(`(() => {
      const names = [...document.querySelectorAll('#spot-grid .spot-card h3')].map(x => x.textContent);
      if (!names.includes('拙政园')) return '';
      return JSON.stringify({
        names: names.slice(0, 4),
        crumb: (document.getElementById('breadcrumb') || {}).textContent || '',
        status: (document.getElementById('nav-status') || {}).textContent || '',
        loading: document.querySelectorAll('#spot-grid .spot-card.is-loading').length,
      });
    })()`);
    return raw || null;
  }, 15000);
  const lw21b = lastWinRaw21b ? JSON.parse(lastWinRaw21b) : null;
  check('加载完打开的是最后一次点的苏州（连点不再吞掉后一次）',
    !!lw21b && /江苏 › 苏州/.test(lw21b.crumb) && lw21b.names[0] === '拙政园'
      && lw21b.loading === 0 && /江苏 苏州 · 共 12 处景点/.test(lw21b.status),
    lw21b ? `首卡=${lw21b.names[0]} 面包屑=${lw21b.crumb} 残留加载态=${lw21b.loading}` : '未打开苏州景点列表');

  // 21c) 景点表整批失败：加载态要清干净、播报复位、toast 报错，网络恢复后再点能成功
  await cdp.eval('localStorage.clear(); sessionStorage.clear();');
  await cdp.navigate(BASE.replace(/\/$/, '') + '/?e2e=' + Date.now());
  await waitFor(() => cdp.eval(
    "!document.getElementById('gate').hidden && document.getElementById('home').hidden"), 8000);
  await cdp.eval('localStorage.clear(); sessionStorage.clear();');
  await cdp.eval(`document.getElementById('gate-name').value = '测试员';
    document.getElementById('gate-enter').click();`);
  await waitFor(() => cdp.eval(
    "document.querySelectorAll('#spot-grid .spot-card').length === 34"), 12000);
  await cdp.eval(`(() => {
    const c = [...document.querySelectorAll('#spot-grid .spot-card')]
      .find(x => ((x.querySelector('h3') || {}).textContent || '') === '江苏');
    if (c) c.click();
  })()`);
  await waitFor(() => cdp.eval(
    "[...document.querySelectorAll('#spot-grid .spot-card h3')].some(x => x.textContent === '南京')"), 8000);
  dataFail = true;
  dataFailHits = 0;
  await cdp.eval(`(() => {
    const c = [...document.querySelectorAll('#spot-grid .spot-card')]
      .find(x => ((x.querySelector('h3') || {}).textContent || '') === '南京');
    if (c) c.click();
  })()`);
  const failRaw21c = await waitFor(async () => {
    const raw = await cdp.eval(`(() => {
      const card = [...document.querySelectorAll('#spot-grid .spot-card')]
        .find(x => x.dataset.navKey === 'c:南京');
      const toast = document.getElementById('toast');
      if (!card || !toast || toast.hidden || !/景点数据没加载下来/.test(toast.textContent || '')) return '';
      return JSON.stringify({
        loading: document.querySelectorAll('#spot-grid .spot-card.is-loading').length,
        busy: card.getAttribute('aria-busy'),
        enter: ((card.querySelector('.spot-enter') || {}).textContent || ''),
        status: (document.getElementById('nav-status') || {}).textContent || '',
        cards: document.querySelectorAll('#spot-grid .spot-card').length,
      });
    })()`);
    return raw || null;
  }, 12000);
  const fr21c = failRaw21c ? JSON.parse(failRaw21c) : null;
  check('景点表加载失败：加载态清干净、播报复位并提示重试',
    !!fr21c && fr21c.loading === 0 && fr21c.busy === null && fr21c.enter === '查看 →'
      && /江苏 · 共 13 个城市/.test(fr21c.status) && fr21c.cards === 13 && dataFailHits > 0,
    fr21c ? `残留加载态=${fr21c.loading} 播报=${fr21c.status} 掐断=${dataFailHits}` : '失败后未出现提示或加载态未清');

  dataFail = false;
  await cdp.eval(`(() => {
    const c = [...document.querySelectorAll('#spot-grid .spot-card')]
      .find(x => ((x.querySelector('h3') || {}).textContent || '') === '南京');
    if (c) c.click();
  })()`);
  const retryRaw21c = await waitFor(async () => {
    const raw = await cdp.eval(`(() => {
      const names = [...document.querySelectorAll('#spot-grid .spot-card h3')].map(x => x.textContent);
      if (!names.includes('中山陵')) return '';
      return JSON.stringify({
        names: names.slice(0, 3),
        crumb: (document.getElementById('breadcrumb') || {}).textContent || '',
        loading: document.querySelectorAll('#spot-grid .spot-card.is-loading').length,
      });
    })()`);
    return raw || null;
  }, 15000);
  const rt21c = retryRaw21c ? JSON.parse(retryRaw21c) : null;
  check('景点表失败后网络恢复再点：重新拉取并正常打开该市景点',
    !!rt21c && /江苏 › 南京/.test(rt21c.crumb) && rt21c.names[0] === '中山陵' && rt21c.loading === 0,
    rt21c ? `首卡=${rt21c.names[0]} 面包屑=${rt21c.crumb} 残留加载态=${rt21c.loading}` : '重试后仍未打开南京景点列表');

  console.log('\n通过 ' + results.filter(r => r.ok).length + '/' + results.length);
  const failed = results.filter(r => !r.ok);
  if (failed.length) {
    console.log('失败项：' + failed.map(f => f.name).join('、'));
    process.exitCode = 1;
  }
  process.exit(0);
})().catch(e => { console.error('测试异常:', e.message); process.exit(2); });
