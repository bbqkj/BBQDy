// ==UserScript==
// @name         抖音作品 → 本地库（一键归档）
// @namespace    local.dylib
// @version      3.20
// @description  原生 douyin.com 页面上的可拖动**悬浮球**：鼠标悬浮即向四方向展开 —— 上「🏠 本地主页」、下「⬇ 存入本地库」、左「🔍 识别画面」、右「＋ 加入追更」。点球可钉住展开状态（刷新记住），拖球移动整组。长按下方向「存入本地库」= 投给：列出这台机器上另外开着的作者主页（抖音或本地库里开着的作者页），点一个直接归到它名下（不按原作品作者建档）；底下「更多作者」可搜库里全部作者；图文归档前挑素材时，夹在图文里的视频素材可以悬停/放大播放预览。推荐页（/?recommend=1）和 /user/self 喜欢列表也支持：从页面播放器对象（window.player 的 awemeInfo）或卡片 React props 取当前在播作品与作者 sec_uid，零线上请求；实在拿不到才让本地服务按作品 id 请求一次抖音详情。**直播**（推荐流里的直播卡 / live.douyin.com 直播间）没有作品可下：下方向胶囊变成「⏺ 录制直播」，点开弹出录制面板，开始/停止录制，停止后自动把录好的视频归档进本地库（主播名下）。脚本本身不下载任何文件。
// @author       local
// @match        https://www.douyin.com/*
// @match        https://live.douyin.com/*
// @grant        GM_xmlhttpRequest
// @grant        GM_registerMenuCommand
// @grant        unsafeWindow
// @connect      127.0.0.1
// @connect      localhost
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  /* 本地服务地址：默认 8765。换端口/地址：油猴菜单「设置服务地址」，
     或控制台执行 localStorage.setItem('dylib_api', 'http://127.0.0.1:8765') 后刷新 */
  const API = (function () {
    try {
      const v = localStorage.getItem('dylib_api');
      if (v && /^https?:\/\//.test(v)) return v.replace(/\/$/, '');
    } catch (e) {}
    return 'http://127.0.0.1:8765';
  })();

  /* ---------- 工具 ---------- */
  const escHtml = (s) => String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
  function api(path, opt) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest(Object.assign({
        method: 'GET',
        url: API + path,
        timeout: 15000,
        responseType: 'json',
        onload: (r) => {
          let d = r.response;
          try { if (!d && r.responseText) d = JSON.parse(r.responseText); } catch (e) {}
          resolve(d || {});
        },
        onerror: () => reject(new Error('连不上本地服务（' + API + '），确认服务已启动')),
        ontimeout: () => reject(new Error('本地服务超时')),
      }, opt || {}));
    });
  }

  /* ---------- 主页签名「更多」悬浮层可点 + 可正常关闭（v3.9，2026-12-26） ----------
     抖音作者页的签名浮层：包住 签名+「更多」 的容器（position:relative、高 20px）用
     React onMouseEnter/onMouseLeave 控制；浮层 <p> 是它的 absolute 子元素 top:23px，
     比容器底边低 3px。鼠标从「更多」移去浮层要穿过这 3px 空白，正好离开容器触发
     onMouseLeave → 浮层立刻卸载，里面的 @链接 点不到（快速一甩跳过空白才偶尔成功）。
     修复历史：
     v3.5/v3.6 给容器垫 padding-bottom 6 + margin-bottom -6 补缝；但容器触发区被垫高后
       向下盖进浮层顶 3px —— 指针「从文字下方往上移」时先进入扩展区弹出浮层（浮层正好
       盖住指针），再上移 1px 就离开浮层触发它自己的 onMouseLeave → 闪一下就消失（v3.7）。
     v3.7 不再改容器任何样式，只在 document 捕获阶段拦 mouseout（纯行为层，节点被重渲染
       换掉也不受影响）。但拦的面太宽：从浮层底/左/右慢速滑出的 mouseout 也被吞 → React
       收不到 leave，浮层永远不消失（v3.8）。
     v3.8 收窄成只拦跨缝两种 + 250ms 兜底隐藏。2026-12-26 实测仍有三个问题：
       ① 250ms 兜底把「指针还在 3px 缝里慢速往浮层走」也当成甩出去 → 到点直接 display:none
          （1px 步进向下穿缝必死）；② 跨缝那下 mouseout 的 target 有时不是容器内节点，
          而是容器祖先（整个 user-info 块，底边正好压着缝）→ 从 target 往上找会认到外层
          relative 容器、找不到浮层，没拦住，React 照常关掉浮层；③ 从浮层顶向上穿回容器时
          先被「fromTip → 非容器一律放行」提前 return，配好的向上跨缝判断永远走不到。
     v3.9 三处一起修：
       · 定位改成从「更多」span 反推：最近的 relative/absolute 且带 absolute 浮层子块的
         祖先 = 容器；不管 mouseout target 是容器内节点还是容器祖先都能认到同一对；
       · 只按几何判跨缝：横向在浮层范围内，纵向在「容器底 ~ 浮层顶」缝带（向下穿）或
         「浮层顶 ±3px」（向上穿）才吞掉；浮层出底/左/右/上、容器出左/右/上都放行；
       · 兜底改按「容器 ∪ 缝带 ∪ 浮层」矩形区域判断：指针在区域内（含缝里慢速走）绝不隐藏，
         真正离开区域才隐藏（mousemove 立即隐藏 + 250ms 定时只兜「停在区域外没再动」）；
         被隐藏的节点在指针回到容器/浮层时自动摘掉 hidden 标记（React 重开复用同一节点）。
     类名是编译混淆的，所以全靠「更多」文本与几何定位，不写 class。 */
  (function fixSignatureTipBridge() {
    const MORE = '更多';
    const isMore = (s) => !!s && s.nodeType === 1 && s.tagName === 'SPAN'
      && !s.children.length && (s.textContent || '').trim() === MORE;
    // 浮层 = 容器下绝对定位、有内容有尺寸的子块（「更多」按钮层是 static，不会误认）
    function tipOf(holder) {
      for (const c of holder.children) {
        if (c.tagName !== 'P' && c.tagName !== 'DIV') continue;
        try { if (getComputedStyle(c).position !== 'absolute') continue; } catch (e) { continue; }
        if ((c.textContent || '').trim().length < 8) continue;
        const r = c.getBoundingClientRect();
        if (r.width < 60 || r.height < 10) continue;
        return c;
      }
      return null;
    }
    // 从「更多」span 往上找：最近的 relative/absolute 且带浮层子块的祖先 = 容器
    function pairOfSpan(sp) {
      for (let p = sp.parentElement; p && p !== document.body; p = p.parentElement) {
        try {
          const pos = getComputedStyle(p).position;
          if (pos !== 'relative' && pos !== 'absolute') continue;
        } catch (e) { continue; }
        const tip = tipOf(p);
        if (tip) return { holder: p, tip };
      }
      return null;
    }
    // mouseout target 可能是容器内节点，也可能是容器祖先（整个 user-info 块）：
    // 统一在 user-info 里找「更多」span 反推容器/浮层，再确认事件目标和这块有包含关系
    function pairOf(t) {
      let scope = null;
      try { scope = t.closest('[data-e2e="user-info"]'); } catch (e) {}
      if (!scope) return null;
      const spans = [];
      try {
        if (isMore(t)) spans.push(t);
        for (const s of scope.querySelectorAll('span')) { if (isMore(s) && s !== t) spans.push(s); }
      } catch (e) { return null; }
      for (const sp of spans) {
        const pair = pairOfSpan(sp);
        if (!pair) continue;
        try {
          if (pair.holder.contains(t) || t.contains(pair.holder)
              || pair.tip.contains(t) || t.contains(pair.tip)) return pair;
        } catch (e) {}
      }
      return null;
    }
    function rects(pair) {
      try { return { hr: pair.holder.getBoundingClientRect(), tr: pair.tip.getBoundingClientRect() }; }
      catch (e) { return null; }
    }
    // 「容器 ∪ 缝带 ∪ 浮层」区域：指针在区域里（含正慢速穿过 3px 缝）不该被兜底隐藏
    function inZone(pair, x, y) {
      const g = rects(pair);
      if (!g || !g.hr.width || !g.tr.width) return false;
      const hr = g.hr, tr = g.tr, pad = 3;
      if (x >= hr.left - pad && x <= hr.right + pad && y >= hr.top - pad && y <= hr.bottom + pad) return true;
      if (x >= tr.left - pad && x <= tr.right + pad && y >= tr.top - pad && y <= tr.bottom + pad) return true;
      const gx1 = Math.max(hr.left, tr.left) - 1, gx2 = Math.min(hr.right, tr.right) + 1;
      return x >= gx1 && x <= gx2 && y >= hr.bottom - pad && y <= tr.top + pad;
    }
    function inArea(pair, el) {
      try {
        return !!el && el.nodeType === 1
          && (pair.holder === el || pair.holder.contains(el) || pair.tip === el || pair.tip.contains(el));
      } catch (e) { return false; }
    }
    function hideTip(tip) { try { tip.setAttribute('data-dylib-tip-hide', '1'); } catch (e) {} }
    function showTip(tip) { try { if (tip.hasAttribute('data-dylib-tip-hide')) tip.removeAttribute('data-dylib-tip-hide'); } catch (e) {} }
    (function injectHideCss() {
      if (document.getElementById('dylib-tip-hide-css')) return;
      try {
        const st = document.createElement('style');
        st.id = 'dylib-tip-hide-css';
        st.textContent = '[data-dylib-tip-hide]{display:none!important}';
        (document.head || document.documentElement).appendChild(st);
      } catch (e) {}
    })();

    let pen = null;          // 最近一次拦截的 { holder, tip, timer }
    let hiddenPen = null;    // 被兜底隐藏过的 { holder, tip }：指针回来时摘掉 hidden 标记
    let lx = -1, ly = -1;    // 最近指针坐标
    function arm(holder, tip, x, y) {
      lx = x; ly = y;
      if (pen && pen.timer) { try { clearTimeout(pen.timer); } catch (e) {} }
      const p = { holder, tip, timer: 0 };
      pen = p;
      p.timer = setTimeout(() => {
        p.timer = 0;
        if (pen !== p) return;
        if (inZone(p, lx, ly)) return;       // 还在缝/区域里慢慢走：不隐藏，交给 mousemove 判
        hideTip(p.tip);
        hiddenPen = { holder: p.holder, tip: p.tip };
        pen = null;
      }, 250);
    }
    function clearTimer(p) {
      if (p && p.timer) { try { clearTimeout(p.timer); } catch (e) {} p.timer = 0; }
    }
    function cancelAndShow(p) {
      if (!p) return;
      clearTimer(p);
      showTip(p.tip);
      if (pen === p) pen = null;
    }
    function revives(el) {
      if (hiddenPen && inArea(hiddenPen, el)) {
        showTip(hiddenPen.tip);
        hiddenPen = null;
      }
    }
    document.addEventListener('mousemove', (e) => {
      lx = e.clientX; ly = e.clientY;
      revives(e.target);
      if (!pen) return;
      if (inArea(pen, e.target)) { cancelAndShow(pen); return; }
      if (!inZone(pen, lx, ly)) {            // 真正离开（甩到远处/浮层下方）→ 被吞的 leave 兜底隐藏
        clearTimer(pen);
        hideTip(pen.tip);
        hiddenPen = { holder: pen.holder, tip: pen.tip };
        pen = null;
      }
    }, true);
    document.addEventListener('mouseover', (e) => {
      revives(e.target);
      if (pen && inArea(pen, e.target)) cancelAndShow(pen);
    }, true);

    // 只拦跨缝的那一下 mouseout：① 容器底边向下穿缝（进浮层）、② 浮层顶向上穿回容器；
    // 从浮层移出到页面（底/左/右/上）、容器内移动、浮层内移动一律放行，React 正常关/保持
    document.addEventListener('mouseout', (e) => {
      const t = e.target;
      if (!t || t.nodeType !== 1 || !t.closest) return;
      if (!t.closest('[data-e2e="user-info"]')) return;
      const pair = pairOf(t);
      if (!pair) return;                                 // 浮层没开，不需要兜底
      const holder = pair.holder, tip = pair.tip;
      const rel = e.relatedTarget;
      const relEl = rel && rel.nodeType === 1 ? rel : null;
      if (relEl && (relEl === tip || tip.contains(relEl))) return;  // 进入/留在浮层内 → 放行
      const fromTip = t === tip || tip.contains(t);
      const toHolder = !!relEl && (relEl === holder || holder.contains(relEl));
      if (fromTip && toHolder) return;                   // 浮层直接移回容器 → 内部移动
      if (!fromTip && toHolder) return;                  // 容器内部移动 → 放行
      const g = rects(pair);
      if (!g || !g.hr.width || !g.tr.width || !g.hr.height || !g.tr.height) return;
      const hr = g.hr, tr = g.tr, x = e.clientX, y = e.clientY;
      if (x < tr.left - 1 || x > tr.right + 1) return;
      // 向下穿缝：容器底边 ~ 浮层顶；向上穿回容器：浮层顶 ±3px。其余方向（左右/上方/下方）都放行
      const dnCross = !fromTip && y >= hr.bottom - 2 && y <= tr.top + 2;
      const upCross = fromTip && y >= tr.top - 3 && y <= tr.top + 3;
      if (!dnCross && !upCross) return;
      e.stopImmediatePropagation();
      arm(holder, tip, x, y);
    }, true);
  })();

  /* ---------- 抖音页面自己的播放器对象（v2.9，主路径） ----------
     抖音把「当前正在播的那条作品的完整 media」挂在播放器对象上：
       新版 React 播放器：player._config._config.pluginsConfig.<插件>.awemeInfo
       老版 xgplayer  ：player.config.awemeInfo（或 player.controls.playerConfig.awemeInfo）
     awemeInfo 里带 `awemeId` 和 `authorInfo.secUid` —— 推荐页（`/?recommend=1`）、
     `/user/self` 的喜欢列表这种「地址栏没有作品 id、满屏都是别人的作品」的页面，
     这里的 secUid 就是**当前在播那一条**的作者，精确且零请求，不用扫 DOM 猜。

     做法参考了开源脚本 douyin-dl-user-js（zhzluke96）的 PlayerAdapter：同样是
     读 `window.player` / `unsafeWindow.player` 的两个版本分支。抖音改版可能失效，
     所以全程 try/catch，后面还有 DOM 面板、线上详情两层兜底。 */
  const NEW_PLAYER_PLUGINS = ['WatchLaterPlugin', 'DanmakuPlugin', 'PlayClaritySettingPlugin', 'Pip'];

  function dyWindow() {
    try { if (typeof unsafeWindow !== 'undefined' && unsafeWindow) return unsafeWindow; } catch (e) {}
    return window;
  }
  function getDyPlayer() {
    try {
      const w = dyWindow();
      return (w && w.player) || null;
    } catch (e) { return null; }
  }
  function hasMediaShape(m) {
    if (!m || typeof m !== 'object') return false;
    try {
      const id = m.awemeId;
      if (typeof id !== 'string' && typeof id !== 'number') return false;
      return !!m.video || Array.isArray(m.images);
    } catch (e) { return false; }
  }
  /* 播放器内部大量 Proxy：读某个字段就抛异常是常态。所以**每个分支各包一层**，
     不能一个 try 罩全段 —— 否则 `_config` 抛了就再也走不到老版 `config` 分支。 */
  function safeGet(fn) {
    try { return fn(); } catch (e) { return null; }
  }
  function readPlayerMedia(p) {
    if (!p) return null;
    const pc = safeGet(() => p._config && p._config._config && p._config._config.pluginsConfig);
    if (pc && typeof pc === 'object') {
      for (const k of NEW_PLAYER_PLUGINS) {
        const ai = safeGet(() => pc[k] && pc[k].awemeInfo);
        if (hasMediaShape(ai)) return ai;
      }
    }
    const a1 = safeGet(() => p.config && p.config.awemeInfo);
    if (hasMediaShape(a1)) return a1;
    const a2 = safeGet(() => p.controls && p.controls.playerConfig && p.controls.playerConfig.awemeInfo);
    if (hasMediaShape(a2)) return a2;
    return null;
  }
  /* 400ms 缓存：capsNow 每 300ms 问一次，播放器对象里全是 Proxy，别每帧读 */
  let pMediaAt = 0;
  let pMedia = null;
  let pMediaKey = '';
  function currentMedia() {
    const now = Date.now();
    // 400ms 缓存必须带「当前是哪条」的因子：推荐页滚动换条时 href 不变，
    // 只按时间缓存会把上一条的 awemeInfo 当成这一条（2026-12-05 图文误判）。
    let im = null;
    try { im = bigVisibleImage(); } catch (e) {}
    const key = location.href + '|' + photoKeyOf(im);
    if (now - pMediaAt < 400 && pMediaKey === key) return pMedia;
    pMediaAt = now;
    pMediaKey = key;
    pMedia = readPlayerMedia(getDyPlayer());
    // 播放器对象拿不到（抖音换实现）→ 退回「当前这条卡片」的 React props。
    // 只在真有画面加载时才走，主页网格/搜索页不开播放器时不白扫。
    // 图文作品没有可用 video，靠 `hasLoadedPhoto()`（视口里的大图）放行。
    if (!pMedia && (hasLoadedVideo() || hasLoadedPhoto())) pMedia = playingCardMedia();
    return pMedia;
  }

  /* ---------- 信息流卡片的 React props（v2.9，第二来源） ----------
     抖音把每条作品的完整数据挂在卡片 DOM 的 React fiber 上：
       元素上 `__reactFiber$xxx` → fiber.memoizedProps.awemeInfo / itemInfo
     （做法同开源脚本 douyin-dl-user-js 的 ProfileDataService.findReactFiber）。
     从**正在播的那个 <video>** 往上找，取到的是这条作品的 media，不会串到邻居卡片。
     播放器对象失效时这是最靠得住的退路；再往下还有作者面板、线上详情两层兜底。 */
  function fiberMediaOf(el) {
    let cur = el;
    for (let d = 0; d < 40 && cur; d++, cur = cur.parentElement) {
      let fiber = null;
      try {
        for (const k in cur) {
          if (k.indexOf('__reactFiber$') === 0) { fiber = cur[k]; break; }
        }
      } catch (e) {}
      if (!fiber) continue;
      let node = fiber;
      for (let i = 0; i < 30 && node; i++, node = node.return) {
        const p = node.memoizedProps;
        if (!p || typeof p !== 'object') continue;
        let cand = p.awemeInfo || null;
        if (!cand && p.itemInfo) {
          cand = p.itemInfo.awemeInfo || (p.itemInfo.awemeId ? p.itemInfo : null);
        }
        if (hasMediaShape(cand)) return cand;
      }
      return null;                    // 这个元素的 fiber 链上没有作品数据，不再往上瞎找
    }
    return null;
  }
  function playingCardMedia() {
    // 2026-12-05：推荐页图文混排时，**先认视口中央那张大图**。
    // 原来先扫 video，图文自己没有 video，却会把上下相邻、已预加载的视频当成当前卡
    // （visibleVideo 原来还有 list[0] 兜底，连面积都不看）→ fiber 取到路人和 his 作品。
    const im = bigVisibleImage();
    if (im && photoFeedLikely()) {
      const m = fiberMediaOf(im);
      if (m) return m;
    }
    const v = visibleVideo();
    if (v) {
      const m = fiberMediaOf(v);
      if (m) return m;
    }
    if (im) return fiberMediaOf(im);
    return null;
  }

  /* 页面上真有一条加载好的视频在（视频宽高 > 0）。主页网格没开播放器时用来排除误判 */
  function hasLoadedVideo() {
    try {
      for (const v of document.querySelectorAll('video')) {
        if (v.videoWidth > 0 && v.videoHeight > 0) return true;
      }
    } catch (e) {}
    return false;
  }
  /* 图文作品在播（2026-11-27 用户反馈「图文没判定出主页」）：
     图文作品没有可用的 `<video>`（videoWidth 恒为 0），`hasLoadedVideo()` 永远 false，
     `awemeId()` 最后一道门就把整条路挡死了 —— 推荐页/喜欢列表里的图文既取不到作品 id、
     也判不出作者，主页方向一直不亮。

     🔴 两道门都必须过，少一道就会把主页网格误判成「有作品在放」：
       ① **页面像信息流**（`photoFeedLikely`）：推荐页 `/`、`/discover`，或任何带
          `?modal_id=` 的页面（点开作品，含喜欢列表/搜索里点开的图文）。
          作者主页 `/user/<sec>`、`/user/self`、`/search` 这类**没点开作品时是网格**，
          直接判 false —— 网格里本来就不该点亮，也别白扫。
       ② **视口里有大图**：面积 ≥ 视口 30% 或高度 ≥ 视口 70%。
          阈值高于网格封面（单卡约 10~25%），横向图靠高度那条也能过。
     `bigVisibleImage()` 加了 500ms 缓存：capsNow 300ms 一轮，全页扫 img 太勤会被 layout 拖慢。 */
  function photoFeedLikely() {
    const q = location.search || '';
    if (/[?&]modal_id=\d{10,25}/.test(q)) return true;   // 任何页面点开了一条作品
    const p = location.pathname;
    // 只有推荐页 `/` 是「单条全屏」的信息流。`/discover` 是满屏推荐卡（网格），
    // `/user/<sec>`、`/user/self`、`/search` 没点开作品时也是网格 —— 一律不放行。
    return p === '/' || p === '';
  }
  let pPhotoAt = 0;
  let pPhotoEl = null;
  let pPhotoHref = '';
  let pPhotoKey = '';
  function computeBigVisibleImage() {
    const im = visibleImage();                 // 已有：视口内最大、≥260px、naturalWidth≥300
    if (!im) return null;
    const vw = innerWidth, vh = innerHeight;
    if (!vw || !vh) return null;
    const r = im.getBoundingClientRect();
    const w = Math.max(0, Math.min(r.right, vw) - Math.max(r.left, 0));
    const h = Math.max(0, Math.min(r.bottom, vh) - Math.max(r.top, 0));
    // 🔴 还必须盖住视口中心：推荐流上下相邻卡也会占满一侧，单看面积会选到邻图
    // （2026-12-05 图文误判作者）。当前卡/点开的 modal 图一定过中心。
    if (r.left > vw / 2 || r.right < vw / 2 || r.top > vh / 2 || r.bottom < vh / 2) return null;
    if (w * h >= vw * vh * 0.30 || h >= vh * 0.70) return im;
    return null;
  }
  function photoKeyOf(im) {
    if (!im) return '';
    let aid = '';
    try { aid = String((fiberMediaOf(im) || {}).awemeId || ''); } catch (e) {}
    return aid + '|' + String(im.currentSrc || im.src || '');
  }
  function bigVisibleImage() {
    const href = location.href;
    const now = Date.now();
    if (now - pPhotoAt < 500 && pPhotoHref === href && pPhotoEl && pPhotoEl.isConnected) {
      // 缓存里的图还在，但已经换成了另一条作品的图（虚拟列表复用 DOM）→ 不能用旧的
      if (photoKeyOf(pPhotoEl) === pPhotoKey) return pPhotoEl;
    }
    pPhotoAt = now;
    pPhotoHref = href;
    pPhotoEl = computeBigVisibleImage();
    pPhotoKey = photoKeyOf(pPhotoEl);
    return pPhotoEl;
  }
  function hasLoadedPhoto() {
    if (!photoFeedLikely()) return false;
    try { return !!bigVisibleImage(); } catch (e) { return false; }
  }
  function mediaAid() {
    const m = currentMedia();
    const id = m && m.awemeId;
    const s = id == null ? '' : String(id);
    return /^\d{10,25}$/.test(s) ? s : '';
  }
  function mediaSec() {
    const m = currentMedia();
    const a = m && m.authorInfo;
    if (!a) return '';
    const s = a.secUid || a.sec_uid || '';
    return validSec(s) ? s : '';
  }

  /* ---------- 线上抖音「点作者头像」弹出的官方作者面板（v2.9） ----------
     推荐页、`/user/self` 的喜欢列表里，整页都是别人的作品，`secUidFromDom()` 那条
     "全页取第一个 /user/ 链接" 根本不敢用（会把路人号当成本条作品的作者，认错人比
     不认更糟），所以只能退到「点一下再请求线上详情」。
     可抖音自己点开头像会弹一个作者面板 —— 那块区域**整块只属于一个作者**，在它里面
     读 `/user/<sec>` 是精确的。这里就把这个面板白嫖掉：纯 DOM 读、零线上请求。

     认面板不靠 class（抖音 class 全混淆），用三条结构特征：
       ① 祖先里**只有一个不同的 sec**（推荐流混多个作者 → 自动排除）
       ② 里面有作品链接 `/video|note|slides/<id>`（带作品网格，不是单张卡片）
       ③ 盒子有实际尺寸且落在视口内（排除隐藏常驻的副本）
     MutationObserver 只干「新节点里有没有作者链接」这一件廉价事，命中才置 dirty，
     真正扫描由 capsNow（300ms 一次）在有作品、没作者时触发，没面板的页面几乎零开销。

     ⚠️ 面板关掉就清掉这条 sec，不长期留着 —— 评论区点头像弹的也是同一种面板，
        留着旧号会把当前作品认成别人。要长期记住只能靠「点球时按 aid 查一次线上」。 */
  const PANEL_SEC_RE = /\/user\/([A-Za-z0-9_\-]{18,})/;
  const PANEL_VID_RE = /\/(?:video|note|slides)\/(\d{10,25})/;
  let panelSec = '';          // 最近一次从面板读到的 sec_uid（面板关了会被清空）
  let panelSecAt = 0;
  let panelVid = '';          // 这条 sec 属于哪条作品：换条立刻作废（2026-12-05）
  let panelDirty = true;      // 有 DOM 变动 → 允许重扫
  let panelAt = 0;            // 上次扫描时间（节流）
  let panelMO = null;

  function panelWatch() {
    if (panelMO || !document.body) return;
    panelMO = new MutationObserver((muts) => {
      if (panelDirty) return;                  // 已待扫，别重复劳动
      for (const mu of muts) {
        const nodes = mu.addedNodes.length ? mu.addedNodes : mu.removedNodes;
        for (const n of nodes) {
          if (n.nodeType !== 1) continue;
          const hit = (n.matches && n.matches('a[href*="/user/"]')) ||
                      (n.querySelector && n.querySelector('a[href*="/user/"]'));
          if (hit) { panelDirty = true; return; }
        }
      }
    });
    try { panelMO.observe(document.body, { childList: true, subtree: true }); } catch (e) {}
  }

  /* 单次扫描里按元素记忆 sec 集合 / 作品 id 集合：同一次扫描里大量祖先重合，
     不记忆就是几十倍的重复 querySelectorAll */
  function panelStats(el, memo) {
    let st = memo.get(el);
    if (st) return st;
    const secs = new Set();
    const vids = new Set();
    for (const a of el.querySelectorAll('a[href*="/user/"]')) {
      const m = (a.getAttribute('href') || '').match(PANEL_SEC_RE);
      if (m && validSec(m[1])) secs.add(m[1]);
    }
    for (const a of el.querySelectorAll('a[href*="/video/"],a[href*="/note/"],a[href*="/slides/"]')) {
      const m = (a.getAttribute('href') || '').match(PANEL_VID_RE);
      if (m) vids.add(m[1]);
    }
    st = { secs: secs, vids: vids };
    memo.set(el, st);
    return st;
  }

  function panelSecScan() {
    if (!document.body) return '';
    const memo = new WeakMap();
    const anchors = document.querySelectorAll('a[href*="/user/"]');
    if (!anchors.length) return '';
    let i = 0;
    for (const a of anchors) {
      if (++i > 90) break;                       // 兜底上限：推荐流上别无限往上走
      const m = (a.getAttribute('href') || '').match(PANEL_SEC_RE);
      if (!m || !validSec(m[1])) continue;
      let el = a;
      for (let d = 0; d < 9 && el && el !== document.body; d++, el = el.parentElement) {
        const st = panelStats(el, memo);
        // 官方作者面板里有**作品网格**（≥2 个作品链接）；推荐流单张卡也常常只有一个
        // /user/ + 一个 /video/，原来 size<1 会把它当面板 → 取到路人号（2026-12-05）
        if (st.secs.size !== 1 || st.vids.size < 2) continue;
        const r = el.getBoundingClientRect();
        if (r.width < 220 || r.height < 220) continue;            // 太小 / 隐藏
        if (r.bottom <= 0 || r.top >= innerHeight) continue;       // 不在视口
        return st.secs.values().next().value;
      }
    }
    return '';
  }

  /* 取面板里的 sec：700ms 节流（capsNow 每 300ms 会问），扫不到就清空 */
  function secUidFromPanel() {
    panelWatch();
    const now = Date.now();
    const cvid = String(mediaAid() || '');
    if (cvid !== panelVid) {          // 换作品了，旧面板 sec 立刻作废
      panelVid = cvid;
      panelSec = ''; panelSecAt = 0; panelDirty = true;
    }
    if (!panelDirty && panelSec && now - panelSecAt < 1200) return panelSec;
    if (now - panelAt < 700) return panelSec;
    panelAt = now;
    panelDirty = false;
    const s = panelSecScan();
    panelSec = s;                                // 面板关了 → 这里会变空，不留旧号
    panelSecAt = s ? now : 0;
    return s;
  }

  /* ---------- 直播识别（v3.14，2026-12-29） ----------
     推荐流里的直播卡是 `<a class="LiveLinkA">`（React fiber props 带 webRid / roomId，
     awemeInfo.awemeType=101、没有 video/images）；点开后是 live.douyin.com/<webRid>。
     直播不是作品：没有作品 id、api_detail 也查不到。这里给 awemeId()/capsNow() 用，
     认出当前是直播就挡掉"作品下载"那条路，改走录制面板。纯 DOM 读、零线上请求。 */
  /* 直播页自己的作者链接（live 详情页头部主播头像/昵称链到 www.douyin.com/user/<sec_uid>）。
     直播页上没有其它可靠来源时（卡片 props 没给、任务状态还没回来）靠它认主播。 */
  function livePageSec() {
    try {
      const as = document.querySelectorAll(
        '.live-detail-portal-anchor-wrapper a[href*="/user/"], [class*="anchor-wrapper"] a[href*="/user/"], a[href*="/user/"]');
      for (let i = 0; i < as.length && i < 60; i++) {
        const m = (as[i].getAttribute('href') || '').match(/\/user\/([A-Za-z0-9_\-]{18,})/);
        if (m && validSec(m[1])) return m[1];
      }
    } catch (e) {}
    return '';
  }
  /* 录过的直播间 → {sec, author, anchor}（localStorage；直播卡 props 没带 sec_uid 时
     录制完成 / 打开面板探过之后也能认出主播，本地主页/追更按钮跟着亮）。 */
  const LIVE_SEC_POS = 'dylib_live_secs';
  function liveSecMap() {
    try { return JSON.parse(localStorage.getItem(LIVE_SEC_POS) || '{}') || {}; } catch (e) { return {}; }
  }
  function liveRememberSec(lv, sec, author, anchor) {
    if (!validSec(sec)) return;
    try {
      const sm = liveSecMap();
      const keys = [];
      if (lv && lv.webRid) keys.push(String(lv.webRid));
      if (lv && lv.roomId) keys.push('r' + String(lv.roomId));
      for (const k of new Set(keys)) {
        const old = sm[k] || {};
        sm[k] = { sec: sec, author: author || old.author || '', anchor: anchor || old.anchor || '', t: Date.now() };
      }
      const ks = Object.keys(sm);
      if (ks.length > 40) {
        ks.sort((x, y) => (sm[x].t || 0) - (sm[y].t || 0));
        for (const k of ks.slice(0, ks.length - 40)) delete sm[k];
      }
      localStorage.setItem(LIVE_SEC_POS, JSON.stringify(sm));
    } catch (e) {}
  }
  function liveSecOf(lv) {
    if (!lv) return '';
    if (validSec(lv.secUid)) return lv.secUid;
    const sm = liveSecMap();
    if (lv.webRid && sm[lv.webRid] && validSec(sm[lv.webRid].sec)) return sm[lv.webRid].sec;
    if (lv.roomId && sm['r' + lv.roomId] && validSec(sm['r' + lv.roomId].sec)) return sm['r' + lv.roomId].sec;
    return '';
  }

  function liveFromUrl() {
    try {
      if (/(^|\.)live\.douyin\.com$/i.test(location.hostname)) {
        const m = location.pathname.match(/^\/(\d{5,})/);
        if (m) {
          const t = /^(.+?)的抖音直播间/.exec(document.title || '');
          return { webRid: m[1], roomId: '', nick: t ? t[1].trim() : '', title: '',
                   secUid: livePageSec(), src: 'url' };
        }
      }
    } catch (e) {}
    return null;
  }
  function livePropsOf(a) {
    let f = null;
    try { for (const k in a) if (k.indexOf('__reactFiber$') === 0) { f = a[k]; break; } } catch (e) {}
    let found = null;
    for (let j = 0; j < 18 && f; j++, f = f.return) {
      const mp = f.memoizedProps;
      if (!mp || typeof mp !== 'object') continue;
      const wr = mp.webRid != null ? String(mp.webRid) : '';
      const rid = mp.roomId != null ? String(mp.roomId) : '';
      if (!/^\d{5,}$/.test(wr) && !/^\d{15,}$/.test(rid)) continue;
      if (!found) found = { webRid: /^\d{5,}$/.test(wr) ? wr : '', roomId: /^\d{15,}$/.test(rid) ? rid : '' };
      // 主播资料在 awemeInfo.cellRoom.rawdata.owner（mp.userInfo 是登录的我自己，别拿它当主播）
      const ai = mp.awemeInfo || {};
      const cr = ai.cellRoom || {};
      const rd = cr.rawdata || mp.rawData || {};
      const ow = rd.owner || {};
      const au = ai.authorInfo || {};
      const title = String(mp.title || rd.title || '').trim();
      if (!found.title && title) found.title = title.slice(0, 80);
      if (!found.nick) {
        const nk = String(ow.nickname || au.nickname || '').trim();
        if (nk) found.nick = nk;
      }
      if (!found.secUid) {
        const su = String(ow.sec_uid || ow.secUid || au.sec_uid || au.secUid || '').trim();
        if (validSec(su)) found.secUid = su;
      }
      if (found.webRid && found.roomId && found.nick && found.title && found.secUid) break;
    }
    return found && (found.webRid || found.roomId) ? found : null;
  }
  let liveHover = null, liveHoverAt = 0;
  try {
    document.addEventListener('pointerover', (e) => {
      try {
        const a = e.target && e.target.closest && e.target.closest('.LiveLinkA');
        if (a) { liveHover = a; liveHoverAt = Date.now(); }
      } catch (err) {}
    }, true);
  } catch (e) {}
  let liveCache = { key: '', t: 0, v: null };
  function liveNow() {
    const now = Date.now();
    if (liveCache.key === location.href && now - liveCache.t < 220) return liveCache.v;
    let v = liveFromUrl();
    if (!v) {
      try {
        const vw = innerWidth, vh = innerHeight;
        let a = null;
        // ① 视口正中压着直播卡（推荐流整屏卡片）
        const c = document.elementFromPoint(vw / 2, vh / 2);
        if (c && c.closest) a = c.closest('.LiveLinkA');
        // ② 刚划过/停在够大的直播卡上（悬浮时才有直播预览的那种）
        if (!a && liveHover && liveHover.isConnected && now - liveHoverAt < 5000) {
          const r = liveHover.getBoundingClientRect();
          const w = Math.max(0, Math.min(r.right, vw) - Math.max(r.left, 0));
          const h = Math.max(0, Math.min(r.bottom, vh) - Math.max(r.top, 0));
          if (w * h >= vw * vh * 0.12) a = liveHover;
        }
        // ③ 视口里面积很大的直播卡（整屏卡片，中心被浮层盖住时兜底）
        if (!a) {
          let best = null, bestA = 0;
          const cards = document.querySelectorAll('.LiveLinkA');
          for (let i = 0; i < cards.length && i < 40; i++) {
            const el = cards[i], r = el.getBoundingClientRect();
            const w = Math.max(0, Math.min(r.right, vw) - Math.max(r.left, 0));
            const h = Math.max(0, Math.min(r.bottom, vh) - Math.max(r.top, 0));
            if (w * h > bestA) { bestA = w * h; best = el; }
          }
          if (best && bestA >= vw * vh * 0.28) a = best;
        }
        if (a) {
          const pr = livePropsOf(a);
          if (pr && (pr.webRid || pr.roomId)) {
            const txt = (a.innerText || '').replace(/\s+/g, ' ').trim();
            const ttl = pr.title || (txt && txt !== '直播中' ? txt.slice(0, 80) : '');
            v = { webRid: pr.webRid || '', roomId: pr.roomId || '', nick: pr.nick || '',
                  secUid: pr.secUid || '', title: ttl, src: 'card' };
          }
        }
      } catch (e) {}
    }
    liveCache = { key: location.href, t: now, v: v };
    return v;
  }

  function awemeId() {
    // 2026-12-29：当前是直播 → 没有作品 id。不先挡住的话，推荐流里点存入会拿上一条
    // 作品残留的 window.player media 去下，下到无关视频（用户报的直播异常）。
    if (liveNow()) return '';
    // 2026-12-05：先用「当前在播/在看的这条」的作品 id。
    // URL 上的 modal_id 在推荐页滚动换条后常常不更新，先信它就会 aid 是上一条、
    // sec 是这一条，两套身份拼出一个错号（用户报的图文误判作者）。
    // 但「有画面」这道门不能丢：作者主页网格里播放器对象常残留上一条 media，
    // 不看画面直接收就会把网格误判成在播（photo_probe B，2026-12-05 踩到）。
    const ma = (hasLoadedVideo() || hasLoadedPhoto()) ? mediaAid() : '';
    if (ma) return ma;
    const m = location.pathname.match(/\/(?:video|note|slides)\/(\d+)/);
    if (m) return m[1];
    // 主页弹窗播放：/user/MS4wLjAB…?modal_id=7706571381496896166&showTab=post
    const q = new URLSearchParams(location.search).get('modal_id');
    if (/^\d{15,25}$/.test(q || '')) return q;
    return '';
  }

  /* ---------- 提示气泡（不依赖页面样式，抖音改版也炸不到） ----------
     2026-11-19：原来靠 `opacity:0` + requestAnimationFrame 淡入。抖音页面自己的
     rAF 很忙（切换动画、评论流），rAF 回调被饿死时 box 永远停在 opacity:0 ——
     代码"弹了"，人看不见，就是用户说的「toast 也没弹出来」。
     现在：初始就可见，入场交给 CSS animation（没有 style 权限也不影响可见），
     关闭直接 remove（不再等 transition 那 220ms 的动画帧）。 */
  const TOASTS = [];
  const TOAST_MAX = 4;
  function ensureToastStyle() {
    if (document.getElementById('dylib-toast-style')) return;
    try {
      const s = document.createElement('style');
      s.id = 'dylib-toast-style';
      s.textContent =
        '@keyframes dylibToastIn{from{opacity:.01;transform:translateY(-6px)}' +
        'to{opacity:1;transform:none}}.dylib-toast{animation:dylibToastIn .14s ease-out both}';
      (document.head || document.documentElement).appendChild(s);
    } catch (e) {}
  }
  function toast(title, msg, type, ms) {
    const color = type === 'ok' ? '#20a050' : type === 'warn' ? '#e08a1e' : '#c0392b';
    ensureToastStyle();
    const box = document.createElement('div');
    box.className = 'dylib-toast';
    Object.assign(box.style, {
      maxWidth: '320px', padding: '10px 14px', borderRadius: '10px',
      background: 'rgba(24,24,28,.96)', color: '#fff', fontSize: '13px', lineHeight: '1.5',
      borderLeft: '4px solid ' + color, boxShadow: '0 6px 24px rgba(0,0,0,.45)',
      fontFamily: 'system-ui, "PingFang SC", "Microsoft YaHei", sans-serif',
      cursor: 'pointer', wordBreak: 'break-all', opacity: '1',
      pointerEvents: 'auto', transition: 'none',
    });
    const t = document.createElement('div');
    t.textContent = title;
    t.style.fontWeight = '600';
    box.appendChild(t);
    if (msg) {
      const m = document.createElement('div');
      m.textContent = msg;
      m.style.marginTop = '3px';
      m.style.opacity = '.82';
      m.style.fontSize = '12px';
      box.appendChild(m);
    }
    box.addEventListener('click', () => closeToast(box));
    TOASTS.push(box);
    (document.body || document.documentElement).appendChild(box);
    // 最多留 4 条，多了掐最老的（连点下载时别把屏幕糊满）
    while (TOASTS.length > TOAST_MAX) closeToast(TOASTS[0]);
    layoutToasts();
    setTimeout(() => closeToast(box), ms || 6000);
  }
  // 从右上往下排（按钮在右下，别盖住）
  function layoutToasts() {
    let top = 76;
    TOASTS.forEach((b) => {
      b.style.position = 'fixed';
      b.style.right = '24px';
      b.style.top = top + 'px';
      b.style.zIndex = '2147483000';
      top += (b.offsetHeight || 44) + 8;
    });
  }
  function closeToast(box) {
    const i = TOASTS.indexOf(box);
    if (i >= 0) TOASTS.splice(i, 1);
    try { box.remove(); } catch (e) {}
    layoutToasts();
  }

  /* ---------- 悬浮按钮：通用拖拽（带位置记忆） ----------
     用户 2026-11-21：两个悬浮钮都要能拖，拖完下次打开还在原地。
     以前「存入本地库」那段是手写 mousedown/mousemove，且**不记位置** —— 刷新就弹回
     右下角。这里抽成一个函数给两个钮共用：
       · pointer 事件（鼠标/触屏/触控笔一套代码），setPointerCapture 保证松手不失联
       · 位移 > 4px 才算拖动，否则照旧当点击（防止手抖点不到）
       · 松手落位后写 localStorage；窗口 resize 时拉回可视区（缩小窗口别把按钮挤出去） */
  function makeDraggable(el, key, handle, margin) {
    const POS = 'dylib_pos:' + key;
    const H = handle || el;          // 拖拽把手：悬浮球是「拖球移动整组」
    // 安全边距：四方向展开时按钮会向左右各伸 ~140px、上下各伸 ~85px。
    // place 时留够边距，拖到屏幕边上按钮也不会被裁掉（v2.0）。
    const MG = margin || { x: 4, y: 4 };
    let on = false, moved = false, sx = 0, sy = 0, ox = 0, oy = 0;
    function place(left, top) {
      const w = el.offsetWidth || 46, h = el.offsetHeight || 46;
      const maxL = Math.max(MG.x, innerWidth - w - MG.x);
      const maxT = Math.max(MG.y, innerHeight - h - MG.y);
      const L = Math.max(MG.x, Math.min(left, maxL));
      const T = Math.max(MG.y, Math.min(top, maxT));
      el.style.right = 'auto';
      el.style.bottom = 'auto';
      el.style.left = L + 'px';
      el.style.top = T + 'px';
      return { left: L, top: T };
    }
    try {
      const s = JSON.parse(localStorage.getItem(POS) || 'null');
      if (s && isFinite(s.left) && isFinite(s.top)) place(s.left, s.top);
    } catch (e) {}
    H.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      on = true; moved = false;
      sx = e.clientX; sy = e.clientY;
      const r = el.getBoundingClientRect();
      ox = r.left; oy = r.top;
      try { H.setPointerCapture(e.pointerId); } catch (err) {}
    });
    H.addEventListener('pointermove', (e) => {
      if (!on) return;
      const dx = e.clientX - sx, dy = e.clientY - sy;
      if (!moved && Math.abs(dx) + Math.abs(dy) > 4) {
        moved = true;
        H.style.cursor = 'grabbing';
      }
      if (!moved) return;
      e.preventDefault();
      place(ox + dx, oy + dy);
      placeQp();                       // 拖着球走，钉住时队列面板跟着挪
    });
    const end = (e) => {
      if (!on) return;
      on = false;
      H.style.cursor = '';
      try { H.releasePointerCapture(e.pointerId); } catch (err) {}
      if (!moved) return;
      const r = el.getBoundingClientRect();
      try {
        localStorage.setItem(POS, JSON.stringify({
          left: Math.round(r.left), top: Math.round(r.top),
        }));
      } catch (err) {}
    };
    H.addEventListener('pointerup', end);
    H.addEventListener('pointercancel', end);
    // 拖过就是拖过，别顺手触发点击（球是展开/收回，钝钮是干活）
    el.addEventListener('click', (e) => {
      if (moved) { e.stopImmediatePropagation(); e.preventDefault(); moved = false; }
    }, true);
    addEventListener('resize', () => {
      if (!el.style.left) return;         // 还在默认的右下角，不用管
      const r = el.getBoundingClientRect();
      place(r.left, r.top);
      placeQp();
    });
  }

  /* ---------- 悬浮球：悬浮即四方向展开（2026-11-21 v2.0）----------
     用户这次要的形态：鼠标**悬浮**到球上，四个方向弹出四颗胶囊：
       上＝本地主页　左＝识别画面　右＝加入追更　下＝存入本地库
     交互口径：
       · 悬浮展开（默认）：鼠标进球/任一胶囊 → 展开，离开 → 稍延迟收起
       · 点击球＝钉住/取消钉住（记 dylib_fab_open，刷新照旧）：想一直摊着就用它
       · 拖球＝拖整组（记 dylib_pos:ball），带安全边距，四方向胶囊不被裁
       · 收起态用 .collapsed，点击失效的胶囊置灰（.off），点了说明原因
     四方向按钮用绝对定位围绕球心，收起时 transform 缩回球心并 visibility:hidden，
     这样折叠后不挡底下抖音页面。 */
  // 四方向胶囊相对球心的位移：竖向 ±ARM_V、横向 ±ARM_H。
  // 交互里的「连接带」判定也用这组数值，改这里一处就够了。
  const ARM_V = 50, ARM_H = 80;

  function ensureFabStyle() {
    if (document.getElementById('dylib-fab-style')) return;
    try {
      const s = document.createElement('style');
      s.id = 'dylib-fab-style';
      s.textContent = [
        '#dylib-fab{position:fixed;right:150px;bottom:120px;z-index:999999;width:46px;height:46px;',
        'user-select:none;-webkit-user-select:none;font:13px/1 system-ui,"PingFang SC","Microsoft YaHei",sans-serif}',
        '#dylib-ball{position:absolute;left:0;top:0;width:46px;height:46px;border-radius:50%;',
        'background:rgba(254,44,85,.94);color:#fff;display:grid;place-items:center;cursor:pointer;',
        'line-height:1;box-shadow:0 4px 16px rgba(0,0,0,.42);transition:background .2s;',
        'touch-action:none;z-index:2}',
        '#dylib-ball:hover{background:#fe2c55}',
        '#dylib-ball i{font-style:normal;font-size:23px;font-weight:400;display:block;',
        'transition:transform .2s ease-out}',
        '#dylib-fab:not(.collapsed) #dylib-ball{background:rgba(96,96,104,.94)}',
        '#dylib-fab:not(.collapsed) #dylib-ball i{transform:rotate(45deg)}',
        // 球面四方位状态点：贴在球的边缘对应角度，颜色＝那方向那颗胶囊现在能不能点
        // 默认（点不了）做成"暗槽"：黑心 + 细亮边，在红球/灰球上都像没亮起的灯
        '#dylib-ball b.dylib-dot{position:absolute;width:7px;height:7px;border-radius:50%;',
        'background:rgba(0,0,0,.34);border:1px solid rgba(255,255,255,.30);',
        'box-sizing:border-box;pointer-events:none;z-index:3;',
        'transition:background .18s,border-color .18s,box-shadow .18s}',
        '#dylib-ball b.dylib-dot[data-dir="up"]{left:50%;top:2px;transform:translateX(-50%)}',
        '#dylib-ball b.dylib-dot[data-dir="down"]{left:50%;bottom:2px;transform:translateX(-50%)}',
        '#dylib-ball b.dylib-dot[data-dir="left"]{top:50%;left:2px;transform:translateY(-50%)}',
        '#dylib-ball b.dylib-dot[data-dir="right"]{top:50%;right:2px;transform:translateY(-50%)}',
        '#dylib-ball b.dylib-dot.on{background:#2fe3a2;border-color:#2fe3a2;',
        'box-shadow:0 0 6px rgba(47,227,162,.9)}',
        '#dylib-ball b.dylib-dot.saved{background:#fff;border-color:#fff;',
        'box-shadow:0 0 5px rgba(255,255,255,.7)}',
        '#dylib-ball b.dylib-dot.busy{background:#ffc83d;border-color:#ffc83d;',
        'box-shadow:0 0 6px rgba(255,200,61,.9);',
        'animation:dylibDotPulse .9s ease-in-out infinite}',
        // 未知（认不出作者、但点了能按作品 id 查）：琥珀实心，不脉动 —— 和"正在下"的黄区分
        '#dylib-ball b.dylib-dot.unk{background:#e9b02c;border-color:#e9b02c;',
        'box-shadow:0 0 5px rgba(233,176,44,.85)}',
        '@keyframes dylibDotPulse{0%,100%{opacity:1}50%{opacity:.4}}',
        // 四方向胶囊：锚点都在球心(left/top:23px)，收起缩回球心，展开各走各的方向
        '.dylib-arm{position:absolute;left:23px;top:23px;display:flex;align-items:center;',
        'gap:5px;height:32px;padding:0 10px;border-radius:16px;color:#fff;font-size:12.5px;',
        'font-weight:600;white-space:nowrap;box-shadow:0 2px 10px rgba(0,0,0,.34);',
        'transform:translate(-50%,-50%) scale(.2);opacity:0;visibility:hidden;',
        'pointer-events:none;z-index:1;transition:transform .2s cubic-bezier(.2,.85,.3,1.15),',
        'opacity .16s ease-out,visibility .16s}',
        '#dylib-fab:not(.collapsed) .dylib-arm{opacity:.96;visibility:visible;pointer-events:auto}',
        // 上：本地主页；下：存入；左：识别画面；右：加入追更
        // 2026-12-06：竖向由 ±58 收到 ±50 —— 球边到胶囊边只剩 11px 空白，少走一截
        '#dylib-fab:not(.collapsed) #dylib-home{transform:translate(-50%,-50%) translateY(-' + ARM_V + 'px)}',
        '#dylib-fab:not(.collapsed) #dylib-btn{transform:translate(-50%,-50%) translateY(' + ARM_V + 'px)}',
        '#dylib-fab:not(.collapsed) #dylib-frame{transform:translate(-50%,-50%) translateX(-' + ARM_H + 'px)}',
        '#dylib-fab:not(.collapsed) #dylib-same{transform:translate(-50%,-50%) translateX(' + ARM_H + 'px)}',
        '.dylib-arm.off{opacity:.4!important;cursor:not-allowed}',
        // 已入库：**灰底但保持不透明**（看得清是"已完成"状态，不是点不了）
        '.dylib-arm.saved{opacity:1!important;cursor:default;color:#f2f2f5!important}',
        '.dylib-arm.busy{opacity:.9!important;cursor:progress}',
        // 下载队列面板（只有「点球钉住」时出现，纯悬浮不显示）：
        // fixed 定位，位置由 placeQp() 按球的位置算，上下要避开两颗竖向胶囊
        '#dylib-queue{position:fixed;z-index:3;width:266px;max-width:calc(100vw - 16px);',
        'padding:10px 12px;border-radius:12px;background:rgba(24,24,28,.97);color:#fff;',
        'border:1px solid rgba(255,255,255,.1);box-shadow:0 12px 34px rgba(0,0,0,.5);',
        'font-size:12px;line-height:1.5;pointer-events:none;opacity:0;visibility:hidden;',
        'transform:translateY(4px);transition:opacity .16s,visibility .16s,transform .16s}',
        '#dylib-queue.show{opacity:1;visibility:visible;transform:none;pointer-events:auto}',
        '#dylib-queue .qp-h{display:flex;align-items:center;gap:6px;font-weight:600;color:#eaeaef;',
        'margin-bottom:4px}',
        '#dylib-queue .qp-h em{font-style:normal;font-weight:400;color:#8b8b95}',
        '#dylib-queue .qp-cur b{color:#ff7d95;font-weight:600}',
        '#dylib-queue .qp-msg{color:#9a9aa3;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
        '#dylib-queue .qp-bar{height:3px;border-radius:2px;background:rgba(255,255,255,.14);',
        'overflow:hidden;margin:6px 0 2px}',
        '#dylib-queue .qp-bar i{display:block;width:36%;height:100%;border-radius:2px;',
        'background:#fe2c55;animation:dylibQpBar .95s linear infinite}',
        '#dylib-queue .qp-bar i.real{animation:none;transition:width .4s}',
        '@keyframes dylibQpBar{0%{transform:translateX(-110%)}100%{transform:translateX(330%)}}',
        '#dylib-queue .qp-list{margin:6px 0 0;padding:0;list-style:none;max-height:140px;overflow-y:auto}',
        '#dylib-queue .qp-li{display:flex;gap:6px;color:#c7c7d0;padding:2px 0}',
        '#dylib-queue .qp-li b{flex:none;color:#7e7e88;font-weight:600}',
        '#dylib-queue .qp-li span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
        '#dylib-queue .qp-idle{color:#8b8b95;padding:2px 0 0}',
        // 面板右上角的版本号：油猴里装的到底是不是新版，一看就知道（省得靠猜）：
        '#dylib-queue .qp-ver{margin-left:auto;font-style:normal;font-weight:400;',
        'color:#5d5d66;font-size:11px}',
      ].join('');
      (document.head || document.documentElement).appendChild(s);
    } catch (e) {}
  }
  ensureFabStyle();

  const FAB_POS = 'dylib_pos:ball';
  const FAB_OPEN = 'dylib_fab_open';

  function mkPill(id, label, bg, cls) {
    const d = document.createElement('div');
    d.id = id;
    d.className = 'dylib-arm' + (cls ? ' ' + cls : '');
    d.style.background = bg;
    d.textContent = label;
    return d;
  }
  // 四方向：上主页 / 左识别 / 右追更 / 下存入（id 沿用老的 btn/frame/same）
  const hbtn = mkPill('dylib-home', '🏠 本地主页', 'rgba(15,140,120,.94)');
  const btn = mkPill('dylib-btn', '⬇ 存入本地库', 'rgba(254,44,85,.93)');
  const fbtn = mkPill('dylib-frame', '🔍 识别画面', 'rgba(38,110,214,.93)');
  const sbtn = mkPill('dylib-same', '＋ 加入追更', 'rgba(104,42,208,.96)');

  const ball = document.createElement('div');
  ball.id = 'dylib-ball';
  // 球面四个方位的小点＝四颗胶囊的「现在能不能点」（2026-11-24）：不展开也能一眼看出，
  // 绿=可点 / 暗=这页点不了 / 白=已入库 / 黄=正在下。方向与胶囊一致。
  ball.innerHTML = '<i>＋</i>' +
    '<b class="dylib-dot" data-dir="up"></b>' +
    '<b class="dylib-dot" data-dir="down"></b>' +
    '<b class="dylib-dot" data-dir="left"></b>' +
    '<b class="dylib-dot" data-dir="right"></b>';

  const DOT = Object.create(null);
  ball.querySelectorAll('b.dylib-dot').forEach((d) => { DOT[d.dataset.dir] = d; });

  const fab = document.createElement('div');
  fab.id = 'dylib-fab';
  fab.append(hbtn, btn, fbtn, sbtn, ball);
  // 先藏起来，等 paintMode() 判断这一页能不能用（作品页/作者主页才露），
  // 免得在首页闪一下再消失
  fab.style.display = 'none';
  document.documentElement.appendChild(fab);

  /* ---------- 下载队列面板 ----------
     2026-11-23 口径：**只有点球「钉住展开」时才显示**，纯悬浮不展示（四方向四颗胶囊不变）。
     2026-11-24 放宽：钉住后**常驻**——没任务时显示「当前没有下载任务」，
     这样随时能确认"到底有没有在下"，不用等下一次点。 */
  const queue = [];                  // 待下：{aid, pick}
  const VER = '3.20';                 // 面板角上显示，改 @version 时一起改（一眼看出装的是哪版）
  let curJob = null;                 // 正在下：{aid, msg, state}
  const LABELS = Object.create(null);// aid → 作品描述（挑素材时顺手记下）
  const qp = document.createElement('div');
  qp.id = 'dylib-queue';
  fab.appendChild(qp);

  let pinned = false;                 // 点球钉住（记忆）；不钉住时纯悬浮展开
  try { pinned = localStorage.getItem(FAB_OPEN) === '1'; } catch (e) {}
  let hovering = false;               // 鼠标是否在球 / 胶囊 / 它们之间的连接带上
  /* 2026-12-06 修「够不着」：原来 mouseleave 球后 170ms 就收，鼠标从球心往胶囊走、
     经过中间空白时手稍微慢一点，按钮就在半路消失（v3.0 又矫枉过正成 600ms 才收）。
     v3.1 口径：
       · 可停留区 = 球 + 四颗胶囊 + **四条连接带**（球与胶囊之间的那段空当），
         指针只要还在这些地方，走多久、停多久都不收；
       · 一出了按钮/连接带就**立刻收**（不再等），避免整块摊在视频上挡住画面。 */
  const HIT_PAD = 3;                  // 边界容差，防指针在边缘抖一下就被判出去
  let ptrX = -1e9, ptrY = -1e9;       // 最近一次指针位置

  function labelOf(aid) {
    const s = String(LABELS[aid] || '').replace(/\s+/g, ' ').trim();
    if (!s) return '作品 ' + String(aid).slice(-8);
    return s.length > 28 ? s.slice(0, 28) + '…' : s;
  }
  /* 面板位置：优先放球的正上方，上面放不下就放下方；**水平按球心居中**（2026-11-24：
     原先右边缘对齐，视觉上整块偏左），视口放不下再往回收。
     上下各留 ~62px —— 竖向两颗胶囊会伸出球外 51px，面板压上去就点不到了。 */
  function placeQp() {
    if (!qp.classList.contains('show')) return;
    const r = fab.getBoundingClientRect();
    const w = qp.offsetWidth || 266;
    const h = qp.offsetHeight || 120;
    let top = r.top - 62 - h;
    if (top < 8) top = r.top + r.height + 62;
    top = Math.max(8, Math.min(top, innerHeight - h - 8));
    let left = r.left + r.width / 2 - w / 2;
    left = Math.max(8, Math.min(left, innerWidth - w - 8));
    qp.style.left = Math.round(left) + 'px';
    qp.style.top = Math.round(top) + 'px';
  }
  function qpRender() {
    const running = !!curJob && curJob.state === 'running';
    // 悬浮展开（pinned=false）一律不显示；**钉住就一直显示**，没任务时给句占位
    // （2026-11-24 口径：钉住=常驻面板，用户要能"随时看一眼有没有在下"）
    if (!pinned) {
      qp.classList.remove('show');
      return;
    }
    const out = ['<div class="qp-h">下载队列' +
      (queue.length ? ' <em>待下 ' + queue.length + '</em>' : '') +
      '<i class="qp-ver">v' + VER + '</i></div>'];
    if (running) {
      out.push('<div class="qp-cur"><b>● 正在下</b> ' + escHtml(labelOf(curJob.aid)) + '</div>');
      out.push('<div class="qp-msg">' + escHtml(curJob.msg || '准备中…') + '</div>');
      const pct = (curJob.pct != null) ? Math.max(0, Math.min(100, curJob.pct)) : null;
      out.push('<div class="qp-bar"><i' +
        (pct != null ? ' class="real" style="width:' + pct + '%"' : '') + '></i></div>');
    }
    if (queue.length) {
      out.push('<ul class="qp-list">' + queue.map((x, i) =>
        '<li class="qp-li"><b>' + (i + 1) + '.</b><span>' +
        escHtml(labelOf(x.aid)) + '</span></li>').join('') + '</ul>');
    }
    if (!running && !queue.length) {
      out.push('<div class="qp-idle">当前没有下载任务</div>');
    }
    qp.innerHTML = out.join('');
    qp.classList.add('show');
    placeQp();
  }

  function refreshFab(remember) {
    const exp = pinned || hovering;
    fab.classList.toggle('collapsed', !exp);
    ball.title = (pinned ? '已钉住展开，点一下收回（记住状态）'
                         : '悬浮展开：上主页 / 左识别 / 右追更 / 下存入（点一下可钉住）') +
                 '\n球面四点＝四方向状态：绿可点 · 暗这页点不了 · 白已入库 · 黄正在下';
    qpRender();                       // 钉住/松开时队列面板跟着出现/收起
    if (remember) {
      try { localStorage.setItem(FAB_OPEN, pinned ? '1' : '0'); } catch (e) {}
    }
  }
  /* 可停留区：球 + 四颗胶囊（按**目标**位置算，不受展开动画中途的 transform 影响）
     + 两条连接带（球宽竖直带、球高横向带）。出了这块立刻收。 */
  function inStay(x, y) {
    if (typeof x !== 'number') { x = ptrX; y = ptrY; }
    const rc = ball.getBoundingClientRect();
    const cx = rc.left + rc.width / 2, cy = rc.top + rc.height / 2;
    const hit = (l, t, r, b) => x >= l - HIT_PAD && x <= r + HIT_PAD &&
                               y >= t - HIT_PAD && y <= b + HIT_PAD;
    if (hit(rc.left, rc.top, rc.right, rc.bottom)) return true;   // 球
    const box = (el, dx, dy) => {
      const w = el.offsetWidth, h = el.offsetHeight;
      return [cx + dx - w / 2, cy + dy - h / 2, cx + dx + w / 2, cy + dy + h / 2];
    };
    const up = box(hbtn, 0, -ARM_V), dn = box(btn, 0, ARM_V);
    const lf = box(fbtn, -ARM_H, 0), rt = box(sbtn, ARM_H, 0);
    if (hit.apply(null, up) || hit.apply(null, dn) ||
        hit.apply(null, lf) || hit.apply(null, rt)) return true;   // 四颗胶囊
    // 竖向连接带：球宽，上胶囊顶 → 下胶囊底；横向连接带：球高，左胶囊左 → 右胶囊右
    if (x >= rc.left - HIT_PAD && x <= rc.right + HIT_PAD &&
        y >= up[1] - HIT_PAD && y <= dn[3] + HIT_PAD) return true;
    if (y >= rc.top - HIT_PAD && y <= rc.bottom + HIT_PAD &&
        x >= lf[0] - HIT_PAD && x <= rt[2] + HIT_PAD) return true;
    return false;
  }
  function collapseFab() {
    if (!hovering) return;
    hovering = false;
    refreshFab(false);
  }
  function holdFab() {                // 指针还在可停留区：保持展开
    if (!hovering) {
      hovering = true;
      refreshFab(false);
      try { paintMode(); } catch (e) {}
    }
  }
  function openFab(e) {
    if (e && typeof e.clientX === 'number') { ptrX = e.clientX; ptrY = e.clientY; }
    holdFab();
  }
  function fabLeave(e) {
    if (e && typeof e.clientX === 'number') { ptrX = e.clientX; ptrY = e.clientY; }
    if (pinned) return;               // 钉住了本来就不收
    if (inStay()) return;             // 球↔胶囊之间的空当：照样留着
    collapseFab();                    // 真出了按钮区域：马上收
  }
  // 悬浮进/出球与四颗胶囊；离开一颗进另一颗时路过连接带，不会被判成走开
  [ball, hbtn, btn, fbtn, sbtn].forEach((el) => {
    el.addEventListener('mouseenter', openFab);
    el.addEventListener('mouseleave', fabLeave);
  });
  // 走空白、停顿都靠指针坐标判：capture 阶段收，页面里 stopPropagation 也挡不住它；
  // 只在展开态做事，收起态算两下就早退
  document.addEventListener('mousemove', (e) => {
    ptrX = e.clientX; ptrY = e.clientY;
    if (!hovering || pinned) return;
    if (!inStay()) collapseFab();
  }, { passive: true, capture: true });
  // 点球钉住/取消钉住（拖拽超过阈值时 makeDraggable 会吞掉这次 click）
  ball.addEventListener('click', () => {
    pinned = !pinned;
    refreshFab(true);
    try { paintMode(); } catch (e) {}
  });
  refreshFab(false);

  /* 拖球 = 拖整组；位置和钉住分开记，互不影响。留边距防四方向胶囊出界 */
  makeDraggable(fab, 'ball', ball, { x: 138, y: 80 });

  let busy = false;
  let curId = '';        // 正在下的作品 id
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // 刚下完的那个作品 id：抖音「下载完 → 划到下一个」是带过渡动画的，地址栏的
  // modal_id 可能还停在上一条。这时点按钮会拿旧 id 去请求，然后被判重（看着像
  // "下不了，得等动画做完"）。所以命中它就再等一会儿，等 URL 真变了再用新 id。
  let lastDoneId = '';
  async function pickAwemeId() {
    const a = awemeId();
    if (!a) return '';
    if (a !== lastDoneId) return a;
    for (let i = 0; i < 7; i++) {
      await sleep(140);
      const b = awemeId();
      if (b && b !== lastDoneId) return b;
    }
    return a;                      // 真就是同一个作品，交给后端判重
  }

  const SAVE_LABEL = '⬇ 存入本地库';
  const SAVED_LABEL = '✓ 已存本地库';
  const FRAME_LABEL = '🔍 识别画面';
  const SAME_LABEL = '＋ 加入追更';
  const HOME_LABEL = '🏠 本地主页';
  const C_SAVE = 'rgba(254,44,85,.93)';
  const C_SAVED = 'rgba(118,122,134,.92)';
  const C_FRAME = 'rgba(38,110,214,.93)';
  const C_SAME = 'rgba(104,42,208,.96)';
  const C_HOME = 'rgba(15,140,120,.94)';
  // 「未知」态：认不出作者、但按作品 id 点了能查（amber，和"正在下"的黄不是一个用法）
  const C_UNK = 'rgba(186,127,16,.95)';

  function setBtn(txt, bg, tip) {
    btn.textContent = txt || SAVE_LABEL;
    btn.style.background = bg || C_SAVE;
    btn.title = tip || '';
  }

  /* ---------- 「是否已入库」：按钮变灰的「✓ 已存本地库」（2026-11-24） ----------
     用户口径：先在页面上看一眼这条在不在库里，在了就别给红按钮去点。
     判重**完全复用下载那一套口径**（后端 /api/dy/has）：
       · 进程内「刚下过」登记（刚下完、扫描还没落库）
       · 库索引（全部数据源，作品 id 数字/短码两种写法都认）
     **纯本地查询，一次线上接口都不发**（不像 /api/dy/preview 要拉详情）：
     作品 id 直接从当前页面地址 / modal_id 里读，服务端只查自己的库和磁盘登记。
     每个作品查一次记 60 秒（失败 15 秒后重试），切视频才重新查。 */
  const HAS = Object.create(null);   // aid → {in, name, author, path, t}
  let hasBusyAid = '';
  function hasInfo() {
    const aid = awemeId() || '';
    const h = aid ? HAS[aid] : null;
    return h && h.in ? Object.assign({ aid: aid }, h) : null;
  }
  function savedTitle(h) {
    return '已经在本地库里了' + (h.name ? '：' + h.name : '') +
           (h.path ? '\n' + h.path : '') + '\n（不用再点，重复下载会被拦）';
  }
  // 空闲态按钮：在库里 → 灰的「已存本地库」；否则红底「存入本地库」
  function showIdleBtn() {
    // 2026-12-29：当前是直播 → 下方向胶囊改成「⏺ 录制直播」（录制中显示计时）
    const lv = liveNow();
    if (lv) {
      delete btn.dataset.saved;
      btn.classList.remove('saved', 'off');
      const tip = '当前是直播（不是作品）：点开「录制直播」面板\n开始 / 停止录制，停止后自动把录好的视频归档进本地库';
      const st = LIVE.id ? LIVE.state : '';
      if (st === 'resolving') setBtn('◌ 解析直播流…', 'rgba(255,150,40,.92)', tip);
      else if (st === 'recording') setBtn('● 录制中 ' + liveClock(LIVE.elapsed), 'rgba(255,72,0,.95)', tip + '\n录制中：点开面板可停止 / 丢弃');
      else if (st === 'stopping' || st === 'archiving') setBtn('◌ 保存中…', 'rgba(255,150,40,.92)', tip);
      else setBtn(LIVE_LABEL, C_LIVE, tip);
      return;
    }
    const h = hasInfo();
    if (h) {
      btn.textContent = SAVED_LABEL;
      btn.style.background = C_SAVED;
      btn.dataset.saved = '1';
      btn.title = savedTitle(h);
      btn.classList.add('saved');      // 灰底但不透明：这是状态，不是"点不了"
      btn.classList.remove('off');
      return;
    }
    delete btn.dataset.saved;
    btn.classList.remove('saved');
    btn.textContent = SAVE_LABEL;
    btn.style.background = C_SAVE;
    // title / .off 交给 paintMode 的 mark()（按「这页能不能存」决定），这里别抢
  }
  // 这条刚下完 / 已知在库里：直接记上，别再等下一次查询（按钮立刻变灰）
  function markSaved(aid, info) {
    HAS[aid] = Object.assign({ in: true, t: Date.now() }, info || {});
    // 刚存进库 → 这个号在库里可能"刚出现"，让「本地主页」重新判一次
    try { for (const k in HOME) delete HOME[k]; } catch (e) {}
    pSig = '';
  }
  function probeHas() {
    const aid = awemeId() || '';
    if (!aid || hasBusyAid === aid) return;
    const old = HAS[aid];
    if (old && Date.now() - old.t < (old.fail ? 15000 : 20000)) return;
    hasBusyAid = aid;
    api('/api/dy/has?aweme_id=' + encodeURIComponent(aid), { timeout: 6000 })
      .then((d) => {
        HAS[aid] = Object.assign({ in: false, t: Date.now() },
          (d && d.ok) ? d : { fail: 1 });
      })
      .catch(() => { HAS[aid] = { in: false, t: Date.now(), fail: 1 }; })
      .then(() => {
        if (hasBusyAid === aid) hasBusyAid = '';
        pSig = '';                    // 保存态影响置灰，逼 paintMode 重画一次
        paintMode();
      });
  }
  // 本地库里删了作品，抖音这边不会收到推送 —— 回到这个标签页 / 点「✓ 已存本地库」时
  // 现查一次，别拿缓存里的「已归档」骗人。
  function recheckHas(aid) {
    aid = aid || awemeId() || '';
    if (!aid) return Promise.resolve(null);
    return api('/api/dy/has?aweme_id=' + encodeURIComponent(aid), { timeout: 6000 })
      .then((d) => {
        HAS[aid] = Object.assign({ in: false, t: Date.now() }, (d && d.ok) ? d : { fail: 1 });
        return HAS[aid];
      })
      .catch(() => { HAS[aid] = { in: false, t: Date.now(), fail: 1 }; return HAS[aid]; })
      .then((h) => { pSig = ''; paintMode(); return h; });
  }
  function refreshHasOnShow() {
    const aid = awemeId() || '';
    if (!aid) return;
    const old = HAS[aid];
    if (old && Date.now() - old.t < 300) return;        // 刚查过，别被 focus 抖动连刷
    recheckHas(aid);
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshHasOnShow(); });
  window.addEventListener('focus', refreshHasOnShow);

  /* ---------- 「本地主页 / 找同源号」亮不亮：有主页才亮（2026-11-24 用户口径） ----------
     以前是 `有作品就亮`（c.vid 也算），结果在认不出作者的页面上按钮也亮着，点下去
     要么「找不到作者」，要么「库里没这个号」—— 白点一次。
     现在两道门都要过：
       · 页面上得认得出作者（sec_uid，来自 URL/DOM，**零线上请求**）
       · 本地库里得真有这个号（`/api/author/same?probe=1`，**纯本地 SQL** 反查
         profiles.sec_uid → author，不碰线上接口）
     查过且确认没号 → 置暗 + 点了说明「先存几条作品」；还没查回来 / 请求失败 → 先当
     能点（别亮→暗闪一下，也别因为服务忙把人挡在外面）。按 sec 缓存 60 秒，切号才重查。 */
  const HOME = Object.create(null);   // sec → {has, author, code, t, fail}
  let homeBusySec = '';
  function homeReady(sec) {
    if (!sec) return false;
    const h = HOME[sec];
    return h ? h.has !== false : true;
  }
  // 上一条已经查实的结论（'on' / ''）：新视频的号还没查回来时先沿用它的，
  // 不再对没查过的号乐观地先亮后灭 —— 刷视频切到两个库里都没有号的号时不会闪。
  let lastHomeSt = '';
  // 这条作品在库里、且库里记着它的作者 key —— 「本地主页」零成本就能开
  function hasAuthorOf(aid) {
    return !!(aid && HAS[aid] && HAS[aid].in && HAS[aid].author);
  }
  /* 「本地主页 / 找同源号」三档（2026-11-24 用户口径，v2.8）：
       'on'   已知能开 —— 认得出作者（sec_uid）且本地库没否掉；或者这条作品已经在
              本地库（库里就存着作者 key，纯本地查询零成本）。用原本的青绿/紫色。
       'unk'  不知道 —— 认不出作者（典型 `/user/self?modal_id=`、`/discover?modal_id=`），
              但手里有作品 id。按钮**照样能点，只是换一种颜色**（琥珀），并且
              **渲染期一个线上请求都不发**；点下去才按作品 id 问一次线上详情。
       ''     确认不行 —— 认得出作者但本地库确认没这个号；或既没作者也没作品 id。
     "不知道" 不等于 "不行"：不能因为没认出作者就把按钮锁死。 */
  function homeState(c) {
    if (c.secv) {
      const h = HOME[c.secv];
      if (!h) return lastHomeSt;           // 还没查：沿用上一条的结果，不先亮后灭
      const st = h.has !== false ? 'on' : '';
      lastHomeSt = st;
      return st;
    }
    const aid = c.vid ? (awemeId() || '') : '';
    if (hasAuthorOf(aid)) { lastHomeSt = 'on'; return 'on'; }
    return c.vid ? 'unk' : '';
  }
  function probeHome(sec) {
    if (!sec || homeBusySec === sec) return;
    const old = HOME[sec];
    if (old && Date.now() - old.t < (old.fail ? 20000 : 60000)) return;
    homeBusySec = sec;
    api('/api/author/same?probe=1&sec_uid=' + encodeURIComponent(sec), { timeout: 15000 })
      .then((d) => {
        const code = (d && d.code) || '';
        const author = (d && d.author) || '';
        // ok=库里确实有这个号；nodir=有这个号但磁盘上还没落目录（作者页照样能开）
        HOME[sec] = { has: !!(d && d.ok) || (code === 'nodir' && !!author),
                      author: author, code: code, t: Date.now(), fail: 0 };
      })
      .catch(() => {
        // 服务忙/超时：别把按钮压暗，先按"能点"处理，20 秒后再问一次
        HOME[sec] = { has: true, t: Date.now(), fail: 1 };
      })
      .then(() => {
        if (homeBusySec === sec) homeBusySec = '';
        pSig = '';                    // 主页有无影响置灰，逼 paintMode 重画
        paintMode();
      });
  }

  /* ---------- 「加入追更」在不在队列里（球面右点 / 右胶囊的第三态） ----------
     2026-12-11 用户：「悬浮圆盘的点没有区分状态」—— 右点原来跟「本地主页」共用一个
     状态，加没加进待更新都一样绿，看不出做过。
     `/api/watch` 拉一次（60 秒缓存），按 sec_uid 与 author 两边建索引：
     认得出 secv 就按 sec 比；认不出就按当前作品落库时记下的 author 比。 */
  const WATCH = { secs: new Set(), authors: new Set(), t: 0, busy: false };
  function watchProbe() {
    if (WATCH.busy) return;
    if (WATCH.t && Date.now() - WATCH.t < 60000) return;
    WATCH.busy = true;
    api('/api/watch', { timeout: 8000 })
      .then((d) => {
        const items = (d && d.items) || [];
        WATCH.secs = new Set(items.map((x) => x && x.sec_uid).filter(Boolean));
        WATCH.authors = new Set(items.map((x) => x && x.author).filter(Boolean));
        WATCH.t = Date.now();
      })
      .catch(() => { WATCH.t = Date.now() - 40000; })    // 服务没起：20 秒后再问，别每帧刷
      .then(() => {
        WATCH.busy = false;
        pSig = '';
        paintMode();
      });
  }
  /* 这个号在待更新里的两个键：sec（页面给得出才有）与 author（库里认得出才有） */
  function watchKey(c) {
    const sec = (c && c.secv) || '';
    const aid = awemeId() || '';
    let author = (aid && HAS[aid] && HAS[aid].author) || '';
    if (!author && sec && HOME[sec] && HOME[sec].author) author = HOME[sec].author;
    return { sec: sec, author: author };
  }
  // true=在队列里 / false=确定不在 / null=还没拉到（不代表没加）
  function isWatched(c) {
    if (!WATCH.t) return null;
    const k = watchKey(c);
    if (k.author && WATCH.authors.has(k.author)) return true;
    if (k.sec && WATCH.secs.has(k.sec)) return true;
    return false;
  }
  /* 右胶囊的第三态：已在待更新 → 灰底打勾（和「已入库」同一套视觉语言，不再重复加） */
  function paintWatchArm(w) {
    if (w === true) {
      if (sbtn.dataset.wst !== '1') {
        sbtn.dataset.wst = '1';
        sbtn.style.background = C_SAVED;
        sbtn.textContent = '✓ 已在待更新';
      }
      sbtn.dataset.tip = '这个号已经在「待更新」里：点一下不会重复加，去本地库侧栏『待更新』点开看新作品';
      return;
    }
    if (sbtn.dataset.wst === '1') {
      sbtn.dataset.wst = '';
      sbtn.textContent = SAME_LABEL;
      delete sbtn.dataset.armSt;      // 让 paintArm 下一帧把底色改回紫色
      sbtn.dataset.tip = '把这个号加进本地库的「待更新」队列，回头点开看新作品';
    }
  }

  /* ---------- 图文作品：先挑素材再归档 ----------
     本地播放页早就能「选择要归档哪几张」，油猴这边以前是一条道全下（2026-11-19 用户问到）。
     流程：点按钮 → 先问本地服务这是什么作品 → 图文（多张图/夹视频段）就弹这一层挑，
     勾完把序号（0 基）随 import 一起发过去，后端按 pick 只落盘这几张。
     取消 = 这条不归档；全选 = 不带 pick，走原来的"全要"语义。
     返回值：false 取消 ｜ null 全选 ｜ [序号,...] 挑了几张。 */
  async function previewWork(aid, timeout) {
    // 成功 {ok:true,...}；失败 {ok:false,error}。**失败必须和「这是普通视频」分开**：
    // 以前两种情况都返回 null，服务一忙（超时）就被当成视频静默全量归档（2026-11-23）。
    try {
      const d = await api('/api/dy/preview?aweme_id=' + encodeURIComponent(aid),
        { timeout: timeout || 25000 });
      if (d && d.ok) return d;
      return { ok: false, error: (d && (d.error || d.err)) || '本地服务没给素材清单' };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  }

  /* 选素材（在**点击当下**做，排队条目也一样）：
     false = 这条不下（用户取消 / 图文读不到清单）｜null = 全选 ｜[序号] = 挑了这几张。 */
  async function choosePick(aid) {
    const quiet = busy;               // 正在下别的：那条的进度文案更值钱，别抢按钮
    const isNote = /\/(note|slides)\//.test(location.pathname);
    if (!quiet) setBtn('读取作品…', 'rgba(255,150,40,.92)', '看看是不是图文作品');
    // 忙的时候给 /video/ 页一个短超时：不值得为「是不是图文」把排队拖几十秒
    let pv = await previewWork(aid, quiet && !isNote ? 8000 : 25000);
    // 前面有任务时这条容易撞上限速/排队：图文（必须拿到清单）和空闲时再问一次
    if (!pv.ok && (isNote || !quiet)) {
      await sleep(900);
      pv = await previewWork(aid, isNote ? 25000 : 12000);
    }
    if (!quiet) showIdleBtn();
    if (!pv.ok) {
      // 图文页读不到清单 = 没法挑。宁可这条先不下，也不能整条全量归档。
      if (isNote) {
        toast('读不到素材清单，这条没下', '本地服务正忙（前面还有任务）\n' +
          '等它下完再点一次，才能挑素材', 'warn', 8000);
        return false;
      }
      toast('读不到作品信息，按视频直下', String(pv.error || '').slice(0, 60), 'warn', 6000);
      return null;
    }
    if (pv.desc) LABELS[aid] = pv.desc;                            // 队列面板上显示这一句
    if (!(pv.album && (pv.imgs || []).length > 1)) return null;   // 普通视频：不弹层
    return pickAlbum(aid, pv);
  }

  function pickAlbum(aid, pv) {
    return new Promise((resolve) => {
      const imgs = (pv && pv.imgs) || [];
      const sel = new Set(imgs.map((x) => x.i));
      const F = 'system-ui, "PingFang SC", "Microsoft YaHei", sans-serif';
      // 图文里的视频素材可播放地址：外面播放框已经加载 / 正在播的同一路地址优先复用
      // （同 URL 走浏览器缓存 / blob 本地内存，不重复请求线上）；匹配不上才用原始直链，最后兜底本地代理。
      const outerVsrc = () => {
        const out = [];
        try {
          document.querySelectorAll('video').forEach((v) => {
            if (v.closest && v.closest('[data-dylib-pick]')) return;
            const u = v.currentSrc || v.src || v.getAttribute('src') || '';
            if (u && out.indexOf(u) < 0) out.push(u);
          });
        } catch (e) {}
        return out;
      };
      const nVideoMat = imgs.filter((y) => y.kind === 'video').length;
      const sameHost = (a, b) => {
        try { return /^https?:/i.test(a) && (new URL(a).host === new URL(b).host); } catch (e) { return false; }
      };
      const vurls = (x) => {
        if (!x || x.kind !== 'video') return [];
        const out = [];
        const os = outerVsrc();
        const px0 = x.proxy ? (/^https?:/i.test(x.proxy) ? x.proxy : API + x.proxy) : '';
        os.forEach((u) => {
          const hit = (x.src && u === x.src) || (px0 && u === px0);
          // 只有一条视频素材时，外面正在播的那路就是这个素材（blob 本地源 / 同 CDN 主机）
          const solo = nVideoMat === 1 && (/^blob:/i.test(u) || sameHost(u, x.src));
          if ((hit || solo) && out.indexOf(u) < 0) out.push(u);
        });
        if (x.src && /^https?:/i.test(x.src) && out.indexOf(x.src) < 0) out.push(x.src);
        if (px0 && out.indexOf(px0) < 0) out.push(px0);
        return out;
      };
      const mask = document.createElement('div');
      mask.dataset.dylibPick = '1';
      Object.assign(mask.style, {
        position: 'fixed', inset: '0', zIndex: '2147483001',
        background: 'rgba(0,0,0,.72)', display: 'flex', alignItems: 'center',
        justifyContent: 'center', padding: '18px', fontFamily: F,
      });
      const box = document.createElement('div');
      Object.assign(box.style, {
        width: 'min(760px, 95vw)', maxHeight: '86vh', background: '#1b1b1f',
        border: '1px solid #33333a', borderRadius: '12px', display: 'flex',
        flexDirection: 'column', overflow: 'hidden',
        boxShadow: '0 24px 70px rgba(0,0,0,.6)', color: '#fff',
      });

      const head = document.createElement('div');
      Object.assign(head.style, {
        padding: '13px 16px', borderBottom: '1px solid #2c2c33', flex: 'none',
      });
      const t1 = document.createElement('div');
      t1.style.cssText = 'font-size:14px;font-weight:600;display:flex;align-items:center;gap:8px';
      const t1a = document.createElement('span');
      t1a.textContent = '图文作品 · 共 ' + imgs.length + ' 张素材';
      // 格子小看不清是常态：明写一句「点 ⤢ 放大」，别让人自己摸
      const t1b = document.createElement('span');
      t1b.textContent = '拖动格子可排序 · 悬停视频格可播放 · 点右下角 ⤢ 看大图';
      t1b.style.cssText = 'font-size:11px;font-weight:400;color:#7f7f8a';
      t1.append(t1a, t1b);
      const t2 = document.createElement('div');
      const desc = (pv.desc || '').trim();
      t2.textContent = desc ? (desc.length > 60 ? desc.slice(0, 60) + '…' : desc) : '勾选要归档的素材（默认全选）';
      t2.style.cssText = 'font-size:12px;color:#9a9aa3;margin-top:4px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap';
      head.appendChild(t1);
      head.appendChild(t2);

      const body = document.createElement('div');
      Object.assign(body.style, {
        padding: '12px 16px', overflowY: 'auto', flex: '1 1 auto',
        display: 'grid', gap: '10px',
        gridTemplateColumns: 'repeat(auto-fill, minmax(126px, 1fr))',
        // 弹层被窗口高度压矮时，grid 默认会把行轨道一起压扁，而格子的高度是
        // aspect-ratio 算出来的、压不动 —— 结果第 2 行顶上来跟第 1 行叠在一起。
        // 行高按内容走、行不拉伸，溢出交给 overflowY 滚动。
        gridAutoRows: 'max-content', alignContent: 'start',
      });

      const cells = [];
      imgs.forEach((x) => {
        const cell = document.createElement('label');
        Object.assign(cell.style, {
          // 3:4 竖版格子：抖音图文九成是竖图，方形格会把上下裁掉一大截
          position: 'relative', aspectRatio: '3 / 4', borderRadius: '8px',
          overflow: 'hidden', background: '#26262c', cursor: 'pointer',
          border: '2px solid transparent', boxSizing: 'border-box', display: 'block',
        });
        const im = document.createElement('img');
        im.src = x.cover || '';
        im.loading = 'lazy';
        im.draggable = false;
        // contain 不裁：横图上下留点黑边，但整张构图能一眼看全（要看细节再点放大）
        im.style.cssText = 'width:100%;height:100%;object-fit:contain;display:block';
        im.onerror = () => { im.style.display = 'none'; };
        cell.appendChild(im);
        // 视频素材：鼠标移上来直接播放（静音循环），移开暂停回到封面
        const gUrls = (x.kind === 'video') ? vurls(x) : [];
        if (gUrls.length) {
          const gv = document.createElement('video');
          gv.muted = true; gv.loop = true; gv.playsInline = true; gv.preload = 'none';
          gv.setAttribute('playsinline', ''); gv.setAttribute('webkit-playsinline', '');
          gv.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;object-fit:contain;' +
            'display:none;background:#000;pointer-events:none';
          let gTry = 0;
          gv.addEventListener('error', () => {
            gTry += 1;
            if (gTry < gUrls.length) {
              gv.src = gUrls[gTry];
              if (gv.style.display !== 'none') { try { gv.currentTime = 0; } catch (err) {} gv.play().catch(() => {}); }
            } else {
              gv.style.display = 'none';
              if (!im.naturalWidth) im.style.display = '';
            }
          });
          gv.addEventListener('loadeddata', () => { if (gv.style.display !== 'none') im.style.display = 'none'; });
          cell.appendChild(gv);
          cell.addEventListener('mouseenter', () => {
            if (!gv.getAttribute('src')) gv.src = gUrls[0];
            gv.style.display = 'block';
            try { gv.currentTime = 0; } catch (err) {}
            gv.play().catch(() => {});
          });
          cell.addEventListener('mouseleave', () => {
            gv.pause();
            gv.style.display = 'none';
            im.style.display = '';
          });
        }
        if (x.kind === 'video') {
          const v = document.createElement('b');
          v.textContent = '视频';
          v.style.cssText = 'position:absolute;left:4px;bottom:4px;font-size:10px;' +
            'font-weight:600;background:rgba(254,44,85,.92);color:#fff;padding:1px 5px;' +
            'border-radius:4px;line-height:16px';
          cell.appendChild(v);
        }
        const no = document.createElement('i');
        no.textContent = String(x.i + 1);
        no.style.cssText = 'position:absolute;left:4px;top:4px;font-style:normal;' +
          'font-size:10px;background:rgba(0,0,0,.62);color:#fff;padding:1px 5px;' +
          'border-radius:4px;line-height:16px';
        cell.appendChild(no);
        const tick = document.createElement('span');
        tick.textContent = '✓';
        Object.assign(tick.style, {
          position: 'absolute', right: '4px', top: '4px', width: '18px', height: '18px',
          borderRadius: '50%', background: '#fe2c55', color: '#fff', fontSize: '12px',
          display: 'grid', placeItems: 'center', lineHeight: '18px',
        });
        cell.appendChild(tick);
        // 放大按钮：鼠标移到格子上才出现，不跟"视频"标（左下）抢地方
        const zbtn = document.createElement('b');
        zbtn.textContent = '⤢';
        zbtn.title = '放大看这张';
        Object.assign(zbtn.style, {
          position: 'absolute', right: '4px', bottom: '4px', width: '20px',
          height: '20px', borderRadius: '5px', background: 'rgba(0,0,0,.66)',
          color: '#fff', fontSize: '12px', fontWeight: '600', display: 'none',
          placeItems: 'center', lineHeight: '20px', cursor: 'zoom-in',
        });
        zbtn.onclick = (e) => {
          e.preventDefault();
          e.stopPropagation();          // 别把点击顺带当成一次勾选
          openViewer(x.i);
        };
        cell.appendChild(zbtn);
        cell.addEventListener('mouseenter', () => { zbtn.style.display = 'grid'; });
        cell.addEventListener('mouseleave', () => { zbtn.style.display = 'none'; });
        // 双击也放大。两次 click 各 toggle 一次、净效果还是原样，只是边框闪一下
        cell.addEventListener('dblclick', (e) => {
          e.preventDefault();
          openViewer(x.i);
        });
        cell._i = x.i;
        cell._tick = tick;
        cell._no = no;
        cells.push(cell);
        body.appendChild(cell);
      });

      // 拖动格子重新排序（只拖动超过 6px 才算拖，普通点击仍是勾选/取消）。
      // 排完的顺序就是归档顺序：开始归档时按 DOM 顺序把选中的序号传给后端。
      let suppressClick = false;
      let drag = null;
      const bodyOrder = () => [...body.querySelectorAll(':scope > label')];
      const syncOrderBadges = () => {
        bodyOrder().forEach((c, idx) => { if (c._no) c._no.textContent = String(idx + 1); });
      };
      // 拖动中节点会被 insertBefore 换位置（Chrome 会丢 pointer capture），所以 move/up 挂在 document 上
      const onDragMove = (e) => {
        const d = drag;
        if (!d || e.pointerId !== d.pid) return;
        const cell = d.cell;
        if (!d.moved) {
          if (Math.abs(e.clientX - d.x0) < 6 && Math.abs(e.clientY - d.y0) < 6) return;
          d.moved = true;
          cell.style.opacity = '0.78';
          cell.style.outline = '2px dashed #fe2c55';
        }
        e.preventDefault();
        const prevPE = cell.style.pointerEvents;
        cell.style.pointerEvents = 'none';
        const elAt = document.elementFromPoint(e.clientX, e.clientY);
        cell.style.pointerEvents = prevPE || '';
        const tgt = elAt && elAt.closest ? elAt.closest('label') : null;
        if (!tgt || tgt === cell || tgt.parentNode !== body) return;
        const r = tgt.getBoundingClientRect();
        const before = (e.clientY < r.top + r.height / 2) ||
          (Math.abs(e.clientY - (r.top + r.height / 2)) < r.height * 0.2 && e.clientX < r.left + r.width / 2);
        body.insertBefore(cell, before ? tgt : tgt.nextSibling);
        syncOrderBadges();
      };
      const onDragEnd = (e) => {
        const d = drag;
        if (!d || (e && e.pointerId != null && d.pid != null && e.pointerId !== d.pid)) return;
        drag = null;
        document.removeEventListener('pointermove', onDragMove, true);
        document.removeEventListener('pointerup', onDragEnd, true);
        document.removeEventListener('pointercancel', onDragEnd, true);
        const cell = d.cell;
        if (d.moved) {
          suppressClick = true;
          setTimeout(() => { suppressClick = false; }, 80);
        }
        cell.style.opacity = '';
        cell.style.outline = '';
      };
      cells.forEach((cell) => {
        cell.addEventListener('pointerdown', (e) => {
          if (e.button !== 0 || drag) return;
          const tg = e.target;
          if (tg && tg.closest && tg.closest('b') && tg.closest('b').textContent === '⤢') return;
          drag = { cell, x0: e.clientX, y0: e.clientY, moved: false, pid: e.pointerId };
          document.addEventListener('pointermove', onDragMove, true);
          document.addEventListener('pointerup', onDragEnd, true);
          document.addEventListener('pointercancel', onDragEnd, true);
        });
      });

      const foot = document.createElement('div');
      Object.assign(foot.style, {
        padding: '11px 16px', borderTop: '1px solid #2c2c33', flex: 'none',
        display: 'flex', alignItems: 'center', gap: '8px',
      });
      const mkBtn = (text, bg, color) => {
        const b = document.createElement('button');
        b.textContent = text;
        Object.assign(b.style, {
          height: '30px', padding: '0 12px', borderRadius: '7px', border: '0',
          background: bg, color: color, fontSize: '12px', cursor: 'pointer',
          fontFamily: F,
        });
        return b;
      };
      const bAll = mkBtn('全选', '#2f2f36', '#e6e6e6');
      const bNone = mkBtn('全不选', '#2f2f36', '#e6e6e6');
      const sum = document.createElement('span');
      sum.style.cssText = 'font-size:12px;color:#9a9aa3;margin-left:4px';
      const grow = document.createElement('span');
      grow.style.cssText = 'flex:1 1 auto';
      const bCancel = mkBtn('取消', '#2f2f36', '#e6e6e6');
      const bGo = mkBtn('开始归档', '#fe2c55', '#fff');
      foot.append(bAll, bNone, sum, grow, bCancel, bGo);

      box.append(head, body, foot);
      mask.appendChild(box);

      const paint = () => {
        cells.forEach((c) => {
          const on = sel.has(c._i);
          c.style.borderColor = on ? '#fe2c55' : 'transparent';
          c.style.opacity = on ? '1' : '.45';
          c._tick.style.display = on ? 'grid' : 'none';
        });
        sum.textContent = '已选 ' + sel.size + ' / ' + imgs.length;
        bGo.disabled = sel.size === 0;
        bGo.style.opacity = sel.size ? '1' : '.45';
        bGo.style.cursor = sel.size ? 'pointer' : 'default';
      };

      let done = false;
      let viewerEl = null;         // 当前放大层（没开就是 null）
      let viewerNav = null;        // {prev, next}：放大层的翻页
      function closeViewer() {
        if (!viewerEl) return;
        viewerEl.querySelectorAll('video').forEach((v) => { try { v.pause(); } catch (err) {} });
        viewerEl.remove();
        viewerEl = null;
        viewerNav = null;
      }
      const close = (val) => {
        if (done) return;
        done = true;
        closeViewer();             // 挑图层收掉，放大层一并收
        document.removeEventListener('keydown', onKey, true);
        mask.remove();
        resolve(val);
      };
      const onKey = (e) => {
        if (e.key === 'Escape') {
          e.preventDefault(); e.stopPropagation();
          if (viewerEl) { closeViewer(); return; }   // 先只关放大层，挑图层留着
          close(false);
          return;
        }
        if (!viewerEl || !viewerNav) return;
        if (e.key === ' ' || e.code === 'Space') {
          // 视频素材：空格 播放/暂停（别让页面跟着滚动 / 别去点到底下的勾选格）
          const vv2 = viewerEl.querySelector('video');
          if (vv2 && vv2.style.display !== 'none') {
            e.preventDefault(); e.stopPropagation();
            try { if (vv2.paused) vv2.play().catch(() => {}); else vv2.pause(); } catch (err) {}
          }
          return;
        }
        if (e.key === 'ArrowLeft') { e.preventDefault(); e.stopPropagation(); viewerNav.prev(); }
        else if (e.key === 'ArrowRight') { e.preventDefault(); e.stopPropagation(); viewerNav.next(); }
      };
      document.addEventListener('keydown', onKey, true);

      cells.forEach((c) => {
        c.addEventListener('click', (e) => {
          e.preventDefault();
          if (suppressClick) { suppressClick = false; return; }
          if (sel.has(c._i)) sel.delete(c._i); else sel.add(c._i);
          paint();
        });
      });
      bAll.onclick = () => { imgs.forEach((x) => sel.add(x.i)); paint(); };
      bNone.onclick = () => { sel.clear(); paint(); };
      bCancel.onclick = () => close(false);
      bGo.onclick = () => {
        if (!sel.size) return;
        // 按当前格子顺序（拖拽排序后的顺序）取选中的序号
        const ordered = bodyOrder().map((c) => c._i).filter((i) => sel.has(i));
        const origAll = ordered.length === imgs.length && ordered.every((v, k) => v === imgs[k].i);
        // 全选且没改过顺序 → 返回 null（后端「不传 pick = 全要」）；改过顺序就按顺序数组传
        close(origAll ? null : ordered);
      };

      /* ---------- 单图放大层 ----------
         格子只有一百多像素，构图和字都看不清是常态，所以给一层全屏查看：
         · 滚轮缩放（1x~6x）、放大后拖动平移、双击 1x ↔ 2.5x
         · ← → 翻页，顶上显示「第几张 / 共几张」
         · 图源是 preview 给的 cover（= 接口的原始图地址），不是那张小缩略图
         · Esc 只关这一层，挑图层留着；顶上还能直接改「这张要不要」 */
      // 当前格子顺序对应的素材（拖拽排序后放大层翻页也按新顺序走）
      const orderedImgs = () => bodyOrder()
        .map((c) => imgs.find((x) => x.i === c._i)).filter(Boolean);
      function openViewer(start) {
        closeViewer();
        let cur = orderedImgs();
        const n = cur.length || imgs.length;
        if (!n) return;
        let k = cur.findIndex((x) => x.i === start);
        if (k < 0) k = 0;

        const vm = document.createElement('div');
        vm.dataset.dylibPick = '1';
        Object.assign(vm.style, {
          position: 'fixed', inset: '0', zIndex: '2147483006',
          background: 'rgba(0,0,0,.94)', display: 'flex', flexDirection: 'column',
          fontFamily: F, color: '#fff',
        });

        const vh = document.createElement('div');
        Object.assign(vh.style, {
          display: 'flex', alignItems: 'center', gap: '10px',
          padding: '10px 14px', flex: 'none',
        });
        const vIdx = document.createElement('b');
        vIdx.style.cssText = 'font-size:13px;font-weight:600';
        const vKind = document.createElement('span');
        vKind.textContent = '视频素材 · 可播放预览';
        vKind.style.cssText = 'font-size:11px;color:#ffb26b;display:none';
        const vGrow = document.createElement('span');
        vGrow.style.cssText = 'flex:1 1 auto';
        const vPick = mkBtn('选中这张', '#2f2f36', '#e6e6e6');
        const vClose = mkBtn('关闭 ✕', '#2f2f36', '#e6e6e6');
        vh.append(vIdx, vKind, vGrow, vPick, vClose);

        const vs = document.createElement('div');
        Object.assign(vs.style, {
          flex: '1 1 auto', position: 'relative', overflow: 'hidden',
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          touchAction: 'none',
        });
        const vi = document.createElement('img');
        vi.decoding = 'async';
        vi.draggable = false;
        Object.assign(vi.style, {
          maxWidth: '100%', maxHeight: '100%', objectFit: 'contain',
          transformOrigin: 'center center', cursor: 'zoom-in',
          userSelect: 'none', transition: 'transform .06s linear',
        });

        // 视频素材：放大层里直接能播（带控制条、静音循环；声音可在控制条打开）
        const vv = document.createElement('video');
        vv.controls = true; vv.playsInline = true; vv.loop = true; vv.muted = true; vv.preload = 'metadata';
        vv.setAttribute('playsinline', '');
        Object.assign(vv.style, {
          display: 'none', maxWidth: '100%', maxHeight: '100%', width: 'auto', height: 'auto',
          background: '#000', borderRadius: '6px', outline: 'none', cursor: 'default',
        });
        let vvUrls = [], vvTry = 0, vvCur = -1;
        vv.addEventListener('error', () => {
          if (!vvUrls.length) return;
          vvTry += 1;
          if (vvTry < vvUrls.length) {
            vv.src = vvUrls[vvTry];
            vv.play().catch(() => {});
          } else {
            vt.textContent = '这个视频加载不出来（可能已删除或链接过期）';
          }
        });

        const mkNav = (txt, right) => {
          const b = document.createElement('button');
          b.textContent = txt;
          Object.assign(b.style, {
            position: 'absolute', top: '50%', transform: 'translateY(-50%)',
            width: '40px', height: '68px', border: '0', borderRadius: '10px',
            background: 'rgba(44,44,50,.72)', color: '#fff', fontSize: '22px',
            lineHeight: '1', cursor: 'pointer', fontFamily: F,
          });
          if (right) b.style.right = '10px'; else b.style.left = '10px';
          return b;
        };
        const vPrev = mkNav('‹', false);
        const vNext = mkNav('›', true);
        vs.append(vi, vv, vPrev, vNext);

        const vt = document.createElement('div');
        vt.textContent = '滚轮缩放 · 放大后拖动 · 双击复位 · ← → 翻页 · Esc 关闭';
        vt.style.cssText = 'flex:none;padding:8px 14px 12px;font-size:11px;' +
          'color:#8b8b95;text-align:center';

        vm.append(vh, vs, vt);
        viewerEl = vm;

        /* 缩放 / 平移状态：只在放大层内部有效，翻页即复位 */
        let z = 1, tx = 0, ty = 0;
        const apply = () => {
          vi.style.transform = 'translate(' + tx + 'px,' + ty + 'px) scale(' + z + ')';
          vi.style.cursor = z > 1 ? 'grab' : 'zoom-in';
        };
        const reset = () => { z = 1; tx = 0; ty = 0; apply(); };

        const syncPick = () => {
          const it0 = orderedImgs()[k] || imgs[k] || {};
          const on = sel.has(it0.i);
          vPick.textContent = on ? '✓ 已选中 · 点此取消' : '选中这张';
          vPick.style.background = on ? 'rgba(46,110,72,.9)' : '#2f2f36';
          vPick.style.color = on ? '#b9f6c8' : '#e6e6e6';
        };
        const show = (nk) => {
          cur = orderedImgs();
          k = (nk % n + n) % n;
          const x = cur[k] || {};
          const urls = vurls(x);
          try { vv.pause(); } catch (err) {}
          if (urls.length) {
            // 视频素材：放大层直接播放视频（不再只是封面帧）
            if (vvCur !== k) {
              vvCur = k; vvUrls = urls; vvTry = 0;
              vv.src = urls[0];
            }
            vi.style.display = 'none';
            vv.style.display = 'block';
            try { if (vv.readyState >= 1) vv.currentTime = 0; } catch (err) {}
            vv.play().catch(() => {});
            vt.textContent = '空格 播放/暂停 · ← → 翻页 · Esc 关闭';
          } else {
            vvCur = -1; vvUrls = []; vvTry = 0;
            try { vv.removeAttribute('src'); vv.load(); } catch (err) {}
            vv.style.display = 'none';
            vi.style.display = '';
            vi.src = x.cover || x.src || '';
            vt.textContent = '滚轮缩放 · 放大后拖动 · 双击复位 · ← → 翻页 · Esc 关闭';
          }
          vIdx.textContent = (k + 1) + ' / ' + n;
          vKind.style.display = x.kind === 'video' ? 'inline' : 'none';
          vPrev.style.display = n > 1 ? 'block' : 'none';
          vNext.style.display = n > 1 ? 'block' : 'none';
          reset();
          syncPick();
        };

        vi.onerror = () => { vt.textContent = '这张加载不出来（可能已删除或链接过期）'; };
        vClose.onclick = () => closeViewer();
        vPick.onclick = () => {
          const it0 = orderedImgs()[k] || imgs[k];
          if (!it0) return;
          const i = it0.i;
          if (sel.has(i)) sel.delete(i); else sel.add(i);
          paint();               // 挑图层的红框和「已选 N」立刻同步
          syncPick();
        };
        vPrev.onclick = () => show(k - 1);
        vNext.onclick = () => show(k + 1);

        vs.addEventListener('wheel', (e) => {
          const it1 = orderedImgs()[k];
          if (it1 && vurls(it1).length) return;   // 视频素材不缩放，交给播放器 / 页面
          e.preventDefault();
          const nz = Math.min(6, Math.max(1, z * (e.deltaY < 0 ? 1.18 : 1 / 1.18)));
          if (nz === 1) { tx = 0; ty = 0; }
          z = nz;
          apply();
        }, { passive: false });

        let drag = null;
        let dragged = false;          // 拖过就别把松手当成"点空白关闭"
        vs.addEventListener('pointerdown', (e) => {
          if (z <= 1) return;
          drag = { x: e.clientX - tx, y: e.clientY - ty };
          dragged = false;
          vi.style.cursor = 'grabbing';
          try { vs.setPointerCapture(e.pointerId); } catch (err) {}
        });
        vs.addEventListener('pointermove', (e) => {
          if (!drag) return;
          tx = e.clientX - drag.x;
          ty = e.clientY - drag.y;
          dragged = true;
          apply();
        });
        const endDrag = (e) => {
          if (!drag) return;
          drag = null;
          vi.style.cursor = z > 1 ? 'grab' : 'zoom-in';
          try { vs.releasePointerCapture(e.pointerId); } catch (err) {}
        };
        vs.addEventListener('pointerup', endDrag);
        vs.addEventListener('pointercancel', endDrag);
        vi.addEventListener('dblclick', (e) => {
          e.preventDefault();
          e.stopPropagation();
          if (z > 1) reset(); else { z = 2.5; apply(); }
        });
        // 点空白处关掉（点图片/按钮不算，刚拖过也不算）
        vm.addEventListener('click', (e) => {
          if (dragged) { dragged = false; return; }
          if (e.target === vm || e.target === vs) closeViewer();
        });

        viewerNav = { prev: () => show(k - 1), next: () => show(k + 1) };
        (document.body || document.documentElement).appendChild(vm);
        show(k);
      }
      mask.addEventListener('click', (e) => { if (e.target === mask) close(false); });

      (document.body || document.documentElement).appendChild(mask);
      paint();
    });
  }

  // 下一个作品（单个作品跑完，不抛异常：失败就地提示，队列继续）
  async function downloadOne(aid, pick, toAuthor) {
    try {
      // 1. 交给本地服务（服务端拉详情、挑清晰度、命名、归档、合成、入库）
      const r = await api('/api/dy/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        data: JSON.stringify({
          aweme_id: aid,
          url: location.href,
          // 图文作品里用户勾的素材序号（0 基）。不传 = 全要
          pick: (pick && pick.length) ? pick : undefined,
          // 长按选号归档：直接归到这个已有号名下（后端不按原作品作者建档）
          to_author: toAuthor || undefined,
        }),
      });
      if (!r.ok) throw new Error(r.error || '任务创建失败');
      // 2. 轮询进度（合成可能要几分钟，最长等 18 分钟）。前几次快一点，
      //    小视频通常 1～2 秒就完了，别让人盯着"下载中"干等。
      const tid = r.id;
      for (let i = 0; i < 1200; i++) {
        await sleep(i < 3 ? 450 : 900);
        const d = await api('/api/dy/download?id=' + encodeURIComponent(tid));
        if (d.state === 'done') {
          const n = (d.files || []).length;
          lastDoneId = aid;
          markSaved(aid, Object.assign({ name: (d.files || [])[0] || '', path: d.dir || '' },
            toAuthor ? { author: toAuthor } : {}));
          toast('已存入本地库' + (toAuthor ? '（存到 @' + toAuthor + '）' : ''),
            n + ' 个文件 → ' + (d.dir || '') + '\n可以直接点下一个了',
            'ok', 6000);
          return 'done';
        }
        if (d.state === 'queued') {
          const q = d.queue_pos ? '排队中（前面 ' + d.queue_pos + ' 个）' : '排队中…';
          setBtn(q, 'rgba(255,150,40,.92)', queue.length ? '队列里还有 ' + queue.length + ' 个' : '');
          if (curJob && curJob.aid === aid && curJob.msg !== q) {
            curJob.msg = q; curJob.pct = null; qpRender();
          }
          continue;
        }
        if (d.state === 'running') {
          const pct = d.total > 0 ? Math.min(100, Math.floor((d.bytes || 0) * 100 / d.total)) : null;
          setBtn('下载中… ' + (pct != null ? pct + '%' : (d.msg || '')),
            'rgba(255,150,40,.92)', queue.length ? '队列里还有 ' + queue.length + ' 个' : '');
          if (curJob && curJob.aid === aid) {
            if (pct != null && pct !== curJob.pct) curJob.pct = pct;
            if (d.msg && d.msg !== curJob.msg) curJob.msg = d.msg;
            qpRender();
          }
          continue;
        }
        if (d.state === 'error') {
          if (d.code === 'cancel') {
            toast('已取消归档', d.error || '任务已撤销', 'warn', 5000);
            return 'cancel';
          }
          // code=dup：库里已经有这一份了（同作品 id 或同内容），不是失败，单独提示
          if (d.code === 'dup') {
            const x = d.dup || {};
            const rawName = String(x.name || '');
            // 文件名第一段本来就是作者号，别再重复显示 @号
            const who = x.author && rawName.indexOf(x.author) < 0 ? '@' + x.author + ' ' : '';
            const nm = rawName.replace(/\.[a-z0-9]{2,5}$/i, '');
            const what = nm ? '《' + (nm.length > 34 ? nm.slice(0, 34) + '…' : nm) + '》' : '';
            const why = x.kind === 'content' ? '同内容文件已在库里' : '这个作品已在库里';
            const dir = String(x.path || '').replace(/[\\/][^\\/]*$/, '');
            const tail = dir.length > 46 ? '…' + dir.slice(-44) : dir;
            lastDoneId = aid;
            markSaved(aid, { name: rawName, author: x.author || toAuthor || '', path: x.path || '' });
            toast('不用重复下载：' + why, who + what + (tail ? '\n' + tail : ''),
              'warn', 7000);
            return 'dup';
          }
          throw new Error(d.error || '下载失败');
        }
        if (d.state === 'none') throw new Error('任务丢了（服务可能重启过），再点一次');
        setBtn('下载中… ' + (d.msg || ''), 'rgba(255,150,40,.92)',
          queue.length ? '队列里还有 ' + queue.length + ' 个' : '');
        // 队列面板上的「正在下」跟着服务端的消息走
        if (curJob && curJob.aid === aid && d.msg && d.msg !== curJob.msg) {
          curJob.msg = d.msg;
          qpRender();
        }
      }
      throw new Error('等待超时（18 分钟）');
    } catch (e) {
      if (curJob && curJob.aid === aid) { curJob.state = 'err'; curJob.msg = String(e.message || e); }
      qpRender();
      toast('存入失败', String(e.message || e), 'err', 8000);
      return 'err';
    }
  }

  const isQueued = (aid) => aid === curId || queue.some((x) => x.aid === aid);

  /* 挑选层串行：连点两个作品时不会叠出两层弹层（只锁「挑素材」这一段，
     下载本身照旧后台跑，不会把排队的人卡住）。 */
  let pickLock = Promise.resolve();
  function withPickLock(fn) {
    const p = pickLock.then(fn, fn);
    pickLock = p.then(() => {}, () => {});
    return p;
  }

  async function run(opts) {
    const toAuthor = String((opts && opts.toAuthor) || '');
    // 2026-12-29：当前是直播 → 不下载作品，弹「录制直播」面板（长按选了号的话把目标号带过去）
    const lv = liveNow();
    if (lv) { openLivePanel(lv, toAuthor); return; }
    const aid = await pickAwemeId();
    if (!aid) {
      toast('这里没有作品', '请在视频播放页点这个按钮', 'warn', 2600);
      return;
    }
    if (isQueued(aid)) {
      toast('已经在队列里了', '当前这个下完就轮到它', 'warn', 2600);
      return;
    }
    /* 顺序很关键：**先把素材挑完，再决定是开始下还是排队**。
       2026-11-23 用户反馈：队列里有任务时点下一个图文，弹层根本不出现、那条被静默全量下载 ——
       原因是以前只在「当前这条」挑（needPick），排队条目轮到自己时已经不再问。
       busy/curId 只在锁内改，避免两条并发都以为自己是「第一个」。 */
    const got = await withPickLock(async () => {
      if (isQueued(aid)) return { s: 'dup' };
      let pick;
      try {
        pick = await choosePick(aid);
      } catch (e) {                     // 挑素材这一层自己出错：别把按钮卡在「读取作品…」
        toast('选素材出错了', String((e && e.message) || e).slice(0, 80), 'err', 6000);
        return { s: 'cancel' };
      }
      if (pick === false) return { s: 'cancel' };
      if (busy) {                       // 正在下别的：带着已挑好的素材排队
        queue.push({ aid, pick, toAuthor });
        return { s: 'queued' };
      }
      curId = aid;
      busy = true;
      return { s: 'start', pick };
    });

    if (got.s === 'dup') {
      toast('已经在队列里了', '当前这个下完就轮到它', 'warn', 2600);
      return;
    }
    if (got.s === 'cancel') return;     // choosePick 里已经说过原因
    if (got.s === 'queued') {
      setBtn('下载中… +' + queue.length, 'rgba(255,150,40,.92)', '队列里还有 ' + queue.length + ' 个');
      toast('已排队', '当前这个下完自动接着下（队列 ' + queue.length + ' 个）', 'ok', 3000);
      qpRender();                       // 钉住展开时，面板里立刻多一行
      return;
    }

    try {
      let job = { aid, pick: got.pick, toAuthor: toAuthor };
      while (job) {
        curJob = { aid: job.aid, msg: '准备中…', state: 'running', to: job.toAuthor || '' };
        qpRender();
        if (queue.length) setBtn('下载中… +' + queue.length, 'rgba(255,150,40,.92)', '');
        await downloadOne(job.aid, job.pick, job.toAuthor);
        if (curJob && curJob.aid === job.aid) { curJob.state = 'done'; curJob.msg = '已完成'; }
        job = queue.shift() || null;
        qpRender();
        if (job) toast('接着下下一个', '队列还剩 ' + queue.length + ' 个', 'ok', 2200);
      }
      curJob = null;
      qpRender();
      showIdleBtn();                 // 刚下完那条现在是「✓ 已存本地库」
    } finally {
      busy = false;
      curId = '';
    }
  }

  /* ---------- 四颗胶囊：谁干活、能不能干 ----------
     球只负责展开/收回；当前页用不了的那颗置灰（.off），点了明说原因，
     不要静默无反应 —— 那会让人以为按钮坏了。 */
  const OFF_SAY = {
    'dylib-btn': ['这里不能存入', '打开一个作品播放页再点'],
    'dylib-frame': ['这里不能识别画面', '打开一个作品播放页再点'],
    'dylib-same': ['这里没有号可加', '到某个作者主页、或作品播放页再点'],
    'dylib-home': ['这里没有作者', '到某个作者主页、或作品播放页再点'],
  };
  let lpFired = false;          // 这一次按压已经触发长按（松手后的 click 不再当点按）
  function guard(el, fn) {
    el.addEventListener('click', () => {
      if (el === btn && lpFired) { lpFired = false; return; }   // 长按已弹选号面板
      // 灰的「✓ 已存本地库」：先判它 —— 这颗不是"点不了"，是"已经存过了"
      if (el.dataset.saved === '1') {
        if (el === btn) {
          // 现查一次：本地库刚删了这条的话，按钮要马上回到「存入本地库」
          recheckHas().then((h) => {
            if (h && h.in) {
              toast('已经在本地库里了', (h.name || '') + (h.path ? '\n' + h.path : ''), 'ok', 6000);
            } else {
              showIdleBtn();
              toast('这条已经不在本地库里了', '可能刚被删掉或移走了；要重新存的话现在再点一下', 'warn', 5000);
            }
          });
          return;
        }
        const h = hasInfo() || {};
        toast('已经在本地库里了', (h.name || '') +
          (h.path ? '\n' + h.path : ''), 'ok', 6000);
        return;
      }
      if (el.classList.contains('off')) {
        // 置暗的原因不止「这页没有」一种（比如「本地库里还没这个号」），
        // 由 mark 时写进 dataset.say1/say2，提示得说清到底缺什么
        const m = OFF_SAY[el.id] || ['这个页面用不了', ''];
        toast(el.dataset.say1 || m[0], el.dataset.say2 || m[1], 'warn', 2800);
        return;
      }
      fn();
    });
  }
  guard(btn, run);
  guard(fbtn, frameSearch);
  guard(sbtn, addToWatch);
  guard(hbtn, openLocalHome);

  /* ---------- 长按「存入本地库」= 选号归档（投给） ----------
     跟本地库批量移档的「投给…」同一个口径：主列表 = 这台机器上另外开着的作者主页 ——
       · 本地库里开着的作者页：/api/presence/open（本地库作者页自己会登记在线，纯内存）
       · 同一个浏览器里别的抖音标签页开着的作者主页：跟本地库「投给…」同一套一次性 ping
         （写 localStorage `dylib_pick_ask` → 别的抖音标签收到 storage 事件、自己在
         /user/<sec> 作者主页就回一条 `dylib_pick_here:<nonce>:<rand>`），拿 sec_uid 再经
         /api/author/same?probe=1（纯本地 SQL）反查本地库作者 key。不点时两边都不写不读。
     主列表空了就给和本地库一样的提示；下方「更多作者 ▾」才是原来的选号面板（库里最近加入
     的作者 + 搜索全部作者），默认收起。点中任何一行都 run({toAuthor})：/api/dy/import 带
     to_author，直接归到那个号名下，不按原作品作者建档、不补原号资料。点按存入不变。 */
  const PICK_ASK = 'dylib_pick_ask';
  const PICK_HERE = 'dylib_pick_here';
  const PICK_ASK_MS = 450;
  let pickEl = null, pickPing = null, pickTimer = 0;
  /* 别的抖音标签页在找「谁开着作者主页」→ 我这页在作者主页（/user/<sec>）就报个名 */
  function onPickAsk(e) {
    if (!e || e.key !== PICK_ASK || !e.newValue) return;
    let q = null;
    try { q = JSON.parse(e.newValue); } catch (err) { q = null; }
    if (!q || !q.nonce || Date.now() - (q.t || 0) > 10000) return;
    const sec = secUidOf();              // 只认作者主页路径，self / 作品页 / 推荐页都不报
    if (!sec) return;
    const m = /^(.+?)的抖音/.exec(document.title || '');
    try {
      localStorage.setItem(PICK_HERE + ':' + q.nonce + ':' + Math.random().toString(36).slice(2, 7),
        JSON.stringify({ sec: sec, nick: m ? m[1].trim() : '', t: Date.now() }));
    } catch (err) {}
  }
  /* 源页：收同一次 ping 的报名 → 反查本地库这个号是谁（纯本地 SQL）→ 重画主列表 */
  function onPickAnswer(e) {
    const st = pickPing;
    if (!st || !e || !e.key || !e.newValue) return;
    if (e.key.indexOf(PICK_HERE + ':' + st.nonce + ':') !== 0) return;
    let d = null;
    try { d = JSON.parse(e.newValue); } catch (err) { d = null; }
    if (!d || !validSec(d.sec)) return;
    if (st.done && Date.now() > st.until) {
      try { localStorage.removeItem(e.key); } catch (err) {}
      return;
    }
    if (st.keys.indexOf(e.key) < 0) st.keys.push(e.key);
    if (st.dy.indexOf(d.sec) >= 0) return;
    st.dy.push(d.sec);
    if (d.nick) st.secNick[d.sec] = d.nick;
    api('/api/author/same?probe=1&sec_uid=' + encodeURIComponent(d.sec), { timeout: 15000 })
      .then((r) => {
        const ok = !!(r && (r.ok || r.code === 'nodir') && r.author);
        st.res[d.sec] = { ok: ok, author: (r && r.author) || '', nickname: (r && r.nickname) || '' };
      })
      .catch(() => { st.res[d.sec] = { ok: false, author: '', nickname: '' }; })
      .then(() => { if (pickPing === st) paintPick(); });
    if (pickPing === st) paintPick();     // 先把「正在查本地库…」那一行画出来
  }
  try { window.addEventListener('storage', onPickAsk); } catch (e) {}
  try { window.addEventListener('storage', onPickAnswer); } catch (e) {}

  function ensurePickStyle() {
    if (document.getElementById('dylib-pick-style')) return;
    try {
      const st = document.createElement('style');
      st.id = 'dylib-pick-style';
      st.textContent = [
        '#dylib-pick{position:fixed;z-index:1000001;width:330px;max-width:calc(100vw - 16px);',
        'box-sizing:border-box;padding:12px;border-radius:14px;background:rgba(24,24,28,.98);',
        'color:#eaeaef;border:1px solid rgba(255,255,255,.12);box-shadow:0 16px 40px rgba(0,0,0,.6);',
        'overflow:hidden;font:12.5px/1.45 system-ui,"PingFang SC","Microsoft YaHei",sans-serif}',
        '#dylib-pick .dp-h{display:flex;align-items:center;gap:8px;padding:0 2px 9px;font-size:13px;',
        'font-weight:600;color:#fff}',
        '#dylib-pick .dp-h em{font-style:normal;font-weight:400;font-size:12px;color:#a9a9b3}',
        '#dylib-pick .dp-x{margin-left:auto;width:22px;height:22px;border:0;border-radius:6px;',
        'background:rgba(255,255,255,.08);color:#a9a9b3;font-size:14px;line-height:1;cursor:pointer}',
        '#dylib-pick .dp-x:hover{background:rgba(255,255,255,.16);color:#fff}',
        '#dylib-pick .dp-l{display:flex;flex-direction:column;gap:6px;max-height:206px;overflow-y:auto}',
        '#dylib-pick .dp-i{display:flex;align-items:center;gap:8px;width:100%;box-sizing:border-box;',
        'border:0;border-radius:10px;padding:9px 11px;background:rgba(255,255,255,.06);color:#eaeaef;',
        'cursor:pointer;text-align:left;font:inherit;font-size:12.5px}',
        '#dylib-pick .dp-i:hover{background:#3a3a3a}',
        '#dylib-pick .dp-i b{max-width:140px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;',
        'font-weight:600;color:#fff}',
        '#dylib-pick .dp-i i{max-width:130px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;',
        'font-style:normal;color:#a9a9b3}',
        '#dylib-pick .dp-i span{margin-left:auto;color:#8fd4c4;white-space:nowrap}',
        '#dylib-pick .dp-i[disabled]{opacity:.55;cursor:default}',
        '#dylib-pick .dp-i[disabled]:hover{background:rgba(255,255,255,.06)}',
        '#dylib-pick .dp-i[disabled] span{color:#a9a9b3}',
        '#dylib-pick .dp-e{padding:10px 6px;color:#a9a9b3;font-size:12.5px;line-height:1.7}',
        '#dylib-pick .dp-e b{color:#fff;font-weight:600}',
        '#dylib-pick .dp-morebar{display:flex;align-items:center;gap:8px;padding:9px 2px 0}',
        '#dylib-pick .dp-more{flex:none;padding:5px 10px;border-radius:8px;background:rgba(255,255,255,.08);',
        'color:#eaeaef;font-size:12px;white-space:nowrap;border:0;cursor:pointer;font-family:inherit}',
        '#dylib-pick .dp-more:hover,#dylib-pick .dp-more.on{background:#3a3a3a;color:#fff}',
        '#dylib-pick .dp-mtip{font-size:11.5px;color:#7d7d85;overflow:hidden;text-overflow:ellipsis;',
        'white-space:nowrap}',
        '#dylib-pick .dp-mbox{display:flex;flex-direction:column;gap:6px;margin-top:8px;padding-top:9px;',
        'border-top:1px solid rgba(255,255,255,.1)}',
        '#dylib-pick .dp-mbox[hidden]{display:none}',
        '#dylib-pick .dp-q{display:block;width:100%;box-sizing:border-box;height:30px;padding:0 10px;',
        'border-radius:9px;border:1px solid rgba(255,255,255,.14);background:rgba(255,255,255,.05);',
        'color:#fff;font-size:12.5px;outline:none}',
        '#dylib-pick .dp-q:focus{border-color:#fe2c55}',
        '#dylib-pick .dp-sub{padding:0 2px;color:#a9a9b3;font-size:11.5px}',
        '#dylib-pick .dp-ml{max-height:168px}',
        '#dylib-pick .dp-f{padding:9px 2px 0;color:#7d7d85;font-size:11.5px}',
      ].join('');
      (document.head || document.documentElement).appendChild(st);
    } catch (e) {}
  }
  function closePick() {
    clearTimeout(pickTimer); pickTimer = 0;
    if (pickPing) {
      const st = pickPing;
      pickPing = null;
      clearTimeout(st.timer);
      try { localStorage.removeItem(PICK_ASK); } catch (e) {}
      st.keys.forEach((k) => { try { localStorage.removeItem(k); } catch (e) {} });
    }
    if (pickEl) { try { pickEl.remove(); } catch (e) {} pickEl = null; }
  }
  function placePick() {
    if (!pickEl) return;
    const r = fab.getBoundingClientRect();
    const w = pickEl.offsetWidth || 330, h = pickEl.offsetHeight || 300;
    let left = r.left + r.width / 2 - w / 2;
    left = Math.max(8, Math.min(left, innerWidth - w - 8));
    let top = r.top - h - 12;
    if (top < 8) top = Math.min(innerHeight - h - 8, r.bottom + 12);
    pickEl.style.left = Math.round(left) + 'px';
    pickEl.style.top = Math.round(Math.max(8, top)) + 'px';
  }
  /* 主列表：另外开着的作者主页（本地库登记 + 抖音别的标签 ping 回来的） */
  function paintPick() {
    const st = pickPing;
    if (!st || !pickEl) return;
    const lEl = pickEl.querySelector('#dpL'), cnt = pickEl.querySelector('#dpCnt');
    if (!lEl) return;
    if (!st.localDone || !st.pingDone) {
      lEl.innerHTML = '<div class="dp-e">正在找这台机器上另外开着的作者主页…</div>';
      if (cnt) cnt.textContent = '';
      return;
    }
    const rows = [], seen = Object.create(null);
    st.locals.forEach((lc) => {
      const a = String((lc && lc.author) || '');
      if (!a) return;
      const k = a.toLowerCase();
      if (seen[k]) return;
      seen[k] = 1;
      rows.push({ ok: true, author: a, nick: (lc && lc.nick) || '' });
    });
    st.dy.forEach((sec) => {
      const r = st.res[sec];
      if (!r) { rows.push({ wait: true, sec: sec, nick: st.secNick[sec] || '' }); return; }
      if (r.ok && r.author) {
        const k = String(r.author).toLowerCase();
        if (seen[k]) return;
        seen[k] = 1;
        rows.push({ ok: true, author: r.author, nick: r.nickname || st.secNick[sec] || '' });
      } else {
        rows.push({ ok: false, sec: sec, nick: st.secNick[sec] || '' });
      }
    });
    if (!rows.length) {
      lEl.innerHTML = '<div class="dp-e">没找到别的作者主页。<b>要开着作者主页</b>'
        + '（抖音上或本地库里开着的作者页都行），而且是同一个浏览器；'
        + '刚打开的那个可能还没加载完，稍等一下或再点一次长按。'
        + '也可以点下面的「更多作者」从库里所有作者中选。</div>';
      if (cnt) cnt.textContent = '共 0 个';
      placePick();
      return;
    }
    lEl.innerHTML = rows.map((r) => {
      if (r.wait) {
        return '<button type="button" class="dp-i" disabled><b>' + escHtml(r.nick || '抖音作者主页')
          + '</b><i></i><span>正在查本地库…</span></button>';
      }
      if (!r.ok) {
        return '<button type="button" class="dp-i" disabled><b>' + escHtml(r.nick || '抖音作者主页')
          + '</b><i>抖音上开着的作者主页</i><span>库里还没有这个号</span></button>';
      }
      return '<button type="button" class="dp-i" data-dpa="' + escHtml(r.author) + '">'
        + '<b>' + escHtml(r.nick || r.author) + '</b><i>' + escHtml(r.author) + '</i>'
        + '<span>投过去</span></button>';
    }).join('');
    if (cnt) cnt.textContent = '共 ' + rows.length + ' 个';
    placePick();
  }
  /* 「更多作者」展开区（原来的选号面板）：库里最近加入的作者 + 搜索 */
  function paintPickMore() {
    const st = pickPing;
    if (!st || !pickEl) return;
    const lEl = pickEl.querySelector('#dpMoreL'), sub = pickEl.querySelector('#dpSub');
    if (!lEl) return;
    const q = (st.moreQ || '').trim();
    if (sub) sub.textContent = q ? ('搜索「' + q + '」') : '最近加入的作者';
    if (st.moreErr) {
      lEl.innerHTML = '<div class="dp-e">读取作者失败：' + escHtml(st.moreErr) + '</div>';
    } else if (st.moreMres === null) {
      lEl.innerHTML = '<div class="dp-e">正在读取作者…</div>';
    } else {
      const items = st.moreMres || [];
      lEl.innerHTML = items.length ? items.map((a) => {
        const au = String((a && a.author) || '');
        if (!au) return '';
        return '<button type="button" class="dp-i" data-dpa="' + escHtml(au) + '">'
          + '<b>' + escHtml(a.nickname || au) + '</b><i>' + escHtml(au) + '</i>'
          + '<span>投过去</span></button>';
      }).join('') : '<div class="dp-e">'
        + (q ? '没找到匹配「' + escHtml(q) + '」的作者' : '库里还没有作者') + '</div>';
    }
    placePick();
  }
  function pickMoreLoad() {
    const st = pickPing;
    if (!st || !pickEl) return;
    const q = (st.moreQ || '').trim();
    const seq = ++st.moreSeq;
    const url = '/api/authors?limit=' + (q ? 12 : 8) + '&sort=' + (q ? 'n' : 'added')
      + (q ? '&q=' + encodeURIComponent(q) : '');
    st.moreMres = null;
    st.moreErr = '';
    paintPickMore();
    api(url, { timeout: 8000 })
      .then((d) => {
        if (pickPing !== st || st.moreSeq !== seq) return;
        st.moreMres = (d && d.items) || [];
        paintPickMore();
      })
      .catch((e) => {
        if (pickPing !== st || st.moreSeq !== seq) return;
        st.moreMres = [];
        st.moreErr = String((e && e.message) || e);
        paintPickMore();
      });
  }
  function openPickPanel() {
    if (!(awemeId() || '')) { toast('这里没有作品', '请在作品播放页长按', 'warn', 2600); return; }
    closePick();
    ensurePickStyle();
    const el = document.createElement('div');
    el.id = 'dylib-pick';
    el.innerHTML = '<div class="dp-h">投给哪个主页<em id="dpCnt"></em>'
      + '<button class="dp-x" type="button" title="关闭">×</button></div>'
      + '<div class="dp-l" id="dpL"><div class="dp-e">正在找这台机器上另外开着的作者主页…</div></div>'
      + '<div class="dp-morebar"><button class="dp-more" id="dpMore" type="button">更多作者 ▾</button>'
      + '<span class="dp-mtip" id="dpMtip">库里最近加入的作者 / 搜索作者</span></div>'
      + '<div class="dp-mbox" id="dpBox" hidden>'
      + '<input class="dp-q" type="text" placeholder="搜索作者：抖音号 / 昵称 / 作者名" autocomplete="off" spellcheck="false">'
      + '<div class="dp-sub" id="dpSub">最近加入的作者</div>'
      + '<div class="dp-l dp-ml" id="dpMoreL"><div class="dp-e">正在读取作者…</div></div>'
      + '</div>'
      + '<div class="dp-f">只选号归档（不按原作品作者建档）；点按存入照旧</div>';
    document.documentElement.appendChild(el);
    pickEl = el;
    const st = {
      nonce: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      keys: [], dy: [], res: {}, secNick: {},
      locals: [], localDone: false, pingDone: false, done: false, until: 0, timer: 0,
      more: false, moreQ: '', moreMres: null, moreErr: '', moreSeq: 0,
    };
    pickPing = st;
    placePick();
    // 1) 本地库里开着的作者页（本地库作者页自己登记，不用这边 ping）
    api('/api/presence/open', { timeout: 4000 })
      .then((d) => { st.locals = (d && d.items) || []; })
      .catch(() => { st.locals = []; })
      .then(() => { st.localDone = true; if (pickPing === st) paintPick(); });
    setTimeout(() => {
      if (pickPing === st && !st.localDone) { st.localDone = true; paintPick(); }
    }, 4000);
    // 2) 同一个浏览器里别的抖音标签页开着的作者主页：一次性 ping（跟本地库「投给…」同套）
    st.timer = setTimeout(() => {
      st.pingDone = true;
      if (pickPing !== st) return;
      st.done = true;
      st.until = Date.now() + 3000;       // 3 秒内晚到的回执照样补进列表
      paintPick();
    }, PICK_ASK_MS);
    try {
      localStorage.setItem(PICK_ASK, JSON.stringify({ nonce: st.nonce, t: Date.now() }));
    } catch (e) { st.pingDone = true; }

    el.addEventListener('click', (e) => {
      if (e.target.closest('.dp-x')) { closePick(); return; }
      if (e.target.closest('#dpMore')) {
        st.more = !st.more;
        const box = el.querySelector('#dpBox'), btn = el.querySelector('#dpMore');
        const tip = el.querySelector('#dpMtip');
        if (box) box.hidden = !st.more;
        if (btn) {
          btn.textContent = st.more ? '收起作者 ▴' : '更多作者 ▾';
          btn.classList.toggle('on', st.more);
        }
        if (tip) tip.textContent = st.more ? '点击一行就投过去' : '库里最近加入的作者 / 搜索作者';
        placePick();
        if (st.more) {
          const qi = el.querySelector('.dp-q');
          if (qi) { try { qi.focus(); } catch (err) {} }
          if (st.moreMres === null && !st.moreErr) pickMoreLoad();
        }
        return;
      }
      const b = e.target.closest('[data-dpa]');
      if (!b || b.disabled) return;
      const au = b.dataset.dpa;
      closePick();
      run({ toAuthor: au });
    });
    const qEl = el.querySelector('.dp-q');
    if (qEl) {
      qEl.addEventListener('input', () => {
        if (pickPing !== st) return;
        st.moreQ = qEl.value || '';
        clearTimeout(pickTimer);
        pickTimer = setTimeout(() => { if (pickPing === st && st.more) pickMoreLoad(); }, 220);
      });
      qEl.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          clearTimeout(pickTimer);
          if (pickPing === st) pickMoreLoad();
        }
      });
    }
  }
  let lpTimer = 0, lpX = 0, lpY = 0;
  btn.addEventListener('pointerdown', (e) => {
    if (e.button != null && e.button !== 0) return;
    if (btn.classList.contains('off') || btn.dataset.saved === '1') return;
    lpFired = false;
    lpX = e.clientX; lpY = e.clientY;
    clearTimeout(lpTimer);
    lpTimer = setTimeout(() => { lpTimer = 0; lpFired = true; openPickPanel(); }, 520);
  });
  btn.addEventListener('pointermove', (e) => {
    if (!lpTimer) return;
    if (Math.abs(e.clientX - lpX) + Math.abs(e.clientY - lpY) > 10) {
      clearTimeout(lpTimer); lpTimer = 0;
    }
  });
  ['pointerup', 'pointercancel', 'pointerleave'].forEach((ev) => {
    btn.addEventListener(ev, () => { if (lpTimer) { clearTimeout(lpTimer); lpTimer = 0; } });
  });
  document.addEventListener('pointerdown', (e) => {
    if (!pickEl) return;
    if (pickEl.contains(e.target)) return;
    if (e.target.closest && e.target.closest('#dylib-fab')) return;
    closePick();
  }, true);
  document.addEventListener('keydown', (e) => {
    if (!pickEl) return;
    if (e.key === 'Escape') { e.stopPropagation(); closePick(); }
  }, true);

  function setFBtn(txt, bg) {
    fbtn.textContent = txt || FRAME_LABEL;
    fbtn.style.background = bg || C_FRAME;
  }
  function setSBtn(txt, bg) {
    sbtn.textContent = txt || SAME_LABEL;
    sbtn.style.background = bg || C_SAME;
  }
  function setHBtn(txt, bg) {
    hbtn.textContent = txt || HOME_LABEL;
    hbtn.style.background = bg || C_HOME;
  }

  /* 每颗胶囊各判各的（2026-11-21 修正）
     —— 以前是「整页只有一种身份」：先看 /user/ 就当中主页，另两颗一律置灰。
     可实际从作者主页里点开作品，地址是 `/user/<sec>?modal_id=<id>`：pathname 一个字
     没变，视频已经在放了，但「存入本地库 / 识别画面」还是灰的 —— 用户看到的就是
     「展开后进入播放页，另外两个按不动」。同一坑还有 `/discover?modal_id=`。

     现在的口径（三条互不干扰）：
       · 有作品在放（`awemeId()` 认 /video|note|slides/<id> 和 ?modal_id=）→ 存入 / 识别画面 亮
       · 能取到作者（主页路径，或作品页详情里那条 /user/ 链接）→ 找同源号 / 本地主页 亮
       · 作品页即便 DOM 没捞到作者也亮：点下去按作品 id 查一次线上详情兜底（v2.1）
       · 一样都用不了就整组不显示（抖音首页 / 搜索页 / 消息页） */
  let pSig = '';
  const secCache = { key: '', val: '' };      // 作品页要扫一遍 DOM 找 /user/ 链接，别每 300ms 扫
  /* aid → sec_uid：只有「点过一次本地主页、按作品 id 问过一次线上详情」才会有值。
     「未知」状态的按钮点一次之后，下一帧就被当成"认得出作者"（已知亮色）。 */
  const secById = Object.create(null);
  function capsNow() {
    const lv = liveNow();
    const byPath = !lv && /\/(?:video|note|slides)\/(\d+)/.test(location.pathname);
    const vid = lv ? '' : (awemeId() || '');
    const onUser = !lv && /^\/user\//.test(location.pathname);
    // 主页上满屏都是别人的 /user/ 链接，只在「有作品在放」或「本来就是主页路径」时才去捞，
    // 免得首页/搜索页被推荐卡片带出一个作者、整组球莫名冒出来
    let sec = '';
    if (lv) {
      // 直播：不碰页面播放器残留的上一条作品作者；主播 sec 只认卡片 props / 直播页作者链接 / 录过记下的
      sec = liveSecOf(lv);
    } else if (onUser) {
      sec = secUidFromDom();                  // 主页：直接从地址抄，零成本
    } else if (byPath) {
      // 作品页（/video|note|slides/<id>）：详情区是异步渲染的，这次没捞到就下次再捞
      // （捞到了才缓存）。**只在真作品页路径上捞** —— `/discover?modal_id=` 那种
      // 满屏推荐卡的页面，扫出来的可能是别人的号，不能拿去当这条作品的作者。
      if (secCache.key !== vid || !secCache.val) {
        secCache.key = vid;
        secCache.val = secUidFromDom();
      }
      sec = secCache.val;
    }
    // 播放器对象里的 authorInfo.secUid —— 推荐页 / `/user/self` 喜欢列表的**主要**来源。
    // 精确到「当前在播那一条」，不像全页扫 /user/ 链接那样会认错人，也不需要线上请求。
    // 直播时整块跳过（播放器对象可能是上一条作品的残留）。
    if (!sec && !lv) sec = mediaSec();
    // 点过一次「本地主页」、按作品 id 查到过 sec → 已经算"认得出作者"了，
    // 之后按已知色亮、也不再重复请求线上（用户口径：点一次有了判定就改色）
    if (!sec && vid && secById[vid] && validSec(secById[vid].sec)) sec = secById[vid].sec;
    // 最后一道：抖音自己的作者面板正开着（点作者头像弹出，含作者资料 + 作品列表）。
    // 那块区域只属于一个作者，读它里面的 /user/<sec> 是精确的 —— 推荐页、`/user/self`
    // 的喜欢列表就是靠这条从「琥珀·不知道」直接变成「已知」。纯 DOM 读、零线上请求。
    if (!sec && vid) sec = secUidFromPanel();
    // secv 是 sec_uid 原文（sec 只是布尔）；「本地主页」要拿它去本地库反查有没有这个号
    return { vid: !!vid, sec: !!sec, secv: sec, live: lv, show: !!(vid || sec || lv) };
  }
  function paintMode() {
    const c = capsNow();
    const aid = awemeId() || '';
    const saved = !!hasInfo();
    const hSt = homeState(c);            // 'on' 已知能开 / 'unk' 不知道 / '' 确认不行
    const sig = (c.show ? 1 : 0) + '|' + (c.vid ? 1 : 0) + '|' + (c.sec ? 1 : 0) +
                '|' + (saved ? 1 : 0) + '|' + aid + '|' + hSt +
                '|' + (c.live ? 1 : 0) +
                '|' + (c.live ? (String(c.live.webRid || '') + ':' + String(c.live.roomId || '')) : '');
    if (sig !== pSig) {
      pSig = sig;
      fab.style.display = c.show ? '' : 'none';
      const mark = (el, ok, why) => {
        el.classList.toggle('off', !ok);
        el.title = ok ? (el.dataset.tip || '') : why;
      };
      // 已入库：按钮是灰的「✓ 已存本地库」，悬停给文件名/路径，
      // 点了明说「已在库里」—— 不能沿用「这里不能存入」那句（不在作品页才用那句）
      // 注意用 .saved 而不是 .off：.off 是"点不了"的半透明，已入库只是状态，要看得清
      // 直播（v3.14）：按钮是橙的「⏺ 录制直播」（录制中显示计时），由 showIdleBtn 画
      if (c.live) {
        btn.classList.remove('off');
        btn.classList.remove('saved');
        delete btn.dataset.saved;
      } else if (saved) {
        btn.classList.remove('off');
        btn.classList.add('saved');
        btn.title = savedTitle(hasInfo() || {});
      } else {
        btn.classList.remove('saved');
        mark(btn, c.vid, '只在作品播放页能存入（先点开一条作品、有画面了再点）');
      }
      mark(fbtn, c.vid, '只在作品播放页能识别画面（先点开一条作品、有画面了再点）');
      // 暗的时候要说清缺什么（点击提示直接用 say1/say2）
      if (hSt === '') {
        if (c.secv) {
          hbtn.dataset.say1 = '本地库里还没有这个号';
          hbtn.dataset.say2 = '先在抖音上把它几条作品存进本地库，再来打开本地主页';
          sbtn.dataset.say1 = '本地库里还没有这个号';
          sbtn.dataset.say2 = '先在抖音上把它几条作品存进本地库，加进待更新才点得开';
        } else {
          hbtn.dataset.say1 = '这里没有作者';
          hbtn.dataset.say2 = '到某个作者主页、或作品播放页再点';
          sbtn.dataset.say1 = '这里没有号可加';
          sbtn.dataset.say2 = '到某个作者主页、或作品播放页再点';
        }
      } else {
        delete hbtn.dataset.say1; delete hbtn.dataset.say2;
        delete sbtn.dataset.say1; delete sbtn.dataset.say2;
      }
      if (!busy) showIdleBtn();          // 文案/底色跟着「入库没入库」走
    }
    // 直播：录制计时（● 录制中 mm:ss）每帧刷新；状态切换也靠这里改按钮文案
    if (c.live && !busy) showIdleBtn();
    // 这两颗**每帧重画**（和球面点一样）：busy 不进 sig，忙完恢复默认色时
    // 得靠这里把「未知」的琥珀色刷回来
    paintArm(hbtn, hSt, C_HOME);
    paintArm(sbtn, hSt, C_SAME);
    paintDots(c, saved);                 // 球面四点：不展开也能看出四方向能不能点
    if (c.vid) probeHas();               // 没查过 / 过了 60 秒才真的发请求
    if (c.secv) probeHome(c.secv);       // 同上：库里有没有这个号（纯本地，60 秒一次）
    if (c.vid || c.secv) watchProbe();   // 右点要知道「加没加过追更」（60 秒一次）
  }
  /* 「本地主页 / 找同源号」两颗胶囊的画法：
       on  → 本色（青绿 / 紫），确定能开
       unk → 琥珀色，也能点，但点下去要按作品 id 联网查一次作者
       ''  → 半透明置灰，点不了
     **未知态不发任何线上请求**：只有真点下去（openAuthorPage）才会查。 */
  function paintArm(el, st, base) {
    el.classList.toggle('off', st === '');
    el.classList.toggle('unk', st === 'unk');
    if (el.dataset.armSt !== st) {
      el.dataset.armSt = st;
      el.style.background = st === 'unk' ? C_UNK : base;
    }
    el.title = st === 'unk'
      ? '这页认不出作者：点一下会按作品 id 查一次线上详情（要联网，稍慢）'
      : st === 'on'
        ? (el.dataset.tip || '')
        : (el.dataset.say1
            ? (el.dataset.say1 + '｜' + (el.dataset.say2 || ''))
            : (el.dataset.tip || ''));
  }
  /* 球面四方位小点：绿=可点，琥珀=能点但要联网确认，暗槽=这页点不了，
     白=已入库，黄（脉动）=正在下。
     每 300ms 的 paintMode 都会重刷（busy 不进 sig，不能只靠 sig 分支）。 */
  function paintDots(c, saved) {
    const set = (dir, state) => {
      const d = DOT[dir];
      if (!d) return;
      d.classList.toggle('on', state === 'on');
      d.classList.toggle('unk', state === 'unk');
      d.classList.toggle('saved', state === 'saved');
      d.classList.toggle('busy', state === 'busy');
    };
    const hSt = homeState(c);
    const w = isWatched(c);
    set('up', hSt);                               // 上：本地主页
    // 右：加入追更。白（saved）= 已经在待更新里（做过就不用再点），其余跟"能不能开"同门
    set('right', w === true ? 'saved' : hSt);
    set('left', c.vid ? 'on' : '');               // 左：识别画面
    if (c.live) set('down', LIVE.id && liveBusy() ? 'busy' : 'on');   // 下：录制直播
    else set('down', busy ? 'busy' : saved ? 'saved'   // 下：存入本地库
      : (c.vid ? 'on' : ''));
    paintWatchArm(w);                             // 右胶囊跟着变「✓ 已在待更新」
  }
  btn.dataset.tip = '把当前作品交给本地服务下载归档（清晰度、命名、图文挑素材都在服务端）\n' +
    '长按：投给另外开着的作者主页（或点「更多作者」选号），直接归到它名下（不按原作品作者建档）';
  fbtn.dataset.tip = '截当前这一帧，去本地库搜相似作品';
  sbtn.dataset.tip = '把这个号加进本地库首页的「待更新」队列，回头点开看新作品';
  hbtn.dataset.tip = '打开这个作者的本地主页：认得出作者时按本地库直接开；'
    + '认不出时（琥珀色）点一下会按作品 id 联网查一次';

  /* ---------- 直播录制面板（v3.14，2026-12-29） ----------
     推荐流的直播卡（.LiveLinkA）/ live.douyin.com 直播间不是作品：api_detail 查不到，
     以前点「存入本地库」会拿上一条作品残留的 media 去下 → 下到无关视频。现在认出直播就把
     下方向胶囊改成「⏺ 录制直播」，点开弹这个面板：
       · 开始录制 → POST /api/live/start {web_rid, room_id?, title?, anchor?, to_author?}
       · 轮询 GET /api/live/status?id= 显示状态 / 已录时长 / 大小
       · 停止并存入本地库 → POST /api/live/stop {id} → 后端转封装 mp4 + 按库里命名归档 + 扫描入库
       · 丢弃 → POST /api/live/stop {id, discard:true}
     录制在后端线程里跑：关面板 / 刷新页面 / 切标签都不影响；job id 记在 localStorage，
     回来还认得出在录（按钮上显示 ● 录制中 mm:ss，点它再打开面板）。 */
  const LIVE_LABEL = '⏺ 录制直播';
  const C_LIVE = 'rgba(255,102,0,.95)';
  const LIVE_POS = 'dylib_live_job';
  const LIVE = {
    id: '', state: '', elapsed: 0, bytes: 0, msg: '', anchor: '', title: '',
    webRid: '', roomId: '', error: '', files: [], dir: '', target: '',
    toAuthor: '', dur: 0, reason: '', lv: null, pollTimer: 0, dropArm: 0,
    secUid: '', res: '', resList: [], defaultRes: '', resUsed: '',
    pageRes: '', pageResLabel: '',
    probeFor: '', probeAt: 0,
    danmaku: true, dmCount: 0, dmFile: '', dmError: '',
  };
  try { const v = localStorage.getItem('dylib_live_res'); if (v) LIVE.res = String(v); } catch (e) {}
  try { const v = localStorage.getItem('dylib_live_dm'); if (v === '0') LIVE.danmaku = false; } catch (e) {}
  // 清晰度选项 = 直播间页面菜单（原画/超清/高清/标清，固定四项，高→低），和后端 /api/live/probe 一致；
  // 没探到之前也直接用这份（和真实直播间菜单同名同序，不再显示写死的「蓝光/流畅」）
  const LIVE_RES_FALLBACK = [
    { key: 'FULL_HD1', label: '原画' }, { key: 'HD1', label: '超清' },
    { key: 'SD2', label: '高清' }, { key: 'SD1', label: '标清' },
  ];
  let liveProbeBusy = false;
  let liveEl = null;

  function liveBusy() {
    return LIVE.state === 'resolving' || LIVE.state === 'recording' ||
           LIVE.state === 'stopping' || LIVE.state === 'archiving';
  }
  function liveClock(sec) {
    sec = Math.max(0, Math.floor(Number(sec) || 0));
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    const p2 = (n) => (n < 10 ? '0' : '') + n;
    return (h ? h + ':' : '') + p2(m) + ':' + p2(s);
  }
  function liveMB(b) {
    b = Number(b) || 0;
    if (b >= 1048576) return (b / 1048576).toFixed(1) + ' MB';
    return Math.round(b / 1024) + ' KB';
  }
  function liveClearId() {
    LIVE.id = '';
    try { localStorage.removeItem(LIVE_POS); } catch (e) {}
    if (LIVE.pollTimer) { clearTimeout(LIVE.pollTimer); LIVE.pollTimer = 0; }
  }
  function ensureLiveStyle() {
    if (document.getElementById('dylib-live-style')) return;
    try {
      const s = document.createElement('style');
      s.id = 'dylib-live-style';
      s.textContent = [
        '#dylib-live{position:fixed;right:24px;top:88px;z-index:2147482900;width:336px;max-width:calc(100vw - 16px);',
        'box-sizing:border-box;padding:12px 14px;border-radius:14px;background:rgba(22,22,26,.98);color:#eaeaef;',
        'border:1px solid rgba(255,255,255,.12);box-shadow:0 18px 48px rgba(0,0,0,.6);display:none;user-select:none;',
        'font:12.5px/1.55 system-ui,"PingFang SC","Microsoft YaHei",sans-serif}',
        '#dylib-live.show{display:block}',
        '#dylib-live .dl-h{display:flex;align-items:center;gap:7px;font-size:13.5px;font-weight:600;color:#fff;margin-bottom:8px}',
        '#dylib-live .dl-dot{width:9px;height:9px;border-radius:50%;background:#777;flex:none}',
        '#dylib-live .dl-dot.rec{background:#ff3b30;box-shadow:0 0 8px rgba(255,59,48,.9);animation:dylibLivePulse 1.1s ease-in-out infinite}',
        '#dylib-live .dl-dot.wait{background:#ffc83d}',
        '#dylib-live .dl-dot.ok{background:#2fe3a2}',
        '#dylib-live .dl-dot.err{background:#ff5a5a}',
        '@keyframes dylibLivePulse{0%,100%{opacity:1}50%{opacity:.35}}',
        '#dylib-live .dl-x{margin-left:auto;background:none;border:none;color:#9a9aa3;font-size:15px;cursor:pointer;padding:2px 6px;line-height:1}',
        '#dylib-live .dl-x:hover{color:#fff}',
        '#dylib-live .dl-info{color:#c7c7d0;margin-bottom:6px;word-break:break-all}',
        '#dylib-live .dl-info b{color:#fff;font-weight:600}',
        '#dylib-live .dl-info em{font-style:normal;color:#8b8b95}',
        '#dylib-live .dl-opts{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin:0 0 7px;color:#c7c7d0;font-size:12px}',
        '#dylib-live .dl-opts .dl-reslab{color:#8b8b95}',
        '#dylib-live .dl-opts .dl-resnow{color:#9ecbff;font-size:11px;white-space:nowrap}',
        '#dylib-live .dl-opts select{background:#26262c;color:#eaeaef;border:1px solid rgba(255,255,255,.18);border-radius:7px;padding:3px 6px;font:inherit;font-size:12px;outline:none}',
        '#dylib-live .dl-opts select:disabled{opacity:.5}',
        '#dylib-live .dl-opts label{display:inline-flex;align-items:center;gap:4px;cursor:pointer;white-space:nowrap}',
        '#dylib-live .dl-opts input[type=checkbox]{accent-color:#fe2c55;margin:0}',
        '#dylib-live .dl-opts label.dl-off{opacity:.5;cursor:default}',
        '#dylib-live .dl-state{font-weight:600;color:#ffd166;margin:2px 0 4px}',
        '#dylib-live .dl-state.rec{color:#ff6b5e}',
        '#dylib-live .dl-state.ok{color:#2fe3a2}',
        '#dylib-live .dl-state.err{color:#ff5a5a}',
        '#dylib-live .dl-meter{display:flex;justify-content:space-between;align-items:baseline;font-variant-numeric:tabular-nums;margin:2px 0 6px}',
        '#dylib-live .dl-meter b{font-size:20px;font-weight:700;color:#fff;letter-spacing:.5px}',
        '#dylib-live .dl-meter span{color:#9a9aa3}',
        '#dylib-live .dl-hint{color:#8b8b95;font-size:11.5px;line-height:1.55;margin-bottom:8px;word-break:break-all;white-space:pre-wrap}',
        '#dylib-live .dl-err{color:#ff7b72;font-size:11.5px;margin-bottom:8px;word-break:break-all;white-space:pre-wrap}',
        '#dylib-live .dl-btns{display:flex;gap:8px;flex-wrap:wrap}',
        '#dylib-live .dl-btn{flex:1 1 auto;min-width:96px;padding:8px 10px;border-radius:9px;border:1px solid rgba(255,255,255,.16);',
        'background:rgba(255,255,255,.08);color:#eaeaef;font-family:inherit;font-size:12.5px;font-weight:600;cursor:pointer;white-space:nowrap}',
        '#dylib-live .dl-btn:hover{background:rgba(255,255,255,.16)}',
        '#dylib-live .dl-btn.pri{background:#fe2c55;border-color:#fe2c55;color:#fff}',
        '#dylib-live .dl-btn.pri:hover{background:#ff476c}',
        '#dylib-live .dl-btn.stop{background:#ff6a00;border-color:#ff6a00;color:#fff}',
        '#dylib-live .dl-btn.stop:hover{background:#ff7d1f}',
        '#dylib-live .dl-btn.danger{border-color:rgba(255,90,90,.6);color:#ff8a8a}',
      ].join('');
      (document.head || document.documentElement).appendChild(s);
    } catch (e) {}
  }
  function buildLivePanel() {
    if (liveEl && liveEl.isConnected) return;
    ensureLiveStyle();
    const d = document.createElement('div');
    d.id = 'dylib-live';
    d.innerHTML =
      '<div class="dl-h"><span class="dl-dot" id="dlDot"></span><b>录制直播</b>' +
      '<button class="dl-x" id="dlX" title="关闭面板（录制在后台继续）">✕</button></div>' +
      '<div class="dl-info" id="dlInfo"></div>' +
      '<div class="dl-opts" id="dlOpts">' +
      '<span class="dl-reslab">清晰度</span>' +
      '<select id="dlRes" title="录制清晰度（选项与直播间页面菜单一致：原画/超清/高清/标清）"></select>' +
      '<span class="dl-resnow" id="dlResNow"></span>' +
      '<label id="dlDmLab" title="录制直播弹幕（聊天消息），按时间存成视频同目录的 _弹幕.txt。你已打开这个直播间页面时直接挂它的聊天区；没打开时会自己在后台起一个匿名小窗口收聊天消息（不带登录态，不会顶掉你正在看的直播）。"><input type="checkbox" id="dlDm"> 录制弹幕</label>' +
      '</div>' +
      '<div class="dl-state" id="dlState"></div>' +
      '<div class="dl-meter"><b id="dlTime">00:00</b><span id="dlSize"></span></div>' +
      '<div class="dl-hint" id="dlHint"></div>' +
      '<div class="dl-err" id="dlErr"></div>' +
      '<div class="dl-btns">' +
      '<button class="dl-btn pri" id="dlStart">● 开始录制</button>' +
      '<button class="dl-btn stop" id="dlStop">■ 停止并存入本地库</button>' +
      '<button class="dl-btn danger" id="dlDrop">丢弃</button>' +
      '<button class="dl-btn" id="dlClose">关闭</button>' +
      '</div>';
    (document.body || document.documentElement).appendChild(d);
    liveEl = d;
    const q = (id) => d.querySelector('#' + id);
    q('dlX').addEventListener('click', hideLivePanel);
    q('dlClose').addEventListener('click', hideLivePanel);
    q('dlStart').addEventListener('click', () => { liveStart(); });
    q('dlStop').addEventListener('click', () => { liveStop(false); });
    q('dlRes').addEventListener('change', () => {
      LIVE.res = q('dlRes').value || '';
      LIVE.resUsed = '';
      try {
        if (LIVE.res) localStorage.setItem('dylib_live_res', LIVE.res);
        else localStorage.removeItem('dylib_live_res');
      } catch (e) {}
      liveRender();               // 立刻刷新「当前：xxx」与提示里的清晰度文案（之前切了不更新）
    });
    q('dlDm').addEventListener('change', () => {
      LIVE.danmaku = !!q('dlDm').checked;
      try { localStorage.setItem('dylib_live_dm', LIVE.danmaku ? '1' : '0'); } catch (e) {}
    });
    q('dlDrop').addEventListener('click', () => {
      const b = q('dlDrop');
      if (Date.now() - LIVE.dropArm < 3000) {
        LIVE.dropArm = 0;
        b.textContent = '丢弃';
        liveStop(true);
      } else {
        LIVE.dropArm = Date.now();
        b.textContent = '再点一次确认丢弃';
        setTimeout(() => {
          if (LIVE.dropArm && Date.now() - LIVE.dropArm >= 2900 && liveEl) {
            const x = liveEl.querySelector('#dlDrop');
            if (x) x.textContent = '丢弃';
          }
        }, 3100);
      }
    });
  }
  function hideLivePanel() {
    if (liveEl) liveEl.classList.remove('show');
    if (LIVE.id && liveBusy()) {
      toast('录制仍在后台继续', '点悬浮球下方的「● 录制中 …」可再次打开面板', 'warn', 3200);
    }
  }
  function openLivePanel(lv, toAuthor) {
    ensureLiveStyle();
    buildLivePanel();
    liveWatchPageQ();
    const cur = lv || liveNow() || null;
    if (cur) LIVE.lv = cur;
    if (!LIVE.id && !liveBusy()) {
      // 没有在录的任务：按这次打开时的目标更新（上一场的结果不带给别的直播间）
      LIVE.toAuthor = String(toAuthor || '');
      if (LIVE.state && cur && cur.webRid && LIVE.webRid && cur.webRid !== LIVE.webRid) {
        LIVE.state = ''; LIVE.files = []; LIVE.dir = ''; LIVE.error = '';
        LIVE.elapsed = 0; LIVE.bytes = 0; LIVE.dur = 0; LIVE.reason = '';
        LIVE.secUid = ''; LIVE.dmFile = ''; LIVE.dmCount = 0; LIVE.dmError = ''; LIVE.resUsed = '';
        LIVE.resList = []; LIVE.probeFor = ''; LIVE.probeAt = 0;
      }
      if (cur) {
        if (cur.webRid) LIVE.webRid = cur.webRid;
        if (cur.roomId) LIVE.roomId = cur.roomId;
        if (cur.nick) LIVE.anchor = cur.nick;
        if (cur.title) LIVE.title = cur.title;
      }
    }
    liveEl.classList.add('show');
    liveRender();
    if (LIVE.id) livePoll();
    if (cur && !LIVE.id && cur.webRid && !LIVE.webRid) LIVE.webRid = cur.webRid;
    // 打开面板先探一下这间房（主播/标题/有哪些清晰度可选）；录着的时候不用探
    if (!liveBusy() && LIVE.webRid) liveProbe(cur || liveNow());
  }
  /* 探查直播间：/api/live/probe?web_rid= → 可选清晰度 + 主播资料（只查不录）。
     成功一次 30 秒内不重复探；失败不打扰用户（选择框先用四个通用档位）。 */
  async function liveProbe(lv) {
    const wr = String((lv && lv.webRid) || LIVE.webRid || '');
    if (!wr) return;
    liveRefreshPageRes();
    // 探的时候带上想看的档：用户在直播间页面上看到的当前档（默认）或自己选的档
    const pref = String(LIVE.res || LIVE.pageRes || '');
    const pkey = wr + '|' + pref;
    if (liveProbeBusy && LIVE.probeFor === pkey) return;
    if (LIVE.probeFor === pkey && LIVE.probeAt && Date.now() - LIVE.probeAt < 30000) return;
    liveProbeBusy = true;
    LIVE.probeFor = pkey;
    try {
      const d = await api('/api/live/probe?web_rid=' + encodeURIComponent(wr) +
        (pref ? '&res=' + encodeURIComponent(pref) : ''), { timeout: 25000 });
      if (LIVE.webRid && String(LIVE.webRid) !== wr) return;
      if (d && d.ok) {
        LIVE.probeAt = Date.now();
        if (Array.isArray(d.resolutions) && d.resolutions.length) LIVE.resList = d.resolutions;
        if (d.default_res) LIVE.defaultRes = String(d.default_res);
        // 有明确想要的档（自己选的，或直播间页面上的当前档）才把实际用到的档显示出来；
        // 没有任何指定时后端给的是 SSR default_resolution（和页面菜单实际选中的档不一定一致），不拿它当"当前"
        LIVE.resUsed = (pref && d.res_used) ? String(d.res_used) : '';
        if (d.anchor && !LIVE.anchor) LIVE.anchor = String(d.anchor);
        if (d.title && !LIVE.title) LIVE.title = String(d.title);
        if (d.room_id && !LIVE.roomId) LIVE.roomId = String(d.room_id);
        if (!liveBusy() && LIVE.res && LIVE.resList.length &&
            !LIVE.resList.some((x) => x.key === LIVE.res)) {
          // 上次选的档位这间房没有 → 回到这间房的默认清晰度
          LIVE.res = (LIVE.defaultRes && LIVE.resList.some((x) => x.key === LIVE.defaultRes))
            ? LIVE.defaultRes : '';
        }
        if (validSec(d.sec_uid)) {
          liveRememberSec({ webRid: wr, roomId: d.room_id || '' }, d.sec_uid, LIVE.target || '', d.anchor || '');
          if (LIVE.lv && (String(LIVE.lv.webRid) === wr || (d.room_id && String(LIVE.lv.roomId) === String(d.room_id)))) {
            LIVE.lv.secUid = d.sec_uid;
          }
        }
      }
    } catch (e) {}
    liveProbeBusy = false;
    if (liveEl) liveRender();
    try { paintMode(); } catch (e) {}
  }
  function liveResLabel(key) {
    const list = (LIVE.resList && LIVE.resList.length) ? LIVE.resList : LIVE_RES_FALLBACK;
    const it = list.find((x) => x.key === key);
    return it ? it.label : (key || '');
  }
  // 当前页是不是「这个直播间」的直播页（弹幕只在用户已打开的直播页聊天区上录；不会另开页面）
  function livePageHere(wr) {
    try {
      if (!/(^|\.)live\.douyin\.com$/i.test(location.hostname)) return false;
      return !wr || location.pathname.indexOf('/' + wr) === 0;
    } catch (e) { return false; }
  }
  /* 直播间页面播放器**当前实际选中的清晰度**名（原画/超清/高清/标清）。不在直播页 / 菜单还没渲染 → ''。
     2026-12-29 实测：页面菜单四项是 div.KJ5LucVT，选中项 color 纯白(rgb(255,255,255))，其余 0.6 透明；
     兜底读播放器控制条 .QualitySwitchNewPlugin 上的字。弹幕"默认（按直播间）"就按这个来，
     不再用 SSR 的 default_resolution（它说 HD1 超清，但页面实际刚开始播的是标清，对不上）。 */
  function livePageQuality() {
    try {
      if (!/(^|\.)live\.douyin\.com$/i.test(location.hostname)) return '';
      var ks = document.querySelectorAll('.KJ5LucVT');
      var hit = '';
      for (var i = 0; i < ks.length; i++) {
        var tx = String(ks[i].innerText || '').trim();
        if (!/^(原画|超清|高清|标清)$/.test(tx)) continue;
        var c = '';
        try { c = getComputedStyle(ks[i]).color || ''; } catch (e) {}
        var m = /rgba?\(([^)]+)\)/.exec(c);
        if (m) {
          var ps = m[1].split(',');
          var a = ps.length > 3 ? parseFloat(ps[3]) : 1;
          if (a >= 0.9) hit = tx;
        }
      }
      if (!hit) {
        var qs = document.querySelectorAll('.QualitySwitchNewPlugin, .douyin-player-controls');
        for (var j = 0; j < qs.length && !hit; j++) {
          var mt = /(原画|超清|高清|标清)/.exec(String(qs[j].innerText || ''));
          if (mt) hit = mt[1];
        }
      }
      return hit;
    } catch (e) { return ''; }
  }
  function liveResKeyOfLabel(label) {
    if (!label) return '';
    var list = (LIVE.resList && LIVE.resList.length) ? LIVE.resList : LIVE_RES_FALLBACK;
    var it = list.find(function (x) { return x.label === label; });
    if (it) return it.key;
    var f = LIVE_RES_FALLBACK.find(function (x) { return x.label === label; });
    return f ? f.key : '';
  }
  // 读一次页面当前清晰度，变了就更新 LIVE.pageRes / pageResLabel（返回是否变了）
  function liveRefreshPageRes() {
    var lab = livePageQuality();
    var key = liveResKeyOfLabel(lab);
    if (key === LIVE.pageRes && lab === LIVE.pageResLabel) return false;
    LIVE.pageRes = key;
    LIVE.pageResLabel = lab;
    return true;
  }
  let liveQTimer = 0;
  function liveWatchPageQ() {
    if (liveQTimer) return;
    liveQTimer = setInterval(function () {
      try {
        if (!liveEl || !liveEl.classList.contains('show')) return;
        if (liveRefreshPageRes() && !liveBusy()) liveRender();
      } catch (e) {}
    }, 1200);
  }
  function liveRender() {
    if (!liveEl) return;
    const q = (id) => liveEl.querySelector('#' + id);
    const st = LIVE.state || '';
    const busyNow = liveBusy();
    liveRefreshPageRes();
    const cur = LIVE.lv || {};
    const anchor = LIVE.anchor || cur.nick || '';
    const title = LIVE.title || cur.title || '';
    const wr = LIVE.webRid || cur.webRid || '';
    let info = '';
    if (anchor) info += '<b>@' + escHtml(anchor) + '</b>';
    if (title) info += (info ? ' · ' : '') + escHtml(title);
    if (wr) info += (info ? '<br>' : '') + '<em>直播间 ' + escHtml(wr) + '</em>';
    if (LIVE.toAuthor && !LIVE.id) info += (info ? ' · ' : '') + '<em>投给 @' + escHtml(LIVE.toAuthor) + '</em>';
    q('dlInfo').innerHTML = info || '<em>直播间信息稍后由本地服务补全</em>';

    // 清晰度下拉 + 录制弹幕勾选：选项与直播间页面菜单一致（原画/超清/高清/标清，固定四项）；
    // 第一项是「默认（按直播间）」——不再写死某间房的默认清晰度名；切换后由 dlResNow 实时显示已选哪档
    const base = (LIVE.resList && LIVE.resList.length) ? LIVE.resList : LIVE_RES_FALLBACK;
    const sel = q('dlRes');
    // 默认项的括号里写「直播间页面当前实际选中的那档」（能读到页面时）；读不到才省略
    const dfltLabel = LIVE.pageResLabel || '';
    const dftTxt = '默认（按直播间' + (dfltLabel ? '：' + dfltLabel : '') + '）';
    const osig = base.map((x) => x.key + ':' + x.label).join('|') + '|' + dftTxt;
    if (sel.dataset.sig !== osig) {
      sel.dataset.sig = osig;
      sel.innerHTML = '<option value="">' + escHtml(dftTxt) + '</option>' +
        base.map((x) => '<option value="' + escHtml(x.key) + '">' + escHtml(x.label) + '</option>').join('');
    }
    let wantRes = LIVE.res || '';
    if (wantRes && !base.some((x) => x.key === wantRes)) wantRes = '';
    if (sel.value !== wantRes) sel.value = wantRes;
    sel.disabled = busyNow;
    const rn = q('dlResNow');
    if (rn) rn.textContent = '当前：' + (wantRes ? liveResLabel(wantRes) : dftTxt);

    const cbD = q('dlDm');
    cbD.checked = !!LIVE.danmaku;
    cbD.disabled = busyNow;
    const labD = q('dlDmLab');
    if (labD) labD.classList.toggle('dl-off', busyNow);

    let stateTxt = '', dotCls = '', stateCls = '', hint = '', showErr = '';
    if (st === 'resolving') { stateTxt = '正在获取直播流地址…'; dotCls = 'wait'; }
    else if (st === 'recording') { stateTxt = '● 录制中'; dotCls = 'rec'; stateCls = 'rec'; }
    else if (st === 'stopping') { stateTxt = '正在停止录制…'; dotCls = 'wait'; }
    else if (st === 'archiving') { stateTxt = '正在保存到本地库…'; dotCls = 'wait'; }
    else if (st === 'done') { stateTxt = '✓ 已存入本地库'; dotCls = 'ok'; stateCls = 'ok'; }
    else if (st === 'error') { stateTxt = '✗ 录制失败'; dotCls = 'err'; stateCls = 'err'; }
    else if (st === 'discarded') { stateTxt = '已丢弃（没留档）'; }
    else { stateTxt = '还没开始录制'; }
    q('dlState').textContent = stateTxt;
    q('dlState').className = 'dl-state ' + stateCls;
    q('dlDot').className = 'dl-dot ' + dotCls;

    q('dlTime').textContent = liveClock(st === 'recording' ? LIVE.elapsed : (st === 'done' && LIVE.dur ? LIVE.dur : LIVE.elapsed));
    q('dlSize').textContent = LIVE.bytes ? liveMB(LIVE.bytes) : '';

    const resSelTxt = LIVE.res ? liveResLabel(LIVE.res) : '';
    const resUsedTxt = LIVE.resUsed ? liveResLabel(LIVE.resUsed) : '';
    const effDflt = LIVE.res ? '' : (LIVE.pageRes || LIVE.defaultRes || '');
    const resTxt = resUsedTxt || resSelTxt || (effDflt ? liveResLabel(effDflt) : '');
    const resNote = (resUsedTxt && LIVE.res && LIVE.res !== LIVE.resUsed
      ? '（所选的 ' + resSelTxt + ' 这间房暂无该档地址，已回退 ' + resUsedTxt + '）' : '');
    const dmTxt = LIVE.danmaku ? ('已开' + (LIVE.dmCount ? '（' + LIVE.dmCount + ' 条）' : '')) : '关';
    if (st === 'done') {
      hint = (LIVE.files && LIVE.files[0] ? '文件：' + LIVE.files[0] + '\n' : '') +
        (LIVE.dmFile ? '弹幕：' + LIVE.dmFile + '（' + LIVE.dmCount + ' 条' +
          (LIVE.danmaku && !LIVE.dmCount ? '；录制期间聊天区没有人发新消息' : '') + '）\n' : '') +
        (LIVE.dmError && LIVE.danmaku && !LIVE.dmFile ? '弹幕没录到：' + LIVE.dmError + '\n' : '') +
        (resTxt ? '清晰度：' + resTxt + resNote + '\n' : '') +
        (LIVE.dir ? '目录：' + LIVE.dir : '');
    } else if (st === 'error') {
      showErr = LIVE.error || LIVE.msg || '录制失败';
      if (LIVE.dmError) showErr += '\n弹幕：' + LIVE.dmError;
    } else if (busyNow) {
      hint = st === 'recording'
        ? '录制在后端进行：关掉面板、刷新页面都不会停。\n清晰度：' + (resTxt || '默认') + resNote + ' · 弹幕：' + dmTxt +
          (LIVE.dmError && LIVE.danmaku ? '\n弹幕没录到：' + LIVE.dmError : '') +
          '\n停止后自动转 mp4 存进本地库（主播名下）。'
        : '请稍等…';
    } else {
      hint = '这是直播，不能像作品一样直接下载。\n点「开始录制」把直播录下来；停止后自动转 mp4 存进本地库（主播名下）。\n录制在后端进行（不会新开可见窗口、不会再用你的账号进一次直播间），关面板 / 刷新页面都不影响。' +
        '\n当前清晰度：' + (LIVE.res ? liveResLabel(LIVE.res) : dftTxt) +
        ' · 弹幕：' + (LIVE.danmaku ? '已开（没开直播页时自动后台匿名收聊天消息）' : '关') +
        (LIVE.dmError && LIVE.danmaku ? '\n（上次弹幕没录到：' + LIVE.dmError + '）' : '');
    }
    q('dlHint').textContent = hint;
    q('dlHint').style.display = hint ? '' : 'none';
    q('dlErr').textContent = showErr;
    q('dlErr').style.display = showErr ? '' : 'none';

    q('dlStart').style.display = busyNow ? 'none' : '';
    q('dlStop').style.display = st === 'recording' ? '' : 'none';
    q('dlDrop').style.display = (st === 'recording' || st === 'resolving') ? '' : 'none';
    q('dlClose').style.display = '';
  }
  async function liveStart() {
    if (LIVE.id && liveBusy()) return;
    const lv = LIVE.lv || liveNow() || {};
    const webRid = String(lv.webRid || LIVE.webRid || '');
    if (!webRid) {
      toast('没认到直播间', '请在直播播放页 / 推荐页的直播卡再点一次', 'warn', 3000);
      return;
    }
    // 以面板上当前选择为准（下拉/勾选可能刚改过）
    const selR = liveEl && liveEl.querySelector('#dlRes');
    if (selR) LIVE.res = selR.value || '';
    const cbD = liveEl && liveEl.querySelector('#dlDm');
    if (cbD) LIVE.danmaku = !!cbD.checked;
    // 默认档 = 直播间页面上当前实际选中的清晰度（用户在直播详情页时读得到；读不到就交后端按房间默认）
    liveRefreshPageRes();
    try {
      if (LIVE.res) localStorage.setItem('dylib_live_res', LIVE.res);
      localStorage.setItem('dylib_live_dm', LIVE.danmaku ? '1' : '0');
    } catch (e) {}
    const b = liveEl && liveEl.querySelector('#dlStart');
    if (b) { b.disabled = true; b.textContent = '正在启动…'; }
    try {
      const r = await api('/api/live/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        data: JSON.stringify({
          web_rid: webRid,
          room_id: /^\d{15,}$/.test(String(lv.roomId || '')) ? String(lv.roomId) : '',
          title: lv.title || LIVE.title || '', anchor: lv.nick || LIVE.anchor || '',
          to_author: LIVE.toAuthor || '',
          res: LIVE.res || LIVE.pageRes || '',
          danmaku: !!LIVE.danmaku,
        }),
        timeout: 20000,
      });
      if (!r || !r.ok) throw new Error((r && r.error) || '启动失败');
      LIVE.id = r.id;
      try { localStorage.setItem(LIVE_POS, r.id); } catch (e) {}
      LIVE.state = 'resolving';
      LIVE.msg = '正在获取直播流地址…';
      LIVE.error = ''; LIVE.files = []; LIVE.dir = ''; LIVE.target = '';
      LIVE.elapsed = 0; LIVE.bytes = 0; LIVE.dur = 0; LIVE.reason = '';
      LIVE.dmFile = ''; LIVE.dmCount = 0; LIVE.dmError = ''; LIVE.resUsed = '';
      LIVE.webRid = webRid;
      LIVE.roomId = String(lv.roomId || '');
      LIVE.anchor = lv.nick || LIVE.anchor;
      LIVE.title = lv.title || LIVE.title;
      liveRender();
      livePoll();
      try { paintMode(); } catch (e) {}
    } catch (e) {
      LIVE.state = 'error';
      LIVE.error = String((e && e.message) || e);
      liveRender();
      toast('开始录制失败', LIVE.error, 'err', 6000);
    } finally {
      if (b) { b.disabled = false; b.textContent = '● 开始录制'; }
    }
  }
  async function liveStop(discard) {
    const jid = LIVE.id;
    if (!jid) return;
    try {
      const r = await api('/api/live/stop', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        data: JSON.stringify({ id: jid, discard: !!discard }),
        timeout: 12000,
      });
      if (LIVE.id !== jid) return;
      if (!r || !r.ok) throw new Error((r && r.error) || '停止失败');
      LIVE.state = 'stopping';
      LIVE.msg = discard ? '正在丢弃…' : '正在停止录制…';
      LIVE.error = '';
      liveRender();
      livePoll();
    } catch (e) {
      toast(discard ? '丢弃失败' : '停止失败', String((e && e.message) || e), 'err', 5000);
    }
  }
  /* 录制完成 / 恢复完成时：把主播记进 localStorage + 本地主页缓存直接置为「库里有这个号」。
     这样直播页 / 推荐页直播卡 / 主播抖音主页的「本地主页」按钮录完当场就亮
     （之前 HOME 里还留着录制前探的 has:false，要等 60 秒缓存过期才亮，看起来就是"没亮"）。 */
  function liveMarkAuthor(d) {
    const sec = (d && d.sec_uid) || LIVE.secUid || '';
    if (!validSec(sec)) return;
    const tgt = (d && d.target) || LIVE.target || '';
    const wr = (d && d.web_rid) || LIVE.webRid || '';
    const rid = (d && d.room_id) || LIVE.roomId || '';
    liveRememberSec({ webRid: wr, roomId: rid }, sec, tgt, LIVE.anchor || '');
    for (const k in HOME) { if (k !== sec) delete HOME[k]; }
    HOME[sec] = { has: true, author: tgt, code: 'ok', t: Date.now(), fail: 0 };
    lastHomeSt = 'on';
    WATCH.t = 0;                        // 右胶囊「加入追更」状态也跟着现查一次
    pSig = '';
  }
  function livePoll() {
    if (LIVE.pollTimer) return;
    const step = () => {
      LIVE.pollTimer = 0;
      if (!LIVE.id) return;
      const jid = LIVE.id;
      api('/api/live/status?id=' + encodeURIComponent(jid), { timeout: 8000 })
        .then((d) => {
          if (LIVE.id !== jid) return;
          if (!d || d.ok === false || d.state === 'none') {
            // 后端不认这个任务了（服务重启过）：回到空闲
            liveClearId();
            LIVE.state = '';
            LIVE.error = '任务丢了（本地服务可能重启过），重新开始录制即可';
            liveRender();
            try { paintMode(); } catch (e) {}
            return;
          }
          const prev = LIVE.state;
          LIVE.state = d.state || '';
          LIVE.elapsed = d.elapsed || 0;
          LIVE.bytes = d.bytes || 0;
          LIVE.msg = d.msg || '';
          LIVE.error = d.error || '';
          LIVE.files = d.files || [];
          LIVE.dir = d.dir || '';
          LIVE.anchor = d.anchor || LIVE.anchor;
          LIVE.title = d.title || LIVE.title;
          LIVE.webRid = d.web_rid || LIVE.webRid;
          LIVE.roomId = d.room_id || LIVE.roomId;
          LIVE.target = d.target || LIVE.target;
          LIVE.dur = d.dur || 0;
          LIVE.reason = d.reason || '';
          if (d.res) LIVE.resUsed = d.res;
          if (Array.isArray(d.resolutions) && d.resolutions.length) LIVE.resList = d.resolutions;
          if (d.default_res) LIVE.defaultRes = d.default_res;
          if (d.dm_count != null) LIVE.dmCount = d.dm_count;
          if (d.dm_file) LIVE.dmFile = d.dm_file;
          if (d.dm_error != null) LIVE.dmError = d.dm_error || '';
          if (d.danmaku != null) LIVE.danmaku = !!d.danmaku;
          if (validSec(d.sec_uid)) {
            LIVE.secUid = d.sec_uid;
            liveRememberSec({ webRid: LIVE.webRid, roomId: LIVE.roomId }, d.sec_uid,
              LIVE.target || '', LIVE.anchor || '');
          }
          if (prev !== LIVE.state) {
            if (LIVE.state === 'done') {
              liveMarkAuthor(d);
              const extra = LIVE.dmFile ? '\n弹幕：' + LIVE.dmFile + '（' + LIVE.dmCount + ' 条）' : '';
              toast(LIVE.reason === 'stream_end' ? '直播已结束，已自动存入本地库' : '直播录制完成，已存入本地库',
                (LIVE.files[0] || '') + extra + (LIVE.dir ? '\n' + LIVE.dir : ''), 'ok', 8000);
              liveClearId();
            } else if (LIVE.state === 'error') {
              toast('直播录制失败', LIVE.error || LIVE.msg || '', 'err', 8000);
              liveClearId();
            } else if (LIVE.state === 'discarded') {
              toast('已丢弃录制', '没有留档，也没占用本地库', 'warn', 3000);
              liveClearId();
            }
          }
          liveRender();
          try { paintMode(); } catch (e) {}
          if (LIVE.id && liveBusy()) LIVE.pollTimer = setTimeout(step, 700);
        })
        .catch(() => {
          if (LIVE.id && liveBusy()) LIVE.pollTimer = setTimeout(step, 1500);
        });
    };
    LIVE.pollTimer = setTimeout(step, 300);
  }
  function liveRestore() {
    let id = '';
    try { id = localStorage.getItem(LIVE_POS) || ''; } catch (e) {}
    if (!id || LIVE.id) return;
    LIVE.id = id;
    LIVE.state = 'resolving';
    const jid = id;
    api('/api/live/status?id=' + encodeURIComponent(jid), { timeout: 8000 })
      .then((d) => {
        if (LIVE.id !== jid) return;
        if (!d || d.ok === false || d.state === 'none') {
          liveClearId();
          LIVE.state = '';
          pSig = '';
          try { paintMode(); } catch (e) {}
          return;
        }
        LIVE.state = d.state || '';
        LIVE.anchor = d.anchor || ''; LIVE.title = d.title || '';
        LIVE.webRid = d.web_rid || ''; LIVE.roomId = d.room_id || '';
        LIVE.elapsed = d.elapsed || 0; LIVE.bytes = d.bytes || 0;
        LIVE.error = d.error || ''; LIVE.files = d.files || []; LIVE.dir = d.dir || '';
        LIVE.dur = d.dur || 0; LIVE.reason = d.reason || ''; LIVE.target = d.target || '';
        LIVE.secUid = d.sec_uid || '';
        if (d.res) LIVE.resUsed = d.res;
        if (Array.isArray(d.resolutions) && d.resolutions.length) LIVE.resList = d.resolutions;
        if (d.default_res) LIVE.defaultRes = d.default_res;
        if (d.danmaku != null) LIVE.danmaku = !!d.danmaku;
        LIVE.dmCount = d.dm_count || 0;
        LIVE.dmFile = d.dm_file || '';
        LIVE.dmError = d.dm_error || '';
        if (validSec(d.sec_uid)) {
          liveRememberSec({ webRid: LIVE.webRid, roomId: LIVE.roomId }, d.sec_uid,
            LIVE.target || '', LIVE.anchor || '');
        }
        if (liveBusy()) {
          livePoll();
        } else {
          liveClearId();
          if (LIVE.state === 'done') {
            liveMarkAuthor(d);
            toast('直播录制完成，已存入本地库',
              (LIVE.files[0] || '') + (LIVE.dmFile ? '\n弹幕：' + LIVE.dmFile : '') +
              (LIVE.dir ? '\n' + LIVE.dir : ''), 'ok', 7000);
          }
        }
        if (liveEl) liveRender();
        pSig = '';
        try { paintMode(); } catch (e) {}
      })
      .catch(() => {
        if (LIVE.id === jid) { LIVE.id = ''; LIVE.state = ''; }
      });
  }
  paintMode();
  liveRestore();
  // 抖音是 SPA，切主页/切作品时地址栏是最后才落的，查勤一点
  setInterval(paintMode, 300);

  /* 把元素画进画布（缩到 1280 长边，够 CLIP 认，也省带宽）。
     跨域污染会抛 SecurityError —— 抛了返回 ''，交给调用方换路子。 */
  function canvasShot(el, w, h) {
    if (!w || !h) return '';
    const s = Math.min(1, 1280 / Math.max(w, h));
    try {
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(w * s));
      c.height = Math.max(1, Math.round(h * s));
      const ctx = c.getContext('2d');
      ctx.drawImage(el, 0, 0, c.width, c.height);
      return c.toDataURL('image/jpeg', 0.9);
    } catch (e) {
      return '';
    }
  }

  /* 图文页当前那一张：够大、且在视口里（按可视面积挑最大的，避开头像/推荐封面） */
  function visibleImage() {
    const vw = innerWidth, vh = innerHeight;
    const list = [...document.querySelectorAll('img')].filter((i) => {
      if (!i.naturalWidth || i.naturalWidth < 300) return false;
      const r = i.getBoundingClientRect();
      if (r.width < 260 || r.height < 260) return false;   // 网格缩略图不算
      return r.right > 0 && r.bottom > 0 && r.left < vw && r.top < vh;
    });
    if (!list.length) return null;
    return list.sort((a, b) => {
      const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
      return rb.width * rb.height - ra.width * ra.height;
    })[0];
  }

  /* 当前在看的那条视频：抖音的信息流会把前后几条都挂在 DOM 里，不能取第一个 ——
     按「在视口里露出的面积」挑最大的（同面积优先正在播的）。
     2026-12-17 用户报特殊场景取错帧：推荐页底层在播 → 点消息里的视频弹出覆盖播放层
     （这时正常）→ 再点头像开侧边播放列表换条播放，取到的却是**底层推荐页那条**。
     原因：弹层盖在上面时底层 video 还占满屏、还在播，旧规则按面积+暂停挑，同面积看
     DOM 顺序，正好挑到底下那条。现在先按「层叠」挑：视口中心 elementsFromPoint 的栈里
     越靠上（index 越小）的 video 越是眼前这条；没进栈（pointer-events:none 等）的退回
     面积+暂停的老规则。 */
  function visibleVideo() {
    const vw = innerWidth, vh = innerHeight;
    const list = [...document.querySelectorAll('video')].filter((v) => v.videoWidth > 1);
    if (!list.length) return null;
    const area = (v) => {
      const r = v.getBoundingClientRect();
      const w = Math.max(0, Math.min(r.right, vw) - Math.max(r.left, 0));
      const h = Math.max(0, Math.min(r.bottom, vh) - Math.max(r.top, 0));
      return w * h;
    };
    const cand = list
      .map((v) => ({ v, a: area(v) }))
      .filter((x) => x.a > 40000);                 // 太小的（浮窗/预览）不算
    if (!cand.length) {
      // 只保留一种安全兜底：全页只有一条视频、且当前不是图文大图（React props 探针 E 那种
      // 2px 测试视频/播放器还没铺开的瞬间），否则宁可不认。
      return (list.length === 1 && !bigVisibleImage()) ? list[0] : null;
    }
    // 层叠：视口中心 elementsFromPoint 的栈（从上到下）里，video 自己或它的祖先容器
    // 谁靠上（index 越小）谁是眼前这条。video 设了 pointer-events:none 时自己不进栈，
    // 但播放器容器会进栈 → 用「栈里第一个包含它的元素」当它的层号。
    let st = [];
    try { st = document.elementsFromPoint(vw / 2, vh / 2) || []; } catch (e) {}
    const rank = new Map();
    const cx = vw / 2, cy = vh / 2;
    if (st.length) {
      for (const x of cand) {
        const r = x.v.getBoundingClientRect();
        if (cx < r.left || cx > r.right || cy < r.top || cy > r.bottom) continue;
        for (let i = 0; i < st.length; i++) {
          const el = st[i];
          if (!el || !el.contains) continue;
          if (el === x.v || el.contains(x.v)) { rank.set(x.v, i); break; }
        }
      }
    }
    const pool = rank.size ? cand.filter((x) => rank.has(x.v)) : cand;
    // 先比层号（越靠上越小），再比面积，最后才看暂停（正在播的优先）
    const best = pool.slice().sort((x, y) => {
      const rx = rank.get(x.v), ry = rank.get(y.v);
      if (rx != null && ry != null && rx !== ry) return rx - ry;
      return (y.a - x.a) || ((x.v.paused ? 1 : 0) - (y.v.paused ? 1 : 0));
    })[0];
    return best ? best.v : null;
  }

  /* 抓当前画面：先视频，再图文。返回 {data} / {img_url} / {url} 之一 + 时间点。 */
  function grabFrame() {
    const v = visibleVideo();
    if (v) {
      const shot = canvasShot(v, v.videoWidth, v.videoHeight);
      const t = Math.round((v.currentTime || 0) * 10) / 10;
      if (shot) return { data: shot, t };
      if (v.currentSrc) return { url: v.currentSrc, t };   // 画布被污染：让后端抽帧
    }
    const im = visibleImage();
    if (im) {
      const shot = canvasShot(im, im.naturalWidth, im.naturalHeight);
      if (shot) return { data: shot };
      const u = im.currentSrc || im.src;
      if (u && /^https?:/.test(u)) return { img_url: u };
    }
    return null;
  }

  let frameBusy = false;
  async function frameSearch() {
    if (frameBusy) return;
    const cap = grabFrame();
    if (!cap) {
      toast('没抓到画面', '等视频画面出来再点（或这条作品是纯文字/加载中）', 'warn', 3200);
      return;
    }
    frameBusy = true;
    setFBtn('识别中…', 'rgba(255,150,40,.92)');
    // 先开一个空标签：await 之后 window.open 会被浏览器当弹窗拦掉
    const win = window.open('', '_blank');
    try {
      if (win) {
        try {
          win.document.write(
            '<title>识别画面…</title><body style="margin:0;height:100vh;display:flex;' +
            'align-items:center;justify-content:center;background:#141418;color:#bbb;' +
            'font:14px/1.6 system-ui,\'Microsoft YaHei\';sans-serif">正在本地库里找相似画面…</body>');
          win.document.close();
        } catch (e) {}
      }
      const aid = awemeId();
      const d = await api('/api/frame/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        data: JSON.stringify(Object.assign({ vid: aid }, cap)),
        timeout: 120000,
      });
      if (!d || !d.ok) throw new Error((d && d.error) || '识别失败');
      if (!d.token) throw new Error('本地服务版本太旧（没返回 token），重启一下服务再试');
      // 注意带一个 query（?from=dyu）：window.open('') 出来的空标签用的是 about:blank，
      // 它的 document URL 会继承 opener —— 在本地站上测的时候改 hash 只算页内跳转，
      // 写的「识别中」占位会赖着不走。加个 query 保证是一次真导航（本地站不看它）。
      const url = API + '/?from=dyu#/search?img=' + encodeURIComponent(d.token);
      toast('找到 ' + (d.n || 0) + ' 个相似作品', '已在本地搜索页打开', 'ok', 3000);
      if (win && !win.closed) win.location.replace(url);
      else if (!window.open(url, '_blank')) {
        toast('浏览器拦了新窗口', '手动打开：' + url, 'warn', 12000);
      }
    } catch (e) {
      try { if (win && !win.closed) win.close(); } catch (er) {}
      toast('识别失败', String((e && e.message) || e), 'err', 8000);
    } finally {
      frameBusy = false;
      setFBtn('🔍 识别画面');
    }
  }

  /* ---------- 「找同源作者」：抖音主页 → 本地库的作者页 → 同源面板 ----------
     用户 2026-11-21：「本地作者主页 和油猴针对线上主页 加个找同源作者」。
     线上主页只有 sec_uid（`/user/MS4wLjAB...`），本地库认的是抖音号 key —— 由后端
     `/api/author/same?sec_uid=…&probe=1` 解析（probe 只查「这是哪个号、目录在哪」，
     几秒的全库比对留给本地页面做，那边有进度提示）。
     解析不到 = 本地库里没这个号：不去猜，明确告诉人「先下载几条」。 */
  /* sec_uid 形如 MS4wLjAB…（20+ 位），`self` 只是抖音「我自己」的占位符、不是真号。
     长度校验很关键：以前 /user/self?showTab=like 会把 "self" 当 sec 拿去 probe，
     必然查不到还误把按钮点亮。 */
  function validSec(s) {
    return !!s && s !== 'self' && s.length >= 18 && /^[A-Za-z0-9_\-]+$/.test(s);
  }
  // pathname 形如 /user/MS4wLjAB…?showTab=like —— query 不影响，子页（喜欢/关注/粉丝）自带真 sec
  function secUidOf() {
    const m = location.pathname.match(/^\/user\/([A-Za-z0-9_\-]+)/);
    const s = m ? m[1] : '';
    return validSec(s) ? s : '';
  }

  /* 拿当前主体的 sec_uid —— 全程只读本地 URL / DOM，不请求任何线上接口。
     · 别人主页及其子页（喜欢/关注/粉丝/作品）：pathname 就带真 sec，零成本拿到
     · 作品播放页：详情页有指向作者主页的 /user/<sec> 链接，从 DOM 捞
     · 自己的 /user/self 页：地址只有 "self"、列表全是别人的作品，DOM 捞到的会是
       别人 —— 宁可返回空让按钮置灰、提示去作品页，也不猜（认错人就关联错号）。
     本地库打开主页用的是 sec_uid → profiles.sec_uid → author（抖音号）的本地反查，
     所以以上场景根本不需要「线上抖音号」，也不需要请求线上接口。 */
  function secUidFromDom() {
    const s = secUidOf();
    if (s) return s;
    if (/^\/user\/self\/?$/.test(location.pathname)) return '';  // 自己的 self 页：不猜
    // 🔴 只有「作者主页」和「真作品页」才允许全页扫 /user/ 链接。
    // 推荐页（`/`）、`/discover`、搜索页、消息页整页都是别人的作品，扫出来的
    // 是路人号 —— 认错人比不认更糟（2026-11-27 用户踩到：绿点亮、点击没号）。
    // 这些页面要走 mediaSec()（播放器对象里当前这条的作者）。
    const onUser = /^\/user\//.test(location.pathname);
    const byPath = /\/(?:video|note|slides)\/\d+/.test(location.pathname);
    if (!onUser && !byPath) return '';
    const links = document.querySelectorAll('a[href*="/user/"]');
    for (const a of links) {
      const m = (a.getAttribute('href') || '').match(/\/user\/([A-Za-z0-9_\-]{18,})/);
      if (m && validSec(m[1])) return m[1];
    }
    return '';
  }

  /* v2.1 线上兜底：播放页拿不到作者主页链接时（典型 /user/self?modal_id=、
     /discover?modal_id=、作品页详情还没渲染出来），拿作品 id 让本地服务走**一次**
     抖音详情接口要 sec_uid。底层是项目早就有的 dyfetch.api_detail（短码反推号那套
     用的是同一个），本地服务暴露成 /api/author/sec?aid=，只查询、不下载、不写库。
     查到了就长期记；没查到记 60 秒（网络抖一下不该让这颗按钮一直白点）。
     **只有真点下去才会走到这里** —— 「未知」态渲染期间不发任何线上请求。 */
  async function secUidByAid(aid) {
    if (!/^\d{12,25}$/.test(aid || '')) return '';
    const old = secById[aid];
    if (old && (old.sec || Date.now() - old.t < 60000)) return old.sec;
    let sec = '';
    try {
      const d = await api('/api/author/sec?aid=' + encodeURIComponent(aid), { timeout: 60000 });
      sec = validSec(d && d.sec_uid) ? d.sec_uid : '';
    } catch (e) {}
    secById[aid] = { sec: sec, t: Date.now() };
    return sec;
  }
  async function secUidForNav() {
    // 直播页 / 直播卡：作品那条路都认不出人，只认主播自己（卡片 props / 直播页作者链接 / 录制记下的）
    const lvNow = liveNow();
    if (lvNow) return liveSecOf(lvNow);
    // 🔴 播放器对象里的 authorInfo.secUid **必须排在 DOM 前面**（2026-11-27 用户踩到）：
    // 推荐页 / 喜欢列表整页都是别人的作品，`secUidFromDom()` 的全页扫会取到路人号，
    // 于是「球上明明是绿点（capsNow 用的是 mediaSec，认得出作者）」，点下去却
    // 「一律提示没有号」—— probe 查的根本是另一个人。mediaSec 精确到当前在播这条。
    const ms = mediaSec();
    if (ms) return ms;
    const local = secUidFromDom();          // 真作品页 / 作者主页：DOM 是权威
    if (local) return local;
    const panel = secUidFromPanel();        // 抖音自己的作者面板正开着 → 零线上请求
    if (panel) return panel;
    const aid = awemeId();
    return aid ? secUidByAid(aid) : '';
  }

  /* 「本地主页」与「找同源号」共用一条链路：
       ⓪ 这条作品已经在本地库（/api/dy/has 连作者 key 一起带回来了）→ 直接开：
          **零线上请求**，也不用再反查（2026-11-24 用户要的"0 成本兜底"）
       ① 否则 sec_uid（URL/DOM 拿；拿不到才按作品 id 请求一次线上详情）
            → 本地 /api/author/same?probe=1（纯本地 SQL 反查 profiles.sec_uid → author）
       ② 打开本地作者页。
     本地库认的 key 反查即得，不需要「线上的抖音号」；线上请求只在页面拿不到 sec 时发生。
     两者唯一区别：主页落在 #/author/<号>，同源落在 #/author/<号>?same=1。 */
  let authorNavBusy = false;
  async function openAuthorPage(mode) {
    if (authorNavBusy) return;
    authorNavBusy = true;
    const isSame = mode === 'same';
    const aid = awemeId() || '';
    // ⓪ 已在库：库里就存着这条作品的作者 key，不用问线上、也不用 probe
    const has = hasAuthorOf(aid) ? HAS[aid] : null;
    const setB = isSame ? setSBtn : setHBtn;
    if (!has) setB('查作者…', 'rgba(255,150,40,.92)');
    // 新窗口必须**同步**开：一旦走到 await（可能要等线上详情），再 window.open 会被拦
    const win = window.open('', '_blank');
    let keep = false;
    try {
      if (win) {
        try {
          win.document.write(
            '<title>' + (isSame ? '找同源号' : '打开本地主页') + '…</title>' +
            '<body style="margin:0;height:100vh;display:flex;align-items:center;' +
            'justify-content:center;background:#141418;color:#bbb;' +
            'font:14px/1.6 system-ui,\'Microsoft YaHei\';sans-serif">正在本地库里找这个号…</body>');
          win.document.close();
        } catch (e) {}
      }
      const go = (author, tip) => {
        const url = API + '/?from=dyu#/author/' + encodeURIComponent(author) + (isSame ? '?same=1' : '');
        keep = true;
        toast(isSame ? '本地库里有这个号' : '打开本地主页', tip || ('抖音号 ' + author), 'ok', 3000);
        if (win && !win.closed) {
          try { win.location.replace(url); return; } catch (e) {}
        }
        if (!window.open(url, '_blank')) {
          toast('浏览器拦了新窗口', '手动打开：' + url, 'warn', 12000);
        }
      };
      if (has) {
        go(has.author, (isSame ? '同源比对：' : '') + '这条作品就在本地库里（作者 ' + has.author + '）');
        return;
      }
      const sec = await secUidForNav();
      if (!sec) {
        // 认不出作者，按作品 id 也没查到（线上详情失败 / 作品已删）
        toast('找不到作者', '这页认不出作者；打开这条作品的播放页再点，或先在抖音里把它存进本地库',
          'warn', 5000);
        return;
      }
      const d = await api('/api/author/same?probe=1&sec_uid=' + encodeURIComponent(sec), {
        timeout: 60000,
      });
      // 口径必须和 homeState()/probeHome() 对齐：ok=库里确实有这个号
      // （有目录）；nodir=号在库里、磁盘上还没落目录 —— 作者页照样能开，
      // 只是同源比对没有目录可比。只认 d.ok 会出现「球是绿的、点下去说没号」。
      const code = (d && d.code) || '';
      const known = !!d && (d.ok || (code === 'nodir' && d.author));
      if (!known) throw new Error((d && d.error) || '本地库里没找到这个号');
      // 本地主页只要有 author 就能开；同源还要有目录可比
      if (isSame && !d.dir) throw new Error('这个号在本地还没落到一个目录里，先下载几条作品');
      go(d.author, isSame ? '已在本地作者页打开同源比对' : ('抖音号 ' + d.author));
    } catch (e) {
      toast('没找到这个号', String((e && e.message) || e), 'warn', 7000);
    } finally {
      authorNavBusy = false;
      setB('');
      // 底色交给 paintArm 按当前状态重刷（未知态要保持琥珀，不能变回青绿）
      delete hbtn.dataset.armSt; delete sbtn.dataset.armSt;
      if (!keep) { try { if (win && !win.closed) win.close(); } catch (er) {} }
    }
  }
  /* 「加入追更」（2026-12-10 用户：右胶囊不要「找同源号」了，换成加入追更）
     和「本地主页」走同一条门（都在确认「这是本地库里的哪个 key」），
     区别只是不打开页面，而是 POST /api/watch/add 塞进首页的「待更新」队列。
     加入之后本地库首页那颗「待更新 N」就会 +1；在那边点一项 = 开两边 + 从队列删。
     号必须在本地库里 —— 追更列表点开要能进本地作者主页，不在库里就没得看。 */
  let watchBusy = false;
  async function addToWatch() {
    if (watchBusy) return;
    watchBusy = true;
    try {
      const aid = awemeId() || '';
      const has = hasAuthorOf(aid) ? HAS[aid] : null;
      let author = (has && has.author) || '';
      if (!author) {
        const sec = await secUidForNav();
        if (!sec) throw new Error('这页认不出作者，打开作品播放页或作者主页再点');
        const d = await api('/api/author/same?probe=1&sec_uid=' + encodeURIComponent(sec), {
          timeout: 60000,
        });
        const code = (d && d.code) || '';
        if (!d || !(d.ok || (code === 'nodir' && d.author))) {
          throw new Error((d && d.error) || '本地库里没找到这个号');
        }
        author = d.author;
      }
      const r = await api('/api/watch/add', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        data: JSON.stringify({ author }),
      });
      if (!r || !r.ok) throw new Error((r && r.error) || '加入失败');
      // 就地记账：不等 60 秒的 /api/watch 缓存，右点与右胶囊立刻变「已在待更新」
      const k = watchKey(capsNow());
      if (author) WATCH.authors.add(author);
      if (k.sec) WATCH.secs.add(k.sec);
      WATCH.t = WATCH.t || Date.now();
      pSig = '';
      paintMode();
      toast(r.added ? '已加入待更新' : '已经在待更新里了',
        '抖音号 ' + author + ' · 到本地库首页「待更新 ' + (r.total || 1) + '」里点开看',
        r.added ? 'ok' : 'warn', 4500);
    } catch (e) {
      toast('没加上', String((e && e.message) || e), 'warn', 7000);
    } finally {
      watchBusy = false;
    }
  }
  function openLocalHome() { return openAuthorPage('home'); }


  /* ---------- 油猴菜单 ---------- */
  if (typeof GM_registerMenuCommand === 'function') {
    GM_registerMenuCommand('识别当前画面 → 本地库搜相似', frameSearch);
    GM_registerMenuCommand('打开当前作者的本地主页', openLocalHome);
    GM_registerMenuCommand('把当前作者加入「待更新」', addToWatch);
    GM_registerMenuCommand('设置服务地址（当前 ' + API + '）', () => {
      const v = prompt('本地服务地址：', API);
      if (v && /^https?:\/\//.test(v)) {
        localStorage.setItem('dylib_api', v.replace(/\/$/, ''));
        alert('已保存，刷新页面生效');
      }
    });
  }
})();
